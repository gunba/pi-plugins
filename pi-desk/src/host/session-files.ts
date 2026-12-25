import { closeSync, existsSync, openSync, readSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionView } from "../shared/protocol.ts";
import { atomicJson } from "../../manage/store.ts";

export function parseSessionHeader(text: string): { cwd: string; id: string } {
	const header = JSON.parse(text.split("\n", 1)[0]!);
	if (header.type !== "session" || typeof header.cwd !== "string" || typeof header.id !== "string") throw new Error("Not a Pi session file.");
	return { cwd: header.cwd, id: header.id };
}

export function readSessionHeader(file: string): { cwd: string; id: string } {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(65_536);
		const text = buffer.subarray(0, readSync(fd, buffer)).toString("utf8");
		return parseSessionHeader(text);
	} finally { closeSync(fd); }
}

/** A worker that reconnects reports its own outcomes; a replacement cannot finish the previous worker's controls. */
export function interruptedControls(controls: SessionView["controls"]): SessionView["controls"] {
	return controls?.map(control => control.state === "running"
		? { ...control, state: "interrupted", error: "The outcome was not recorded. Check saved history; this operation was not replayed." }
		: control);
}

/** Small references/preferences only; Pi's JSONL files remain the transcript. */
export class SessionCatalog {
	private file: string;
	constructor(directory: string) { this.file = join(directory, "sessions.json"); }
	read(): SessionView[] {
		if (!existsSync(this.file)) return [];
		const value = JSON.parse(readFileSync(this.file, "utf8"));
		if (value.version !== 1 || !Array.isArray(value.sessions)) throw new Error("Invalid Desk session catalog.");
		return value.sessions.map((item: SessionView) => {
			if (typeof item.key !== "string" || typeof item.cwd !== "string") throw new Error("Invalid Desk session reference.");
			return { ...item, agentId: item.file && existsSync(item.file) ? readSessionHeader(item.file).id : item.agentId,
				state: "closed", interrupted: item.state !== "closed" || item.interrupted === true,
				working: item.state !== "closed" && item.working === true || undefined,
				controls: interruptedControls(item.controls),
				error: item.state === "closed" ? item.error : "Pi was interrupted. Resume to continue; unfinished work was not replayed." };
		});
	}
	write(sessions: SessionView[]): void {
		const records = sessions.map(view => ({
			key: view.key, agentId: view.snapshot?.id ?? view.agentId,
			cwd: view.snapshot?.cwd ?? view.cwd, created: view.created, state: view.state,
			file: view.snapshot?.file ?? view.file, name: view.snapshot?.name ?? view.name,
			title: view.snapshot?.title ?? view.title,
			leaf: view.snapshot ? view.snapshot.leaf : view.leaf,
			...(view.home ? { home: true } : {}), pinned: view.pinned, ...(view.group ? { group: view.group } : {}), ...(view.groupChosen ? { groupChosen: true } : {}), interrupted: view.interrupted, error: view.error, kept: view.kept, ...(view.moved ? { moved: view.moved } : {}), ...(view.wakes ? { wakes: view.wakes } : {}),
			...(view.snapshot?.activity === "running" ? { working: true } : {}), ...(view.resumedAt ? { resumedAt: view.resumedAt } : {}), ...(view.signIn ? { signIn: view.signIn } : {}), ...(view.watching ? { watching: true } : {}), ...(view.watchEvery ? { watchEvery: view.watchEvery } : {}), ...(view.asleep ? { asleep: view.asleep } : {}), ...(view.waiting ? { waiting: view.waiting } : {}), ...(view.questions ? { questions: view.questions } : {}), ...(view.lastModel ? { lastModel: view.lastModel } : {}), ...(view.createdBy ? { createdBy: view.createdBy } : {}), ...(view.finished ? { finished: view.finished } : {}), ...(view.seen ? { seen: view.seen } : {}),
			controls: view.controls, activation: view.activation,
		}));
		atomicJson(this.file, { version: 1, sessions: records }, { compact: true });
	}
}
