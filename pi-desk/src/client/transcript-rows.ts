import type { ChatBlock, ChatMessage } from "../shared/protocol.ts";
import { isActivityOnly, isEmptyText, type CachedMessage } from "./state.ts";

const noResults: Record<string, ChatMessage> = {};
export interface TranscriptRow {
	/** Unique among the rows: a message split into parts has a row for each. */
	key: string;
	message: CachedMessage;
	results: Record<string, ChatMessage>;
	thinking?: ChatMessage[];
	traceContinues?: boolean;
	/** The message's blocks this row shows, from the first index to before the second; all of them when absent. */
	part?: [number, number];
	/** A run of tool calls and thinking shown as one line: the rows it holds. */
	run?: TranscriptRow[];
}

const activity = (block: ChatBlock | undefined) => block?.type === "toolCall" || block?.type === "thinking";

/**
 * Join display rows only; native messages retain their identities and reference grants. With `runs`, each stretch of
 * tool calls and thinking between things said (a reply's text, a message, a notice) becomes one row, so a reply that
 * both talks and calls tools is split into parts. No run spans `contextFrom`, the order of the first message the model
 * still sees after a compaction, so the rows before it can be faded and the boundary marked.
 */
export function transcriptRows(messages: CachedMessage[], runs = false, contextFrom?: number): TranscriptRow[] {
	const rows: TranscriptRow[] = [], calls = new Map<string, TranscriptRow>();
	for (const message of messages) {
		if (message.feedback) continue;
		const parent = message.role === "tool" && message.toolCallId ? calls.get(message.toolCallId) : undefined;
		if (parent) { parent.results = { ...parent.results, [message.toolCallId!]: message }; continue; }
		const blocks = message.blocks.filter(block => block && !isEmptyText(block));
		const thinkingOnly = message.role === "assistant" && blocks.length > 0 && blocks.every(block => block.type === "thinking");
		const previous = rows.at(-1);
		if (thinkingOnly && previous?.thinking) { previous.thinking.push(message); continue; }
		const row: TranscriptRow = { key: message.id, message, results: noResults, ...(thinkingOnly ? { thinking: [message] } : {}) };
		rows.push(row);
		if (message.role === "assistant") for (const block of message.blocks) {
			if (block?.type === "toolCall") calls.set(block.id, row);
		}
	}
	if (runs) return grouped(rows, contextFrom);
	const visible = (message: ChatMessage) => message.blocks.filter(block => block && !isEmptyText(block));
	const trace = (block: ChatMessage["blocks"][number] | undefined) => block?.type === "thinking" || block?.type === "toolCall";
	for (let index = 0; index < rows.length - 1; index++) {
		const current = rows[index]!, next = rows[index + 1]!;
		if (current.message.role === "assistant" && next.message.role === "assistant" &&
			trace(visible(current.message).at(-1)) && trace(visible(next.message)[0])) current.traceContinues = true;
	}
	return rows;
}

/**
 * The lines a row of activity would take: one per tool call, result or stretch of thinking, and more for a call that
 * made calls of its own (a program's operations), which are listed under it, unless it showed something, which is
 * its one line.
 */
const listsCalls = (result?: ChatMessage) => !!result?.nested?.calls.length && !result.blocks.some(block => block?.type === "shown");
function lines(row: TranscriptRow): number {
	if (row.thinking) return 1;
	if (row.message.role === "tool") return listsCalls(row.message) ? 2 : 1;
	const [start, end] = row.part ?? [0, row.message.blocks.length];
	let count = 0;
	for (let index = start; index < end; index++) {
		const block = row.message.blocks[index];
		if (block?.type === "toolCall") count += listsCalls(row.results[block.id]) ? 2 : 1;
		else if (block?.type === "thinking" && row.message.blocks[index - 1]?.type !== "thinking") count++;
	}
	return count;
}

function grouped(rows: TranscriptRow[], contextFrom?: number): TranscriptRow[] {
	const before = (row: TranscriptRow) => contextFrom !== undefined && row.message.order < contextFrom;
	const parts: { row: TranscriptRow; activity: boolean }[] = [];
	for (const row of rows) {
		const { message } = row;
		if (row.thinking || message.role === "tool" || isActivityOnly(message)) { parts.push({ row, activity: true }); continue; }
		if (message.role !== "assistant" || !message.blocks.some(activity)) { parts.push({ row, activity: false }); continue; }
		// A reply that talks and calls tools: each stretch of its text is a row, and each stretch of calls and thinking
		// joins the run around it. Empty text stays with the stretch it falls in.
		let start = 0, kind: boolean | undefined;
		const close = (end: number) => {
			if (end > start && kind !== undefined) parts.push({ row: { ...row, key: start ? `${message.id}:${start}` : message.id, part: [start, end],
				results: kind ? row.results : noResults }, activity: kind });
			start = end;
		};
		message.blocks.forEach((block, index) => {
			if (!block || isEmptyText(block)) return;
			const next = activity(block);
			if (kind !== undefined && next !== kind) close(index);
			kind = next;
		});
		close(message.blocks.length);
	}
	const out: TranscriptRow[] = [];
	for (let index = 0; index < parts.length;) {
		if (!parts[index]!.activity) { out.push(parts[index++]!.row); continue; }
		const run: TranscriptRow[] = [];
		while (index < parts.length && parts[index]!.activity && (!run.length || before(run[0]!) === before(parts[index]!.row))) run.push(parts[index++]!.row);
		// A single call or stretch of thinking is already one line.
		if (run.reduce((sum, row) => sum + lines(row), 0) < 2) out.push(...run);
		else out.push({ key: `run:${run[0]!.key}`, message: run[0]!.message, results: noResults, run });
	}
	return out;
}
