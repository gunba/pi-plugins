import { Buffer } from "node:buffer";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { INDEX_CHUNK, LineHeads } from "../../../pi-session-memory/extensions/line-heads.ts";
import type { HistoryPage } from "../shared/protocol.ts";
import type { HistoryPosition } from "../shared/history.ts";
import { Transcript } from "./transcript.ts";

/** Most entry lines start with their type, ID and parent, and a message's role soon after. */
const HEAD = /^\{"type":"([a-z_]+)","id":"([^"]+)","parentId":(?:null|"([^"]+)")/;
const ROLE = /"message":\{"role":"([A-Za-z]+)"/;
/** Closed conversations whose files stay indexed, most recently read last. */
const KEPT = 4;

interface Line { offset: number; length: number }
interface Indexed { size: number; mtime: number; transcript: Transcript; branch: SessionEntry[]; lines: Map<string, Line>; leaf?: string }

/**
 * The saved history of conversations that are not running, read from their session files so they can be read without
 * starting Pi. Each file is indexed once, in chunks that leave the host free between them, keeping only each entry's
 * position and what decides whether it is shown; a page reads its few dozen lines. Read-only: assets of the messages
 * read can be opened; files, artifacts and every control still need the conversation running.
 */
export class ClosedHistory {
	private readonly files = new Map<string, Indexed>();
	private readonly pending = new Map<string, Promise<Indexed>>();

	async history(file: string, leaf: string | undefined, cwd: string, position: HistoryPosition): Promise<HistoryPage> {
		const indexed = await this.indexed(file, leaf);
		const full = (entry: SessionEntry) => this.read(file, indexed, entry);
		const page = indexed.transcript.history(indexed.branch, position, undefined, undefined, cwd, full);
		return { ...page, generation: "" };
	}

	asset(file: string, id: string): { mimeType: string; base64: string } {
		const indexed = this.files.get(file);
		if (!indexed) throw new Error("Open this conversation's messages again to load the image.");
		return indexed.transcript.getAsset(id);
	}

	/** Forgets a file once its conversation runs again: the running conversation serves its own history. */
	forget(file: string): void { this.files.delete(file); }

	private async indexed(file: string, leaf: string | undefined): Promise<Indexed> {
		let stat;
		try { stat = statSync(file); }
		catch { this.files.delete(file); throw new Error("This conversation's saved history is no longer on this computer."); }
		const known = this.files.get(file);
		if (known && known.size === stat.size && known.mtime === stat.mtimeMs && known.leaf === leaf) {
			this.files.delete(file); this.files.set(file, known);
			return known;
		}
		const key = file + "\0" + stat.size + "\0" + stat.mtimeMs + "\0" + (leaf ?? "");
		let pending = this.pending.get(key);
		if (!pending) {
			pending = this.index(file, leaf, stat.size, stat.mtimeMs).finally(() => this.pending.delete(key));
			this.pending.set(key, pending);
		}
		const indexed = await pending;
		this.files.delete(file); this.files.set(file, indexed);
		while (this.files.size > KEPT) this.files.delete(this.files.keys().next().value!);
		return indexed;
	}

	private async index(file: string, leaf: string | undefined, size: number, mtime: number): Promise<Indexed> {
		const entries = new Map<string, SessionEntry>(), lines = new Map<string, Line>();
		let last: string | undefined;
		const handle = await open(file, "r");
		try {
			const buffer = Buffer.alloc(INDEX_CHUNK), scan = new LineHeads();
			while (scan.position < size) {
				const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - scan.position), scan.position);
				if (!bytesRead) break;
				for (const { head, offset, length } of scan.scan(buffer.subarray(0, bytesRead), scan.position + bytesRead === size)) {
					let entry = fromHead(head);
					if (!entry) {
						// Extension metadata or a different field order can require the whole record.
						const line = length === head.length ? head : Buffer.alloc(length);
						for (let at = head.length; at < length;) {
							const { bytesRead } = await handle.read(line, at, length - at, offset + at);
							if (!bytesRead) throw new Error("The saved history changed while it was being read.");
							at += bytesRead;
						}
						if (line !== head) head.copy(line);
						entry = fromRecord(line);
					}
					if (!entry) continue;
					entries.set(entry.id, entry); lines.set(entry.id, { offset, length }); last = entry.id;
				}
			}
		} finally { await handle.close(); }
		const branch: SessionEntry[] = [];
		for (let at = leaf && entries.has(leaf) ? leaf : last; at;) {
			const entry = entries.get(at);
			if (!entry) break;
			branch.push(entry); at = entry.parentId ?? undefined;
		}
		return { size, mtime, transcript: new Transcript(), branch: branch.reverse(), lines, leaf };
	}

	private read(file: string, indexed: Indexed, entry: SessionEntry): SessionEntry {
		const line = indexed.lines.get(entry.id);
		if (!line) return entry;
		const fd = openSync(file, "r");
		try {
			const buffer = Buffer.alloc(line.length);
			readSync(fd, buffer, 0, line.length, line.offset);
			const saved = JSON.parse(buffer.toString("utf8")) as SessionEntry;
			return saved.id === entry.id ? saved : entry;
		} catch { return entry; }
		finally { closeSync(fd); }
	}
}

/** Only the fields that place an entry on the branch and decide whether it is shown. */
function fromHead(line: Buffer): SessionEntry | undefined {
	const head = HEAD.exec(line.subarray(0, 300).toString("utf8"));
	if (head && head[1] === "message") {
		const role = ROLE.exec(line.subarray(0, 600).toString("utf8"))?.[1];
		if (role && role !== "custom") return { type: "message", id: head[2]!, parentId: head[3] ?? null, message: { role, content: [] } } as unknown as SessionEntry;
	}
	if (head && !["message", "custom", "custom_message"].includes(head[1]!)) return { type: head[1], id: head[2]!, parentId: head[3] ?? null } as unknown as SessionEntry;
}

function fromRecord(line: Buffer): SessionEntry | undefined {
	try {
		const entry = JSON.parse(line.toString("utf8")) as SessionEntry & { message?: { role?: string; display?: boolean } };
		if (typeof entry.id !== "string") return;
		if (entry.type === "message") return { type: "message", id: entry.id, parentId: entry.parentId ?? null,
			message: { role: entry.message?.role, display: entry.message?.display, content: [] } } as unknown as SessionEntry;
		if (entry.type === "custom_message") return { type: "custom_message", id: entry.id, parentId: entry.parentId ?? null, display: entry.display } as unknown as SessionEntry;
		if (entry.type === "custom") return { type: "custom", id: entry.id, parentId: entry.parentId ?? null, customType: entry.customType } as unknown as SessionEntry;
		return { type: entry.type, id: entry.id, parentId: entry.parentId ?? null } as unknown as SessionEntry;
	} catch { return; }
}
