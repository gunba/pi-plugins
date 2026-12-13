import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PushNotice } from "../account/push.ts";
import type { HostEvent, SessionView } from "../shared/protocol.ts";
import type { UiAnswer } from "../../../pi-ui/index.ts";
import { openQuestions, questionKey } from "../shared/attention.ts";

interface NoticeHost {
	/** The host's data folder, once it has one. */
	directory(): string | undefined;
	/** This computer's id in the account workspace, which the app prefixes to its conversation keys. */
	computer(): string | undefined;
	send(notice: PushNotice): Promise<unknown>;
}

const TAIL = 256 * 1024;
/** How long a question stays marked as sent. Questions are named by their ID, which is never reused. */
const KEEP_SENT = 7 * 86_400_000;
type Form = NonNullable<SessionView["ui"]>["interactions"][number]["form"];
const name = (view: SessionView) => view.name || view.title || view.snapshot?.name || view.snapshot?.title || basename(view.cwd) || "A conversation";
const excerpt = (text: string, max = 300) => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };

/** The text of the last assistant message in a native history file, read from its end. */
async function lastReply(file: string | undefined): Promise<{ text?: string; error?: string } | undefined> {
	if (!file) return;
	const handle = await open(file, "r").catch(() => undefined);
	if (!handle) return;
	try {
		const { size } = await handle.stat(), length = Math.min(size, TAIL), buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, size - length);
		const lines = buffer.toString("utf8").split("\n");
		for (let index = lines.length - 1; index > 0; index--) {
			let entry: { type?: string; message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string } };
			try { entry = JSON.parse(lines[index]!); } catch { continue; }
			const message = entry.type === "message" ? entry.message : undefined;
			if (message?.role !== "assistant") continue;
			const text = Array.isArray(message.content) ? message.content.filter((part: { type?: string }) => part?.type === "text").map((part: { text?: string }) => part.text ?? "").join("\n") : "";
			return message.stopReason === "error" ? { error: message.errorMessage ?? "The model request failed." } : { text };
		}
	} finally { await handle.close(); }
}

/**
 * Notices to the user's phone, at any hour and whether or not they are using Desk (Jordan, 13 Dec 2026: "I think we
 * should just always send the notifications"): a conversation's question, its finishing or stopping on an error with
 * nothing left to wake it (shared/attention.ts). On Android a yes/no or two-choice question can be answered from the
 * notification.
 */
export class PhoneNotices {
	private host: NoticeHost;
	/** Questions waiting for an answer, by conversation and question (questionKey: one asked again when its conversation
	 * restarts is the same question). */
	private questions = new Map<string, { view: SessionView; interaction: string; question: string; form: Form }>();
	/**
	 * When each question was sent, by the same id, saved in the data folder: every Desk update restarts the host, which
	 * would otherwise send every open question again. A mark outlives its question's disappearing, which also happens
	 * while a conversation reopens.
	 */
	private sent?: Map<string, number>;
	/** Each conversation's finished mark already considered, by key; marks from before this host started are not news. */
	private finished = new Map<string, number>();
	private readonly started = Date.now();

	constructor(host: NoticeHost) { this.host = host; }

	/** Every host event: conversations' changes, and host state. */
	observe(event: HostEvent): void {
		if (event.type === "session") this.session(event.session);
		else if (event.type === "state") for (const view of event.state.sessions) this.session(view);
		this.flush();
	}
	private key(view: SessionView): string { const computer = this.host.computer(); return computer ? `${computer}:${view.key}` : view.key; }
	private send(notice: PushNotice): void { void this.host.send(notice).catch(error => console.error(`A notice could not be sent: ${error instanceof Error ? error.message : String(error)}`)); }

