import { createHash, randomUUID } from "node:crypto";
import { callDescription } from "../../../pi-ui/tool-descriptions.ts";
import { SHOWN_ENTRY, type Shown } from "../../../pi-show/extensions/types.ts";
import { FEEDBACK_ENTRY } from "../shared/feedback.ts";
import { LEARN_NOTE } from "../shared/learn.ts";
import { COMPACTION_FAILURE_ENTRY } from "../../../pi-context-window/compaction-state.ts";
import { MODEL_UPGRADE_ENTRY } from "../shared/model-upgrades.ts";
import { readSkills } from "../shared/skill-activity.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ChatBlock, ChatMessage, HistoryPage, NestedCall } from "../shared/protocol.ts";
import { LEDGER_ENTRY, readLedger } from "../../../pi-context-ledger/model.ts";
import type { ArtifactStore } from "../../../pi-output-budget/extensions/artifacts.ts";
import { LocalFiles } from "./local-files.ts";
import { projectFileLinks } from "./file-links.ts";
import { receivedNotice } from "./received-notice.ts";
import { ExpiredReference } from "./references.ts";
import { HISTORY_CHARACTERS, HISTORY_COUNT, MESSAGE_TEXT_CHARACTERS, THINKING_CHARACTERS, type HistoryPosition } from "../shared/history.ts";

/** The line that Desk 0.5.506 to 0.5.528 ended tool results with, for the model alone. Saved conversations still hold it. */
const CONTEXT_COUNT = /^\n\[Context: [\d,]+ tokens left(?: before the automatic summary)?\]$/;

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value && typeof value === "object" ? value as RecordValue : {};

/** Argument characters sent per nested call, and per tool result for all of its nested calls. */
const NESTED_ARGUMENTS = 2_000, NESTED_ARGUMENTS_TOTAL = 16_000;
/** A nested call as the viewer shows it, from Pi's record of it; `budget.left` is the argument text the message may still carry. */
export function nestedCall(value: unknown, budget: { left: number }): NestedCall | undefined {
	const call = record(value), status = String(call.status);
	if (typeof call.name !== "string" || !["running", "ok", "error", "unfinished"].includes(status)) return;
	const args = call.arguments && typeof call.arguments === "object" ? call.arguments : undefined;
	const skills = readSkills(call.name, args), description = callDescription(args);
	const json = args ? JSON.stringify(args, null, 2) : "", shown = json.slice(0, Math.min(NESTED_ARGUMENTS, budget.left));
	budget.left -= shown.length;
	return { name: call.name.slice(0, 200), status: status as NestedCall["status"],
		...(typeof call.started === "number" ? { started: call.started } : {}),
		...(skills.length ? { skills } : {}), ...(description ? { description } : {}),
		...(shown ? { arguments: shown.length < json.length ? `${shown}…` : shown } : {}),
		...(typeof call.error === "string" && call.error ? { error: call.error.slice(0, 500) } : {}),
		...(typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs >= 0 ? { seconds: call.durationMs / 1000 } : {}) };
}
export const nestedBudget = () => ({ left: NESTED_ARGUMENTS_TOTAL });

/** Assets are capabilities minted from observed output, not arbitrary filesystem paths. */
export class Transcript {
	readonly files = new LocalFiles();
	private assets = new Map<string, { mimeType: string; base64: string }>();
	private assetBytes = 0;
	private retained?: string;
	private artifacts = new Set<string>();
	private readonly store?: ArtifactStore;
	constructor(store?: ArtifactStore) { this.store = store; }

	recover(id: string, project: () => void): void {
		this.retained = id;
		try { this.files.recover(id, project); }
		finally { this.retained = undefined; }
	}

	async artifactPage(id: string, offset: number, query?: string) {
		if (!this.store || !this.artifacts.has(id)) throw new ExpiredReference("This captured output is no longer available in the message.");
		this.artifacts.delete(id); this.artifacts.add(id);
		const result = query === undefined ? await this.store.readPage(id, offset)
			: await this.store.searchPage(id, query, offset);
		return { text: result.text, offset, next: result.next_offset, total: result.total_chars };
	}

