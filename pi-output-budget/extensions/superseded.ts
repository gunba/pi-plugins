import { resolve } from "node:path";
import { cacheExpired } from "../../pi-context-window/prompt-cache.ts";

/**
 * Tool results a later result made useless, replaced by a short stub in the provider request only. New ones are
 * chosen only at free moments (a known-expired cache, compaction, or a model or cache-losing thinking switch), when the request
 * pays for its whole prompt anyway; they are recorded in the session so every later request sends the same stubs
 * and keeps its cache. Rewinding past a record drops it with the branch.
 *
 * OpenAI's Responses API, from GPT-6.2, also discards the reasoning that follows a changed result, and so does Claude
 * from 5.5, which binds each thinking block to everything before it (Pi asks it to drop the blocks that no longer match:
 * thinking.block_binding). An expired cache and a thinking switch lose the cache there but keep the reasoning (checked
 * on GPT-6.2 Sol, November 2026), so they are not free moments for those models. Compaction and a model switch still
 * are: the reasoning before them is discarded or not sent anyway.
 */
export const SUPERSEDED = "superseded-results";

type Call = { type: string; id?: string; name?: string; arguments?: Record<string, unknown> };
type Message = { role: string; content?: unknown; toolCallId?: string; toolName?: string; isError?: boolean };
type Entry = { type: string; customType?: string; data?: unknown; message?: { role?: string; provider?: string; model?: string } };
type Model = { provider: string; id: string; api?: string; promptCache?: { short?: number; long?: number }; compat?: object };
type Seen = { id: string; name: string; args: Record<string, unknown>; error: boolean };

const SEARCHES = new Set(["grep", "find", "ls", "glob", "web_search", "web_fetch", "view_image"]);
const COMMANDS = new Set(["bash", "exec_command"]);
const READS = new Set(["read"]);
const WRITES = new Set(["write"]);

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
	? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const short = (value: string) => value.length > 120 ? `${value.slice(0, 117)}…` : value;

/** Earlier call IDs a later result supersedes, with the later call that replaced each. */
export function supersededCalls(messages: readonly Message[], cwd: string): Map<string, { by: Seen; earlier: Seen }> {
	const calls = new Map<string, Seen>();
	const results = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant" && Array.isArray(message.content)) for (const part of message.content as Call[]) {
			if (part?.type === "toolCall" && part.id && part.name) calls.set(part.id, { id: part.id, name: part.name.toLowerCase(), args: part.arguments ?? {}, error: false });
		}
		if (message.role === "toolResult" && message.toolCallId && calls.has(message.toolCallId)) {
			calls.get(message.toolCallId)!.error = !!message.isError; results.add(message.toolCallId);
		}
	}
	const done = [...calls.values()].filter(call => results.has(call.id));
	// A program's arguments can contain thousands of characters. Serialize them at most once, and only
	// when an identical call could replace an earlier result.
	const keys = new Map<Seen, string>();
	const key = (call: Seen) => {
		let value = keys.get(call);
		if (value === undefined) { value = canonical(call.args); keys.set(call, value); }
		return value;
	};
	const path = (call: Seen) => text(call.args.path) && resolve(cwd, text(call.args.path)!);
	const command = (call: Seen) => text(call.args.command ?? call.args.cmd) && `${text(call.args.command ?? call.args.cmd)}\0${resolve(cwd, text(call.args.workdir ?? call.args.cwd) ?? ".")}`;
	const replaces = (later: Seen, earlier: Seen): boolean => {
		if (later.name === earlier.name && (earlier.error || SEARCHES.has(later.name) || READS.has(later.name))
			&& key(later) === key(earlier)) return true;
		if (COMMANDS.has(later.name) && COMMANDS.has(earlier.name)) return !!command(later) && command(later) === command(earlier);
		if (!READS.has(earlier.name) || !path(earlier) || path(earlier) !== path(later)) return false;
		if (WRITES.has(later.name)) return true;
		if (!READS.has(later.name) || earlier.args.page !== later.args.page || (earlier.args.full && !later.args.full)) return false;
		// A whole-file read replaces any earlier range; otherwise only the same range.
		return (later.args.offset === undefined && later.args.limit === undefined)
			|| (later.args.offset === earlier.args.offset && later.args.limit === earlier.args.limit);
	};
	const found = new Map<string, { by: Seen; earlier: Seen }>();
	// Successful codemode calls can replace failed attempts but can never be superseded themselves.
	const candidates = done.filter(call => call.error || SEARCHES.has(call.name) || COMMANDS.has(call.name) || READS.has(call.name));
	for (let index = done.length - 1; index > 0 && candidates.length; index--) {
		const later = done[index]!;
		if (candidates.at(-1) === later) candidates.pop();
		if (later.error) continue;
		for (const earlier of candidates) if (!found.has(earlier.id) && replaces(later, earlier)) found.set(earlier.id, { by: later, earlier });
	}
	return found;
}

