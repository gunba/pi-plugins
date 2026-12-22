import { closeSync, openSync, readSync } from "node:fs";
import { CURRENT_SESSION_VERSION, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { INDEX_CHUNK, LineHeads } from "../../pi-session-memory/extensions/line-heads.ts";

/** Entry types whose IDs follow a payload of any length; the others start with theirs. */
const CUSTOM = /^\{"type":"(?:custom|custom_message)","customType":"([^"]+)"/;
const START = /^\{"type":"[a-z_]+","id":"([^"]+)","parentId":(?:null|"([^"]+)")/;
const END = /"id":"([^"]+)","parentId":(?:null|"([^"]+)"),"timestamp":"[^"]+"\}$/;
const END_BYTES = 256;

/**
 * A child session's own ID and the entries that record its state as a subagent, in order. Messages are skipped
 * unparsed: they are nearly all of a history, and a conversation can have over a thousand children.
 *
 * Undefined unless the file is one unbranched run of whole entries in the current format. Only SessionManager.open can
 * migrate or repair any other file, or tell which of its entries are on the active branch.
 */
export function readStateEntries(file: string): { sessionId: string; entries: SessionEntry[] } | undefined {
	const fd = openSync(file, "r");
	try {
		const text = (offset: number, length: number) => {
			const bytes = Buffer.allocUnsafe(length);
			for (let read = 0; read < length;) {
				const count = readSync(fd, bytes, read, length - read, offset + read);
				if (!count) throw new Error("The child session file was cut short while it was read.");
				read += count;
			}
			return bytes.toString("utf8");
		};
		const chunk = Buffer.allocUnsafe(INDEX_CHUNK), lines = new LineHeads(), entries: SessionEntry[] = [];
		let sessionId: string | undefined, leaf: string | undefined;
		for (let count; (count = readSync(fd, chunk));) {
			for (const { offset, length, head } of lines.scan(chunk.subarray(0, count))) {
				if (sessionId === undefined) {
					const header = JSON.parse(text(offset, length));
					if (header.type !== "session" || header.version !== CURRENT_SESSION_VERSION || typeof header.id !== "string") return undefined;
					sessionId = header.id;
					continue;
				}
				const start = head.toString("latin1"), custom = CUSTOM.exec(start)?.[1];
				const tail = Math.min(length, END_BYTES);
				const ids = custom ? END.exec(text(offset + length - tail, tail)) : START.exec(start);
				if (!ids || ids[2] !== leaf) return undefined;
				leaf = ids[1];
				if (custom?.startsWith("pi-subagents/")) entries.push(JSON.parse(text(offset, length)) as SessionEntry);
			}
		}
		return sessionId === undefined || lines.start !== lines.position ? undefined : { sessionId, entries };
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	} finally { closeSync(fd); }
}