	toolCall(value: unknown, complete: boolean, cwd?: string): Extract<ChatBlock, { type: "toolCall" }> | undefined {
		const block = record(value);
		if (block.type !== "toolCall") return;
		const args = record(block.arguments);
		const argumentsText = JSON.stringify(args, null, 2);
		const file = cwd && ["read", "edit", "write", "view_image"].includes(String(block.name)) && typeof args.path === "string"
			? this.files.observePath(args.path, cwd) : undefined;
		return {
			type: "toolCall", id: String(block.id), name: String(block.name),
			arguments: argumentsText.slice(0, 12_000), truncated: argumentsText.length > 12_000, ...(file ? { file } : {}),
			...(callDescription(args) ? { description: callDescription(args) } : {}),
			...(complete && argumentsText.length > 12_000 ? { full: this.asset(argumentsText, "text/plain; charset=utf-8") } : {}),
		};
	}

	/** Partial output is a small tail, never an image/asset archive or a details dump. */
	progress(value: unknown, toolName: string): ChatBlock[] {
		const result = record(value), content = result.content;
		const output = ["exec_command", "write_stdin", "patch_and_run"].includes(toolName) ? record(result.details).output : undefined;
		const text = typeof output === "string" ? output.slice(-4000) : (Array.isArray(content) ? content.slice(-4) : []).flatMap(value => {
			const block = record(value);
			return block.type === "text" && typeof block.text === "string" ? [block.text.slice(-4000)] : [];
		}).join("\n").slice(-4000);
		return text ? [{ type: "text", text }] : [];
	}

