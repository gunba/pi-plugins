import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The custom entry recording from when, and in which time zone, a conversation's messages show the time they were sent. */
const ENTRY = "pi-clock";

type Clock = { from: number; zone: string };

const formats = new Map<string, Intl.DateTimeFormat>();
const format = (zone: string) => {
	let found = formats.get(zone);
	if (!found) {
		try {
			found = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", year: "numeric",
				hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short", timeZone: zone });
		} catch {
			return format("UTC");
		}
		formats.set(zone, found);
	}
	return found;
};

/** A time in the given zone, such as "Thu 10 Dec 2026, 16:02 AWST". */
export function stamp(time: number, zone: string): string {
	const part = Object.fromEntries(format(zone).formatToParts(time).map(item => [item.type, item.value]));
	return `${part.weekday} ${part.day} ${part.month} ${part.year}, ${part.hour}:${part.minute} ${part.timeZoneName}`;
}

type Message = { role: string; timestamp?: unknown; content?: unknown };

/** The message with the time it was sent ahead of its text, for messages that start or steer a turn. */
export function stamped<T extends Message>(message: T, clock: Clock): T {
	if ((message.role !== "user" && message.role !== "custom") || typeof message.timestamp !== "number" || message.timestamp < clock.from) return message;
	const text = `[${stamp(message.timestamp, clock.zone)}]`;
	if (typeof message.content === "string") return { ...message, content: `${text} ${message.content}` };
	if (Array.isArray(message.content)) return { ...message, content: [{ type: "text", text }, ...message.content] };
	return message;
}

type Entry = { type: string; customType?: string; data?: unknown };
const recorded = (entries: readonly Entry[]): Clock | undefined => {
	const data = entries.find(item => item.type === "custom" && item.customType === ENTRY)?.data as { from?: unknown; zone?: unknown } | undefined;
	if (typeof data?.from !== "number") return undefined;
	return { from: data.from, zone: typeof data.zone === "string" ? data.zone : Intl.DateTimeFormat().resolvedOptions().timeZone };
};

/**
 * The messages with the times the conversation's requests show, for code that rebuilds a request outside Pi's request
 * hooks (Codex compaction, pi-output-budget/extensions/sent-messages.ts). Unchanged without the branch's record.
 */
export function stampedMessages<T extends Message>(messages: T[], branch: readonly Entry[]): T[] {
	const clock = recorded(branch);
	return clock ? messages.map(message => stamped(message, clock)) : messages;
}

/**
 * The model sees when each message from Jordan, a watch or another agent was sent, so it can tell how much time has
 * passed and plan around it. The time is added to each request, not stored, and comes from the message's own
 * timestamp, so every request shows a message the same way and the prompt cache is kept. A conversation started
 * before this extension shows it only for messages after its first start with it, and always in the time zone of that
 * start; both are recorded in the conversation, so a reload, another computer or another zone sends the part of its
 * history already cached unchanged.
 *
 * The record is kept on the branch being continued: after a move to another branch it is recorded again there, so a
 * fork, which copies only its own branch, still has it.
 *
 * The stamps are added in context_with_system. A context handler that changes messages makes Pi fold every system
 * message into the first (restoreSystemMessages), so each tool or prompt change would rewrite the request's opening,
 * and Codex compaction, which keeps them where they were recorded, would send a different one.
 */
export default function clock(pi: ExtensionAPI): void {
	let clock: Clock = { from: Number.POSITIVE_INFINITY, zone: "UTC" };
	const load = (ctx: ExtensionContext) => {
		const branch = recorded(ctx.sessionManager.getBranch() as Entry[]);
		if (branch) { clock = branch; return; }
		clock = recorded(ctx.sessionManager.getEntries() as Entry[]) ?? { from: Date.now(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
		pi.appendEntry(ENTRY, clock);
	};
	pi.on("session_start", (_event, ctx) => load(ctx));
	pi.on("session_tree", (_event, ctx) => load(ctx));
	pi.on("context_with_system", event => ({ messages: event.messages.map(message => stamped(message as Message, clock)) as typeof event.messages }));
}
