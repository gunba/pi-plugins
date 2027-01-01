import { convertToLlm, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionProjection } from "@earendil-works/pi-coding-agent";
import type { Api, AssistantMessage, Message, Model, UserMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { afterTurn, forgetSession, latestTurn, messageBytes } from "../../pi-antigravity/opening.ts";
import { sendable } from "../../pi-output-budget/extensions/image-check.ts";
import { withoutPersistent } from "../../pi-codex-wire/extensions/persistent.ts";
import { reasoning, request } from "./summary.ts";

/**
 * Summaries on Antigravity, whose provider sends a new session at most about 180 KB of the conversation
 * (pi-antigravity/opening.ts). A summary asked for the usual way, in a session of its own, covered only the newest
 * 180 KB. It is asked for instead as one more turn of the conversation's running Antigravity session, which has seen
 * more of it, and otherwise from the conversation read to a new session in parts that each fit, then summarised there.
 */

/** History sent with each part: under the provider's 180,000 bytes, with room for its labels and the request after it. */
const PART_BYTES = 140_000;
/** Aim below the point at which Antigravity itself summarised the reader's history (four full parts on Neon). */
const TARGET_PARTS = 3;
/** Initial characters to keep at each end of long tool arguments and results, and of other messages respectively. */
const TOOL_CHARS = 1_000, TEXT_CHARS = 30_000;
const READER = "You are given a conversation between a user and an AI coding agent in parts, to summarise when asked. Don't call tools.";
const noted = (part: number, parts: number) => `That was part ${part} of ${parts} of the conversation. Reply only "Noted."`;
const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: Date.now() });

type Thinking = ReturnType<ExtensionAPI["getThinkingLevel"]>;
type AgentMessage = SessionProjection["messages"][number];

