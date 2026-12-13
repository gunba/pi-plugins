import { randomUUID } from "node:crypto";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

interface PendingQueue { messages: unknown[] }
interface QueueInternals {
	_steeringMessages: string[]; _followUpMessages: string[]; _emitQueueUpdate(): void;
	/** Waiting messages whose images Pi resizes as they are delivered. */
	_queuedMessagesWithImages?: WeakSet<object>;
	agent: { steeringQueue: PendingQueue; followUpQueue: PendingQueue };
}
type QueuedMessage = { role?: string; content: { type: string; text?: string }[] };

const queuedText = (message: unknown): string | undefined => {
	const value = message as { role?: string; content?: { type?: string; text?: string }[] };
	return value?.role === "user" && Array.isArray(value.content) && value.content[0]?.type === "text" ? value.content[0].text : undefined;
};

/** How many sent messages a waiting message holds, once combineSteering joined several into it. */
const combined = new WeakMap<object, number>();

/** How many messages sent into a queue are still waiting, counting each that combineSteering joined into another. */
export function sentWaiting(session: AgentSession, queue: "steering" | "followUp"): number {
	const native = session as unknown as QueueInternals;
	const pending = queue === "steering" ? native.agent?.steeringQueue : native.agent?.followUpQueue;
	const texts = queue === "steering" ? session.getSteeringMessages() : session.getFollowUpMessages();
	return texts.length + (pending?.messages ?? []).reduce<number>((sum, message) => sum + (combined.get(message as object) ?? 1) - 1, 0);
}

/**
 * Joins the steering messages waiting in Pi into one, so several sent while the agent works reach it, and wait, as one
 * message: their texts in the order sent, a paragraph apart, then their images. Leaves the queue alone unless Pi's two
 * lists of it agree, as they don't while Pi is taking it or while an extension's own message waits in it.
 */
export function combineSteering(session: AgentSession): void {
	const native = session as unknown as QueueInternals;
	const pending = native.agent?.steeringQueue, texts = native._steeringMessages;
	if (!Array.isArray(texts) || texts.length < 2 || !Array.isArray(pending?.messages) || typeof native._emitQueueUpdate !== "function") return;
	const messages = pending.messages as QueuedMessage[];
	if (messages.length !== texts.length || messages.some((message, index) => queuedText(message) !== texts[index]
		|| message.content.slice(1).some(block => block.type === "text"))) return;
	const first = messages[0]!, text = texts.filter(value => value.trim()).join("\n\n");
	const parts = messages.reduce((sum, message) => sum + (combined.get(message) ?? 1), 0);
	const images = messages.some(message => native._queuedMessagesWithImages?.has(message));
	first.content = [{ ...first.content[0]!, text }, ...messages.flatMap(message => message.content.slice(1))];
	messageIds.delete(first);
	combined.set(first, parts);
	if (images) native._queuedMessagesWithImages?.add(first);
	pending.messages = [first];
	native._steeringMessages = [text];
	native._emitQueueUpdate();
}

const messageIds = new WeakMap<object, string>();
function messageId(message: object): string {
	let id = messageIds.get(message);
	if (!id) { id = randomUUID(); messageIds.set(message, id); }
	return id;
}

type Queue = "steering" | "followUp";

/** Each ID names one revision of a native message. During delivery Pi's two lists can briefly disagree. */
export function queuedMessageIds(session: AgentSession, queue: Queue): (string | null)[] {
	const native = session as unknown as QueueInternals;
	const pending = queue === "steering" ? native.agent?.steeringQueue : native.agent?.followUpQueue;
	const texts = queue === "steering" ? session.getSteeringMessages() : session.getFollowUpMessages();
	const messages = Array.isArray(pending?.messages) ? pending.messages.filter(message => queuedText(message) !== undefined) : [];
	if (messages.length !== texts.length || messages.some((message, index) => queuedText(message) !== texts[index]))
		return texts.map(() => null);
	return messages.map(message => messageId(message as object));
}

function waitingMessage(session: AgentSession, queue: Queue, id: string) {
	const native = session as unknown as QueueInternals;
	const pending = queue === "steering" ? native.agent?.steeringQueue : native.agent?.followUpQueue;
	const texts = queue === "steering" ? native._steeringMessages : native._followUpMessages;
	if (!Array.isArray(texts) || !Array.isArray(pending?.messages) || typeof native._emitQueueUpdate !== "function")
		throw new Error("This Pi version cannot change waiting messages.");
	const index = queuedMessageIds(session, queue).indexOf(id);
	const position = pending.messages.findIndex(message => messageIds.get(message as object) === id);
	if (!id || index < 0 || position < 0) throw new Error("That message changed or is no longer waiting.");
	const message = pending.messages[position] as QueuedMessage;
	return { native, pending, texts, index, position, message, text: texts[index]! };
}

/** An edit keeps the attachments and the place in the queue, but invalidates actions on the old text. */
export function editQueued(session: AgentSession, queue: Queue, id: string, change?: { original: string; text: string }): string {
	const { native, texts, index, message, text } = waitingMessage(session, queue, id);
	if (!change) return text;
	if (change.original !== text) throw new Error("That message was edited elsewhere. Reopen it before saving.");
	if (!change.text.trim()) throw new Error("A waiting message cannot be empty. Cancel it instead.");
	message.content[0] = { ...message.content[0]!, text: change.text };
	texts[index] = change.text;
	messageIds.delete(message);
	native._emitQueueUpdate();
	return change.text;
}

/** Pi has no per-message dequeue. Remove the same entry from both lists before notifying listeners. */
export function cancelQueued(session: AgentSession, queue: Queue, id: string): string {
	const { native, pending, texts, index, position, text } = waitingMessage(session, queue, id);
	pending.messages.splice(position, 1);
	texts.splice(index, 1);
	native._emitQueueUpdate();
	return text;
}

/** Validate the target before interrupting the turn. A follow-up moves to steering with its attachments. */
export function sendQueuedNow(session: AgentSession, queue: Queue, id: string): void {
	const { native, pending, texts, index, position, message, text } = waitingMessage(session, queue, id);
	if (queue === "steering") return;
	const steering = native.agent.steeringQueue;
	if (!Array.isArray(native._steeringMessages) || !Array.isArray(steering?.messages))
		throw new Error("This Pi version cannot reorder queued messages.");
	pending.messages.splice(position, 1);
	steering.messages = [...steering.messages, message];
	texts.splice(index, 1);
	native._steeringMessages = [...native._steeringMessages, text];
	native._emitQueueUpdate();
}