	private resultDetails(message: RecordValue, blocks: ChatBlock[], cwd?: string): ChatMessage["tool"] {
		/** Structured results stay in history; ones too large to send are reduced to their summaries. */
		const bounded = (value: RecordValue): RecordValue => JSON.stringify(value).length <= 256_000 ? value
			: Array.isArray(value.items) ? { ...value, items: (value.items as RecordValue[]).map(item => ({ path: item.path, kind: item.kind, missing: item.missing })), note: `${value.note ?? ""}\n\n(Too large to show here.)` }
			: { ...value, changes: undefined, preview: undefined, summary: `${value.summary} (too large to show here)` };
		const details = record(message.details);
		if (cwd) {
			const path = message.toolName === "read" ? details.sourcePath
				: message.toolName === "view_image" ? details.path
				: ["exec_command", "write_stdin", "patch_and_run"].includes(String(message.toolName)) ? details.full_output_path : undefined;
			if (typeof path === "string") {
				const file = this.files.observePath(path, cwd, undefined, typeof details.firstLine === "number" ? details.firstLine : undefined);
				if (file) blocks.push({ type: "file", file });
			}
		}
		const patch = message.toolName === "apply_patch" ? details
			: message.toolName === "patch_and_run" ? record(details.patch) : {};
		if (Array.isArray(patch.changes)) {
			const changes = patch.changes.flatMap(value => {
				const change = record(value);
				if (typeof change.path !== "string" || typeof change.diff !== "string") return [];
				return [{ path: change.path, diff: change.diff,
					action: ["added", "deleted", "updated", "moved"].includes(String(change.action)) ? String(change.action) : "changed",
					movePath: typeof change.movePath === "string" ? change.movePath : undefined }];
			});
			for (const change of changes.slice(0, 32)) {
				blocks.push({ type: "diff", path: change.path.slice(0, 4000), action: change.action, movePath: change.movePath?.slice(0, 4000),
					text: change.diff.slice(0, 12_000), truncated: change.diff.length > 12_000,
					...(change.diff.length > 12_000 || change.diff.slice(0, 12_000).split("\n").length > 400 ? { full: this.asset(change.diff, "text/plain; charset=utf-8") } : {}) });
			}
			if (changes.length > 32) {
				blocks.push({ type: "text", text: `${changes.length - 32} more changed files.`, full: this.asset(JSON.stringify(changes, null, 2), "text/plain; charset=utf-8") });
			}
		}
		// Pi's edit tool, and Desk's change tracking for write (pi-show), report a numbered line diff.
		if ((message.toolName === "edit" || message.toolName === "write") && typeof details.diff === "string") {
			const path = typeof details.path === "string" ? details.path : typeof details.patch === "string" ? /^--- (.+)$/m.exec(details.patch)?.[1] : undefined;
			const diff = details.diff as string, count = (sign: string) => diff.split("\n").filter((line: string) => line.startsWith(sign) && /^[+-]\s*\d/.test(line)).length;
			blocks.push({ type: "diff", path: path?.slice(0, 4000) ?? "Edited file", action: details.created === true ? "added" : "updated", text: details.diff.slice(0, 12_000),
				truncated: details.diff.length > 12_000, added: typeof details.added === "number" ? details.added : count("+"), removed: typeof details.removed === "number" ? details.removed : count("-"),
				...(path && cwd ? { file: this.files.observePath(path, cwd) } : {}),
				...(details.diff.length > 12_000 || details.diff.slice(0, 12_000).split("\n").length > 400 ? { full: this.asset(details.diff, "text/plain; charset=utf-8") } : {}) });
		}
		// Every other file the call changed, found by snapshots around it (pi-show), however it was written.
		if (Array.isArray(details.files)) for (const value of details.files.slice(0, 40)) {
			const change = record(value);
			if (typeof change.path !== "string") continue;
			// A note is text, not a diff: as diff text its first letter was read as the +/- column.
			const text = typeof change.diff === "string" ? change.diff : "", note = text ? undefined : typeof change.note === "string" ? change.note.slice(0, 500) : "Changed.";
			blocks.push({ type: "diff", path: change.path.slice(0, 4000), action: ["added", "deleted"].includes(String(change.action)) ? String(change.action) : "updated",
				text: text.slice(0, 12_000), truncated: change.truncated === true || text.length > 12_000,
				...(typeof change.added === "number" ? { added: change.added } : {}), ...(typeof change.removed === "number" ? { removed: change.removed } : {}),
				...(change.meanwhile === true ? { meanwhile: true } : {}), ...(note ? { note } : {}),
				...(cwd && change.action !== "deleted" ? { file: this.files.observePath(change.path, cwd) } : {}),
				...(text.length > 12_000 || text.slice(0, 12_000).split("\n").length > 400 ? { full: this.asset(text, "text/plain; charset=utf-8") } : {}) });
		}
		const fromGit = record(details.filesFromGit);
		if (typeof fromGit.count === "number") blocks.push({ type: "text", text: `${fromGit.count} file${fromGit.count === 1 ? "" : "s"} updated from git (${String(fromGit.from)} → ${String(fromGit.to)}).` });
		if (Array.isArray(details.filesMore) && details.filesMore.length) blocks.push({ type: "text",
			text: `${details.filesMore.length} more changed file${details.filesMore.length === 1 ? "" : "s"}: ${details.filesMore.slice(0, 20).map(String).join(", ")}${details.filesMore.length > 20 ? ", …" : ""}` });
		// Computed changes to Office files the call touched (pi-show).
		if (Array.isArray(details.documentChanges)) for (const value of details.documentChanges.slice(0, 16)) {
			const change = record(value);
			if (typeof change.path !== "string" || typeof change.summary !== "string" || !["xlsx", "docx", "pptx"].includes(String(change.kind))) continue;
			blocks.push({ type: "document", change: bounded(change) as Extract<ChatBlock, { type: "document" }>["change"], ...(cwd ? { file: this.files.observePath(change.path, cwd) } : {}) });
		}
		if (message.toolName === "show" && details.show && typeof details.show === "object") {
			const shown = bounded(record(details.show)) as Extract<ChatBlock, { type: "shown" }>["shown"];
			if (!shown.persisted && typeof shown.title === "string" && Array.isArray(shown.items))
				blocks.push({ type: "shown", shown, files: shown.items.map(item => item.path && cwd ? this.files.observePath(item.path, cwd) ?? null : null) });
		}
		for (const [id, label] of [[details.outputArtifact, "Complete captured output"], [details.full_output_artifact, "Complete output"],
			[details.artifact, "Captured output"], [details.search_artifact, "Captured search results"]] as const) {
			if (typeof id !== "string" || !/^sha256-[a-f0-9]{64}$/.test(id) || blocks.some(block => block.type === "artifact" && block.id === id)) continue;
			this.artifacts.delete(id); this.artifacts.add(id);
			while (this.artifacts.size > 2048) this.artifacts.delete(this.artifacts.values().next().value!);
			blocks.push({ type: "artifact", id, label });
		}
		const exit = details.exit_code ?? details.exitCode;
		const seconds = details.wall_time_seconds ?? details.wallTimeSeconds;
		const timing = record(details.piMessageTimestamps);
		const duration = typeof timing.startedAt === "number" && Number.isFinite(timing.startedAt)
			&& typeof timing.finishedAt === "number" && Number.isFinite(timing.finishedAt) && timing.finishedAt >= timing.startedAt
			? (timing.finishedAt - timing.startedAt) / 1000 : undefined;
		return {
			state: message.isError === true || typeof details.error === "string" || typeof exit === "number" && exit !== 0 ? "error" : details.aborted === true ? "interrupted" : "done",
			seconds: typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds : Number.isFinite(duration) ? duration : undefined,
			exitCode: typeof exit === "number" && Number.isSafeInteger(exit) ? exit : undefined,
			processId: typeof details.session_id === "number" && Number.isSafeInteger(details.session_id) ? details.session_id : undefined,
			processRunning: typeof details.running === "boolean" ? details.running : undefined,
		};
	}

