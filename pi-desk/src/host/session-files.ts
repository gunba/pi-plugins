import { closeSync, createReadStream, existsSync, openSync, readSync, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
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

const USER_MESSAGE = Buffer.from('"message":{"role":"user"');
/** An entry's time comes just before its message, within this many bytes. */
const TIME = /"timestamp":"([^"]+)",$/, TIME_BYTES = 64;
/**
 * Counts the messages the user has written in a conversation, and finds when the last was, reading its file from where
 * `known` stopped. It looks for the bytes that begin a user's message, which quoted text can't contain because its quotes
 * are escaped: parsing isn't needed, and a gigabyte takes about a second.
 */
export async function countWritten(file: string, known?: SessionView["written"]): Promise<NonNullable<SessionView["written"]>> {
	const { size } = await stat(file);
	// A file shorter than what was counted is another one, such as an earlier copy put back. Counts that Desk saved before
	// 0.5.530 lack the time.
	const from = known?.last !== undefined && known.bytes <= size ? { ...known, last: known.last } : { messages: 0, bytes: 0, last: 0 };
	if (from.bytes === size) return known!;
	// Reads overlap, so one that ends inside a message's beginning, or between its time and it, loses nothing. Of the text
	// at hand, the first `searched` bytes were searched before: only a beginning that ends after them is new.
	const partial = USER_MESSAGE.length - 1, start = Math.max(0, from.bytes - partial - TIME_BYTES);
	let { messages, last } = from, tail = Buffer.alloc(0), searched = from.bytes - start;
	for await (const chunk of createReadStream(file, { start, end: size - 1, highWaterMark: 1 << 20 })) {
		const text = Buffer.concat([tail, chunk as Buffer]);
		for (let at = text.indexOf(USER_MESSAGE, Math.max(0, searched - partial)); at >= 0; at = text.indexOf(USER_MESSAGE, at + USER_MESSAGE.length)) {
			messages++;
			last = Date.parse(TIME.exec(text.toString("latin1", Math.max(0, at - TIME_BYTES), at))?.[1] ?? "") || last;
		}
		tail = text.subarray(-partial - TIME_BYTES); searched = tail.length;
	}
	return { messages, bytes: size, last };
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
			...(view.snapshot?.activity === "running" ? { working: true } : {}), ...(view.resumedAt ? { resumedAt: view.resumedAt } : {}), ...(view.signIn ? { signIn: view.signIn } : {}), ...(view.news ? { news: view.news } : {}), ...(view.done ? { done: view.done } : {}), ...(view.snoozed ? { snoozed: view.snoozed } : {}), ...(view.watching ? { watching: true } : {}), ...(view.watchEvery ? { watchEvery: view.watchEvery } : {}), ...(view.asleep ? { asleep: view.asleep } : {}), ...(view.waiting ? { waiting: view.waiting } : {}), ...(view.questions ? { questions: view.questions } : {}), ...(view.lastModel ? { lastModel: view.lastModel } : {}), ...(view.createdBy ? { createdBy: view.createdBy } : {}), ...(view.finished ? { finished: view.finished } : {}), ...(view.seen ? { seen: view.seen } : {}), ...(view.listed ? { listed: view.listed } : {}), ...(view.written ? { written: view.written } : {}),
			controls: view.controls, activation: view.activation,
		}));
		atomicJson(this.file, { version: 1, sessions: records }, { compact: true });
	}
}