export async function summarizeOnAntigravity(pi: ExtensionAPI, ctx: ExtensionContext, model: Model<Api>, event: SessionBeforeCompactEvent,
	projection: SessionProjection, instruction: string, thinking: Thinking) {
	const sessionId = ctx.sessionManager.getSessionId(), signal = event.signal;
	const options = { signal, sessionId, reasoning: reasoning(thinking) };
	const prepare = (messages: AgentMessage[]) => convertToLlm(withoutPersistent(sendable(messages, event.branchEntries, model)));
	const turn = latestTurn(sessionId), after = turn && afterTurn(projection.messages, turn);
	const added = after === undefined ? [] : projection.messages.slice(after);
	if (turn && after !== undefined && added.reduce((sum, message) => sum + messageBytes(message), 0) <= PART_BYTES) {
		// The session already holds the turn and its reply, so the provider sends only what follows them, such as another
		// model's replies since. Its context opens with the system message carrying Pi's prompt and tools: passing them
		// again as systemPrompt and tools would merge a second copy into it, and the session would no longer match.
		const messages = [...turn.context.messages, turn.reply, ...prepare(added), user(instruction)];
		try {
			// A retry after a failed attempt goes on only while the session still holds the turn: a new one would be sent
			// just the newest part of the conversation.
			const result = await request(pi, ctx, signal, async () => {
				if (latestTurn(sessionId) !== turn) throw new Error("Antigravity's session no longer holds the conversation.");
				return ctx.modelRegistry.streamSimple(model, { messages }, options).result();
			});
			return { ...result, omittedResults: 0, omittedMessages: 0 };
		} catch (error) {
			if (signal.aborted) throw error;
			ctx.ui.notify(`Antigravity's session could not write the summary, so it is reading the conversation again: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	}
	// The provider merges system messages into the reader's prompt, including their tool declarations even with tools: [].
	const parts = inParts(prepare(projection.messages).filter(message => message.role !== "system"));
	if (parts.length === 1) {
		// A new session of its own takes it all at once and is closed after the reply.
		const context = { systemPrompt: READER, messages: [...parts[0]!, user(instruction)], tools: [] };
		const result = await request(pi, ctx, signal, () => ctx.modelRegistry.streamSimple(model, context, { ...options, sessionId: undefined, cacheRetention: "none" }).result());
		return { ...result, omittedResults: 0, omittedMessages: 0 };
	}
	// Parts build up a session of their own, which leaves the conversation's session as it was if the summary fails.
	const reader = `${sessionId}:summary:${randomUUID()}`, history: Message[] = [];
	try {
		let last: AssistantMessage | undefined;
		for (const [index, part] of parts.slice(0, -1).entries()) {
			history.push(...part, user(noted(index + 1, parts.length)));
			ctx.ui.notify(`Reading the conversation to Antigravity for its summary: part ${index + 1} of ${parts.length}.`, "info");
			last = await ctx.modelRegistry.streamSimple(model, { systemPrompt: READER, messages: history, tools: [] }, { ...options, sessionId: reader }).result();
			signal.throwIfAborted();
			if (last.stopReason !== "stop") throw new Error(last.errorMessage ?? `Antigravity stopped while reading part ${index + 1} of ${parts.length} (${last.stopReason}).`);
			history.push(last);
		}
		history.push(...parts.at(-1)!, user(instruction));
		const result = await request(pi, ctx, signal, async () => {
			// A new session would be sent only the newest part.
			if (latestTurn(reader)?.reply !== last) throw new Error("Antigravity's session closed before writing the summary.");
			return ctx.modelRegistry.streamSimple(model, { systemPrompt: READER, messages: history, tools: [] }, { ...options, sessionId: reader }).result();
		});
		return { ...result, omittedResults: 0, omittedMessages: 0 };
	} finally {
		await forgetSession(reader).catch(() => {});
	}
}

/** The text with its middle left out when it is longer than keep characters at each end. */
function ends(text: string, keep: number): string {
	if (text.length <= keep * 2 + 200) return text;
	return `${text.slice(0, keep)}\n[… ${(text.length - keep * 2).toLocaleString("en-AU")} characters left out …]\n${text.slice(-keep)}`;
}

/** A message as the summary needs it: thinking left out, and long tool calls, tool results and texts shortened. */
function shorten(message: Message, text: number, tool: number): Message {
	if (message.role === "user") return { ...message, content: typeof message.content === "string" ? ends(message.content, text)
		: message.content.map(block => block.type === "text" ? { ...block, text: ends(block.text, text) } : block) };
	if (message.role === "toolResult") return { ...message, content: message.content.map(block => block.type === "text" ? { ...block, text: ends(block.text, tool) } : block) };
	if (message.role !== "assistant") return message;
	const content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		if (block.type === "text") content.push({ ...block, text: ends(block.text, text) });
		else if (block.type === "toolCall") content.push({ ...block, arguments: Object.fromEntries(Object.entries(block.arguments ?? {}).map(([name, value]) => {
			const json = typeof value === "string" ? value : JSON.stringify(value) ?? "";
			return [name, json.length > tool * 2 + 200 ? ends(json, tool) : value];
		})) });
		else if (block.type !== "thinking") content.push(block);
	}
	return { ...message, content };
}

/** The message shortened until it fits in a part: several long blocks, many tool calls or wide characters can need more. */
function fitted(message: Message, tool: number): Message {
	let text = TEXT_CHARS, result = shorten(message, text, tool);
	while (messageBytes(result) > PART_BYTES && text > 100) {
		text = Math.floor(text / 4); tool = Math.max(50, Math.floor(tool / 4));
		result = shorten(message, text, tool);
	}
	return result;
}

/** Shorten tool output and arguments before allowing more parts. Never drop a message to meet the target. */
function inParts(messages: Message[]): Message[][] {
	for (let tool = TOOL_CHARS;; tool = Math.floor(tool / 2)) {
		const parts = split(messages.map(message => fitted(message, tool)));
		if (parts.length <= TARGET_PARTS || tool < 100) return parts;
	}
}

/** Consecutive runs of messages of up to PART_BYTES each; one message larger than that is a part of its own. */
function split(messages: Message[]): Message[][] {
	const parts: Message[][] = [[]];
	let size = 0;
	for (const message of messages) {
		const bytes = messageBytes(message);
		if (size + bytes > PART_BYTES && parts.at(-1)!.length) { parts.push([]); size = 0; }
		parts.at(-1)!.push(message);
		size += bytes;
	}
	return parts;
}