	private asset(value: string, mimeType: string, base64 = false): string | undefined {
		if (base64 && value.length > Math.ceil(16 * 1024 * 1024 / 3) * 4) return undefined;
		if (!base64 && Buffer.byteLength(value) > 16 * 1024 * 1024) return undefined;
		const bytes = base64 ? Buffer.from(value, "base64") : Buffer.from(value);
		if (bytes.length > 16 * 1024 * 1024) return undefined;
		const id = createHash("sha256").update(mimeType).update(bytes).digest("hex");
		if (!this.assets.has(id)) {
			const encoded = base64 ? value : bytes.toString("base64");
			this.assets.set(id, { mimeType, base64: encoded });
			this.assetBytes += encoded.length;
			while (this.assetBytes > 64 * 1024 * 1024 && this.assets.size > 1) {
				const keys = this.assets.keys();
				let first = keys.next().value!;
				if (first === this.retained) first = keys.next().value!;
				this.assetBytes -= this.assets.get(first)!.base64.length;
				this.assets.delete(first);
			}
		}
		return id;
	}

	getAsset(id: string): { mimeType: string; base64: string } {
		const asset = this.assets.get(id);
		if (!asset) throw new ExpiredReference("This output is no longer available in the message.");
		this.assets.delete(id); this.assets.set(id, asset);
		return asset;
	}

