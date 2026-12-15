import type { AssistantMessage, Context } from "@earendil-works/pi-ai";

/**
 * How much of a conversation Antigravity takes in at once, for Desk's model switch and for compaction. Antigravity's
 * server cuts one message at about 192 KB, so the provider (pi-antigravity-acp-provider src/stream/context.ts,
 * MAX_PROMPT_BYTES) sends at most OPENING_BYTES in one: a new Antigravity session gets Pi's instructions and only the
 * newest history that fits, oldest cut first, and a running session gets the messages added since its last turn.
 */
export const ANTIGRAVITY = "antigravity-acp";
export const OPENING_BYTES = 180_000;
/** Kept free for the message that follows a summary and for the provider's labels around the history. */
export const REQUEST_ROOM = 20_000;
/** The labels, fences and separators the provider puts around one message, or one tool call, of history. */
const LABEL_BYTES = 80;

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

type Block = { type: string; text?: string; name?: string; arguments?: unknown };
type Message = { role: string; content?: string | Block[]; summary?: string; command?: string; output?: string };

/** About how many bytes the provider sends for one of Pi's messages: its text and tool calls, not thinking or images. */
export function messageBytes(message: Message): number {
	if (message.role === "compactionSummary" || message.role === "branchSummary") return utf8Bytes(message.summary ?? "") + LABEL_BYTES;
	if (message.role === "bashExecution") return utf8Bytes(message.command ?? "") + utf8Bytes(message.output ?? "") + LABEL_BYTES;
	const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? [];
	let total = LABEL_BYTES;
	for (const block of content) {
		if (block.type === "text") total += utf8Bytes(block.text ?? "");
		else if (block.type === "toolCall") total += LABEL_BYTES + utf8Bytes(block.name ?? "") + utf8Bytes(JSON.stringify(block.arguments ?? {}));
	}
	return total;
}

/** A conversation's latest finished request to its own Antigravity session, and the reply that ended it. */
export interface AntigravityTurn { context: Context; reply: AssistantMessage }
/** What adapt.ts, which sees the provider's runtime, tells about its sessions. */
export interface AntigravitySessions {
	latestTurn(sessionId: string): AntigravityTurn | undefined;
	/** Closes a session's server and forgets the session, so that nothing is kept for it. */
	forget(sessionId: string): Promise<void>;
}
const SESSIONS = Symbol.for("pi-antigravity:sessions");
const sessions = () => (globalThis as Record<symbol, AntigravitySessions | undefined>)[SESSIONS];

export function provideSessions(provided: AntigravitySessions): void {
	(globalThis as Record<symbol, AntigravitySessions | undefined>)[SESSIONS] = provided;
}

/**
 * The conversation's latest Antigravity turn while its Antigravity session holds exactly the messages of that turn
 * and its reply, with nothing running, so that one more turn sends only what follows them; undefined otherwise.
 */
export function latestTurn(sessionId: string): AntigravityTurn | undefined {
	return sessions()?.latestTurn(sessionId);
}

export async function forgetSession(sessionId: string): Promise<void> {
	await sessions()?.forget(sessionId);
}

/**
 * Where the messages after the turn's reply start in a conversation's messages, which the session is sent as an
 * addition on its next turn; undefined when the reply isn't among them.
 */
export function afterTurn(messages: readonly { role: string; timestamp?: number; provider?: string }[], turn: AntigravityTurn): number | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.provider === ANTIGRAVITY && message.timestamp === turn.reply.timestamp) return index + 1;
	}
	return undefined;
}