export function stubText({ by, earlier }: { by: Seen; earlier: Seen }): string {
	const subject = command(earlier) ? `\`${short(text(earlier.args.command ?? earlier.args.cmd)!)}\``
		: text(earlier.args.path) ? `${earlier.name} of ${short(text(earlier.args.path)!)}` : `this ${earlier.name} call`;
	const why = earlier.error && by.name === earlier.name ? "a later identical call succeeded" : WRITES.has(by.name) ? "the file was rewritten later"
		: COMMANDS.has(by.name) ? "the same command ran again later" : "a later call returned the newer result";
	return `[Result removed: ${subject} is superseded; ${why} (call ${by.id.split("|")[0]}).]`;
	function command(call: Seen) { return COMMANDS.has(call.name) && text(call.args.command ?? call.args.cmd); }
}

/**
 * A request pays for its whole prompt and loses nothing else to a changed result: the cache is known to have expired,
 * or it follows compaction or a model or thinking switch. On OpenAI's Responses API and on Claude models that change
 * effort inside the conversation (the ones Pi sends bound thinking to), a changed result costs the reasoning after it,
 * which an expired cache and a thinking switch leave in place.
 */
export function freeMoment(model: Model | undefined, branch: readonly Entry[]): boolean {
	const keepsReasoning = /^(azure-)?openai(-codex)?-responses$/.test(model?.api ?? "")
		|| (model?.compat as { supportsMidConvoEffort?: boolean } | undefined)?.supportsMidConvoEffort === true;
	if (!keepsReasoning && cacheExpired(model, branch as never)) return true;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		// A different model has no cache for this conversation.
		if (entry.type === "message" && entry.message?.role === "assistant") return !!model && (entry.message.provider !== model.provider || entry.message.model !== model.id);
		if (entry.type === "compaction" || entry.type === "model_change") return true;
		if (entry.type === "thinking_level_change" && !keepsReasoning) return true;
	}
	return false;
}

function recordedStubs(branch: readonly Entry[]): Record<string, string> {
	const stubs: Record<string, string> = {};
	for (const entry of branch) if (entry.type === "custom" && entry.customType === SUPERSEDED) Object.assign(stubs, (entry.data as { stubs?: Record<string, string> })?.stubs);
	return stubs;
}

function withStubs<T extends Message>(messages: T[], stubs: Record<string, string>): T[] | undefined {
	let changed = false;
	const next = messages.map(message => {
		const stub = message.role === "toolResult" && message.toolCallId ? stubs[message.toolCallId] : undefined;
		if (!stub) return message;
		changed = true;
		return { ...message, content: [{ type: "text", text: stub }] };
	});
	return changed ? next : undefined;
}

/** The stubs recorded on this branch, as the conversation's requests have sent them; undefined when there are none. */
export function withRecordedStubs<T extends Message>(messages: T[], branch: readonly Entry[]): T[] | undefined {
	return withStubs(messages, recordedStubs(branch));
}

/** Stubs recorded on this branch, plus any new ones at a free moment; undefined when the request is unchanged. */
export function withoutSuperseded<T extends Message>(messages: T[], branch: readonly Entry[], model: Model | undefined, cwd: string,
	record: (stubs: Record<string, string>) => void): T[] | undefined {
	const stubs = recordedStubs(branch);
	if (freeMoment(model, branch)) {
		const fresh: Record<string, string> = {};
		for (const [id, found] of supersededCalls(messages, cwd)) if (!stubs[id]) fresh[id] = stubText(found);
		if (Object.keys(fresh).length) { record(fresh); Object.assign(stubs, fresh); }
	}
	return withStubs(messages, stubs);
}
