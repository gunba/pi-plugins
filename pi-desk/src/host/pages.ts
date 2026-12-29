import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicJson } from "../../manage/store.ts";
import { changedState, PAGE_STATE_LIMIT, type PageState } from "../shared/pages.ts";

export function readPageState(file: string): PageState {
	let raw: string;
	try { raw = readFileSync(file, "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: {} }; throw error; }
	const { state, sent } = JSON.parse(raw) as PageState;
	return { state, ...(sent ? { sent } : {}) };
}

/**
 * Applies one device's changes to what the page at `page` keeps in `file`, and returns the whole. Only the keys given
 * change, so a page open on two devices keeps what each of them did.
 */
export function savePageState(file: string, page: string, changes: Record<string, unknown>, sent?: string): PageState {
	const saved = readPageState(file), state = changedState(saved.state, changes);
	if (Buffer.byteLength(JSON.stringify(state)) > PAGE_STATE_LIMIT) throw new Error("This page keeps more than the 256 KB Desk saves for a page.");
	const next: PageState = { state, ...(sent !== undefined ? { sent: { text: sent, at: Date.now() } } : saved.sent ? { sent: saved.sent } : {}) };
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	atomicJson(file, { page, ...next });
	return next;
}