	private session(view: SessionView): void {
		const prefix = `${view.key}/`, live = new Set<string>();
		// Those Desk keeps while the conversation sleeps included.
		for (const item of openQuestions(view)) {
			const question = questionKey(item), id = prefix + question; live.add(id);
			this.questions.set(id, { view, interaction: item.id, question, form: item.form });
		}
		for (const id of this.questions.keys()) if (id.startsWith(prefix) && !live.has(id)) this.questions.delete(id);
		// A turn that ends with a watch, a wake or agents still working is not finished: the conversation goes on by itself.
		// Home sends its own updates to the phone (home_notify), so its mark sends nothing more.
		if (view.home || !view.finished || view.finished < this.started || this.finished.get(view.key) === view.finished) return;
		this.finished.set(view.key, view.finished);
		const activity = view.snapshot?.activity;
		void lastReply(view.file ?? view.snapshot?.file).then(reply => {
			const failed = activity === "error" || !!reply?.error;
			this.send({ title: `${name(view)} ${failed ? "stopped" : "finished"}`, body: excerpt(reply?.error ?? reply?.text ?? view.error ?? ""),
				tag: `turn:${this.key(view)}`, session: this.key(view) });
		});
	}
	/** The questions sent, read from the data folder the first time; none until the host has its folder. */
	private marks(): Map<string, number> | undefined {
		if (this.sent) return this.sent;
		const directory = this.host.directory();
		if (!directory) return;
		let saved: Record<string, unknown> = {};
		try { saved = JSON.parse(readFileSync(join(directory, "phone-notices.json"), "utf8")).sent ?? {}; } catch { /* None yet, or unreadable: start afresh. */ }
		const since = Date.now() - KEEP_SENT;
		return this.sent = new Map(Object.entries(saved).filter((entry): entry is [string, number] => typeof entry[1] === "number" && entry[1] > since));
	}
	private save(directory: string, sent: Map<string, number>): void {
		const since = Date.now() - KEEP_SENT;
		for (const [id, at] of sent) if (at <= since) sent.delete(id);
		const file = join(directory, "phone-notices.json");
		try {
			writeFileSync(`${file}.tmp`, JSON.stringify({ sent: Object.fromEntries(sent) }), { mode: 0o600 });
			renameSync(`${file}.tmp`, file);
		} catch (error) { console.error(`Sent notices could not be saved: ${error instanceof Error ? error.message : String(error)}`); }
	}
	private flush(): void {
		// Without the account there is nowhere to send to, and nothing is marked sent.
		const directory = this.host.directory(), sent = this.host.computer() ? this.marks() : undefined;
		if (!directory || !sent) return;
		let changed = false;
		for (const [id, { view, interaction, question, form }] of this.questions) {
			if (sent.has(id)) continue;
			sent.set(id, Date.now()); changed = true;
			this.question(view, interaction, question, form);
		}
		if (changed) this.save(directory, sent);
	}
	private question(view: SessionView, interaction: string, question: string, form: Form): void {
		const choices: [string, UiAnswer][] = form.kind === "confirm" ? [["Yes", { kind: "confirm", confirmed: true }], ["No", { kind: "confirm", confirmed: false }]]
			: form.kind === "question" && !form.allowMultiple && form.options.length === 2
				? form.options.map(option => [option.title, { kind: "selection", selections: [option.title] }] as [string, UiAnswer]) : [];
		const detail = form.kind === "confirm" ? form.message : form.context ?? "";
		// Tagged by question, so one sent again replaces its notification instead of adding another.
		this.send({ title: `${name(view)} asks`, body: excerpt([form.title, detail].filter(Boolean).join("\n"), 500), tag: `question:${this.key(view)}/${question}`,
			session: this.key(view), urgency: "high",
			...(choices.length ? { actions: choices.map(([title], index) => ({ action: String(index), title: excerpt(title, 40) })),
				answers: Object.fromEntries(choices.map(([, answer], index) => [String(index),
					{ interaction, ...(form.kind === "question" && form.key ? { key: form.key } : {}), answer }])) } : {}) });
	}
}