	message(value: unknown, entryId?: string, liveId?: string, order = 0, cwd?: string): ChatMessage | undefined {
		const message = record(value);
		if (message.role === "system" || (message.role === "custom" && message.display === false)) return;
		const role = message.role === "user" || message.role === "assistant" ? message.role
			: message.role === "toolResult" ? "tool" : "note";
		const blocks: ChatBlock[] = [];
		const nested = record(message.nestedCalls);
		const budget = nestedBudget();
		const nestedCalls = Array.isArray(nested.calls) ? nested.calls.slice(0, 256).flatMap(value => nestedCall(value, budget) ?? []) : [];
		const received = receivedNotice(message);
		const content = typeof received.content === "string" ? [{ type: "text", text: received.content }]
			: Array.isArray(received.content) ? received.content : [];
		for (const item of content) {
			const block = record(item);
			if (block.type === "text" || block.type === "thinking") {
				const text = String(block.type === "thinking" ? block.thinking ?? "" : block.text ?? "");
				if (role === "tool" && CONTEXT_COUNT.test(text)) continue;
				blocks.push({
					type: block.type, text: text.slice(0, 16_000), truncated: text.length > 16_000,
					...(text.length > 16_000 ? { full: this.asset(text, "text/plain; charset=utf-8") } : {}),
				});
			} else if (block.type === "image" && typeof block.data === "string") {
				const mimeType = String(block.mimeType);
				if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType)) continue;
				const asset = this.asset(block.data, mimeType, true);
				if (asset) blocks.push({ type: "image", asset, mimeType });
				else blocks.push({ type: "text", text: "This image exceeds the viewer's 16 MiB asset limit." });
			} else if (block.type === "toolCall") {
				blocks.push(this.toolCall(block, true, cwd)!);
			}
		}
		const timestamp = typeof message.timestamp === "number" ? message.timestamp : 0;
		if (typeof message.errorMessage === "string") blocks.push({ type: "text", text: message.errorMessage.slice(0, 16_000) });
		const tool = role === "tool" ? this.resultDetails(message, blocks, cwd) : undefined;
		const result: ChatMessage = {
			id: entryId ? `entry:${entryId}` : liveId ?? `live:${randomUUID()}`,
			revision: 0, order, entryId, role, timestamp, blocks, notice: received.notice,
			toolName: typeof message.toolName === "string" ? message.toolName : undefined,
			toolCallId: typeof message.toolCallId === "string" ? message.toolCallId : undefined,
			isError: message.isError === true || message.stopReason === "error" || tool?.state === "error", complete: true, tool,
			...(role === "tool" && nestedCalls.length ? { nested: { calls: nestedCalls, complete: nested.complete === true } } : {}),
		};
		let remaining = MESSAGE_TEXT_CHARACTERS;
		let thinking = THINKING_CHARACTERS;
		result.blocks = result.blocks.map(block => {
			const text = block.type === "toolCall" ? block.arguments : "text" in block ? block.text : undefined;
			if (text === undefined) return block;
			const keep = Math.min(remaining, text.length, block.type === "thinking" ? thinking : Infinity); remaining -= keep;
			if (block.type === "thinking") thinking -= keep;
			if (keep === text.length) return block;
			const full = "full" in block && block.full || this.asset(text, "text/plain; charset=utf-8");
			return block.type === "toolCall" ? { ...block, arguments: text.slice(0, keep), full, truncated: true }
				: { ...block, text: text.slice(0, keep), full, truncated: true };
		});
		return cwd ? projectFileLinks(result, this.files, cwd) : result;
	}

	entry(entry: SessionEntry, order = 0, cwd?: string): ChatMessage | undefined {
		if (entry.type === "custom" && entry.customType === SHOWN_ENTRY) {
			const shown = entry.data as Shown;
			return this.message({ role: "toolResult", toolName: "show", timestamp: Date.parse(entry.timestamp), content: [], details: { show: { ...shown, persisted: false } } }, entry.id, undefined, order, cwd);
		}
		if (entry.type === "custom" && entry.customType === "pi-show:activity") {
			const data = record(entry.data), message = this.message({ ...data, role: "toolResult", timestamp: Date.parse(entry.timestamp) }, entry.id, undefined, order, cwd)!;
			message.work = { description: String(data.description ?? data.toolName).slice(0, 300) };
			if (message.toolName === "bash" || !message.blocks.some(block => block.type === "diff" || block.type === "document")) {
				const output = message.blocks.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").slice(0, 16_000);
				const changed = message.blocks.filter((block): block is Extract<ChatBlock, { type: "diff" | "document" }> => block.type === "diff" || block.type === "document");
				const items: Shown["items"] = changed.map(block => block.type === "diff" ? { path: block.path, diff: { text: block.text, added: block.added ?? 0, removed: block.removed ?? 0, truncated: block.truncated } }
					: { path: block.change.path, kind: "office", changes: block.change.changes });
				message.blocks = [{ type: "shown", files: changed.map(block => block.file ?? null), shown: { title: message.work.description, items, spec: { root: "output", elements: { output: { type: "Code", props: { text: output || (message.isError ? "Operation failed." : "Operation completed.") } } } } } }];
			}
			return message;
		}
		if (entry.type === "message") return this.message(entry.message, entry.id, undefined, order, cwd);
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			const message = this.message({ role: "custom", content: entry.summary, timestamp: Date.parse(entry.timestamp) }, entry.id, undefined, order, cwd);
			if (!message) return;
			const details = record(entry.details), handoff = record(details.modelHandoff), cost = entry.usage?.cost?.total;
			message.summary = {
				// Codex Wire saves only a placeholder; the checkpoint itself is encrypted for Codex.
				kind: entry.type === "branch_summary" ? "branch" : typeof handoff.model === "string" ? "handoff"
					: details.codexWireCheckpoint !== undefined ? "checkpoint" : "compaction",
				...(entry.type === "compaction" && entry.tokensBefore > 0 ? { tokensBefore: entry.tokensBefore } : {}),
				...(typeof handoff.model === "string" ? { model: handoff.model.slice(0, 200) } : {}),
				...(typeof cost === "number" && cost > 0 ? { cost } : {}),
			};
			return message;
		}
		if (entry.type === "custom_message") return this.message({
			role: "custom", customType: entry.customType, details: entry.details,
			content: entry.content, display: entry.display, timestamp: Date.parse(entry.timestamp),
		}, entry.id, undefined, order, cwd);
		if (entry.type === "custom" && entry.customType === LEARN_NOTE) {
			const data = record(entry.data);
			if (typeof data.markdown !== "string" || !data.markdown) return;
			const cost = typeof data.cost === "number" && Number.isFinite(data.cost) ? ` · $${data.cost.toFixed(4)}` : "";
			return { id: `entry:${entry.id}`, entryId: entry.id, revision: 0, order, role: "note", timestamp: Date.parse(entry.timestamp), complete: true,
				notice: { kind: "learn", title: "Learn", detail: `Outside agent context${cost}` },
				blocks: [{ type: "text", text: data.markdown.slice(0, 12_000) }] };
		}
		if (entry.type === "custom" && entry.customType === FEEDBACK_ENTRY) {
			const data = record(entry.data);
			if (typeof data.id !== "string" || typeof data.text !== "string" ||
				!["error", "warning"].includes(String(data.level))) return;
			const timestamp = typeof data.timestamp === "number" && Number.isFinite(data.timestamp) ? data.timestamp : Date.parse(entry.timestamp);
			return { id: `entry:${entry.id}`, entryId: entry.id, revision: 0, order, role: "note", timestamp, complete: true,
				feedback: { id: data.id, text: data.text.slice(0, 12_000), level: data.level as "error" | "warning", timestamp,
					generation: typeof data.generation === "string" ? data.generation : "" },
				blocks: [{ type: "text", text: data.text.slice(0, 12_000) }] };
		}
		if (entry.type === "custom" && entry.customType === COMPACTION_FAILURE_ENTRY) {
			const text = record(entry.data).text;
			if (typeof text !== "string" || !text) return;
			return { id: `entry:${entry.id}`, entryId: entry.id, revision: 0, order, role: "note", timestamp: Date.parse(entry.timestamp), complete: true,
				notice: { kind: "compaction", title: "Compaction failed" }, blocks: [{ type: "text", text: text.slice(0, 12_000) }] };
		}
		if (entry.type === "custom" && entry.customType === MODEL_UPGRADE_ENTRY) {
			const data = record(entry.data), from = record(data.from).name, to = record(data.to).name;
			if (typeof from !== "string" || typeof to !== "string") return;
			return { id: `entry:${entry.id}`, entryId: entry.id, revision: 0, order, role: "note", timestamp: Date.parse(entry.timestamp), complete: true,
				notice: { kind: "model", title: `Moved to ${to.slice(0, 200)}`, detail: `from ${from.slice(0, 200)}` },
				blocks: [{ type: "text", text: `${to} is the newer version of ${from} and costs no more. To go back, pick ${from} under the message box: Desk then leaves this conversation on it.`.slice(0, 1000) }] };
		}
		if (entry.type !== "custom" || entry.customType !== LEDGER_ENTRY) return;
		const ledger = readLedger(entry.data);
		return { id: `entry:${entry.id}`, entryId: entry.id, revision: 0, order, role: "note",
			timestamp: Date.parse(entry.timestamp), complete: true,
			blocks: ledger ? [{ type: "ledger", ledger }] : [{ type: "text", text: "The saved context breakdown cannot be displayed." }] };
	}

	/** `full` gives an entry with any payload pi-session-memory released from memory, read back from the session file. */
	history(branch: readonly SessionEntry[], position: HistoryPosition = {}, live?: unknown, liveId?: string, cwd?: string,
		full: (entry: SessionEntry) => SessionEntry = entry => entry): Omit<HistoryPage, "generation"> {
		const visible = (entry: SessionEntry) => entry.type === "message" && entry.message.role !== "system"
			&& !(entry.message.role === "custom" && entry.message.display === false)
			|| entry.type === "custom_message" && entry.display
			|| entry.type === "custom" && [LEDGER_ENTRY, FEEDBACK_ENTRY, COMPACTION_FAILURE_ENTRY, LEARN_NOTE, MODEL_UPGRADE_ENTRY, SHOWN_ENTRY, "pi-show:activity"].includes(entry.customType)
			|| entry.type === "compaction" || entry.type === "branch_summary";
		const anchor = position.before ?? position.after ?? position.from;
		const index = anchor ? branch.findIndex(entry => entry.id === anchor) : branch.length;
		if (index < 0 || anchor && !visible(branch[index]!)) throw new Error("History position no longer exists on this branch.");
		const forward = position.after !== undefined || position.from !== undefined;
		const messages: ChatMessage[] = [];
		let cursor = forward ? index + (position.after ? 1 : 0) : index - 1, used = 0;
		let first = branch.length, last = -1;
		// Walk only the requested window, rather than filtering every old entry.
		while (cursor >= 0 && cursor < branch.length && messages.length < HISTORY_COUNT) {
			const entry = branch[cursor]!;
			const message = visible(entry) ? this.entry(full(entry), cursor, cwd) : undefined;
			if (message) {
				const size = JSON.stringify(message).length;
				if (messages.length && used + size > HISTORY_CHARACTERS) break;
				used += size; messages.push(message); first = Math.min(first, cursor); last = Math.max(last, cursor);
			}
			cursor += forward ? 1 : -1;
		}
		if (!forward) messages.reverse();
		const hasVisible = (start: number, step: number) => {
			for (let i = start; i >= 0 && i < branch.length; i += step) if (visible(branch[i]!)) return true;
			return false;
		};
		const before = first < branch.length && hasVisible(first - 1, -1) ? branch[first]!.id : undefined;
		const after = last >= 0 && hasVisible(last + 1, 1) ? branch[last]!.id : undefined;
		if (!position.before && !after && (!anchor || last >= 0 || forward && cursor >= branch.length) && live) {
			const current = this.message(live, undefined, liveId, branch.length, cwd);
			if (current && !messages.some(message => message.id === current.id)) messages.push({ ...current, complete: false });
		}
		return { messages, before, after, revision: 0 };
	}
}
