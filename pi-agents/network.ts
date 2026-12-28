import { GROUP_NAME_LIMIT } from "./groups.ts";
import type { Member, PartyMessage } from "./store.ts";

export const NETWORK_LIMIT = 4096;
export const MAX_NETWORK_PACKET = 31 * 1024 * 1024;
export const uuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
export const agentId = (computer: string, session: string) => `${session}@${computer}`;
export const nativeId = (id: string) => id.split("@")[0];
export type NetworkMember = Omit<Member, "owner" | "computer" | "heartbeat">;
export interface DeliveryReceipt { id: string; accepted: boolean; error?: string }
/** User-approved agent creation over the computer channel; not a general remote command. */
export interface PartyOperation {
	id: string; sender: string; sender_epoch: string; created: number; expires: number;
	/** move: the sender moves itself to the receiving computer, into cwd (empty: its home folder); task is its note for continuing there. */
	/** close: end a conversation the sender started (session), with task as its closing note; only for computers that announce "close". */
	/** handbook: read the handbook of a conversation (session) on the receiving computer; only for computers that announce "handbook". */
	/** group: put a conversation (session) in the group named by label, or with no label in none; keep: the user asked for it. Only for computers that announce "group". */
	/** email: send Jordan an email with label as its subject and task as its Markdown body; only for computers that announce "email". */
	kind: "create" | "fork" | "resume" | "move" | "close" | "handbook" | "group" | "email"; cwd: string; task: string; label: string; call?: string;
	/** provider/id or a bare model id; omitted uses the target computer's default. */
	model?: string; reasoning?: string;
	/** resume, close, handbook, group: the native session id of the conversation. Only sent to computers that list the operation. */
	session?: string;
	/** close: stay in the sidebar with watches going on, or not; omitted, kept when it has watches. */
	keep?: boolean;
}
/** What a computer announces about itself with its agent directory; hosts before 0.5.76 send nothing. */
export interface PartyComputer { name: string; platform: string; version: string; operations: string[] }
/** model and reasoning report what was applied; hosts before 0.5.45 ignore a requested model. */
/** text is a handbook's text, for "handbook". */
export interface OperationResult { id: string; result?: { session: string; state: string; key?: string; model?: string; reasoning?: string; text?: string }; error?: string }
export type PartyPacket =
	| { type: "home-work"; work: import("../pi-desk/src/shared/home.ts").HomeWork[] }
	| { type: "directory"; agents: NetworkMember[]; computer?: PartyComputer }
	| { type: "presence" }
	| { type: "messages"; messages: PartyMessage[] }
	| { type: "receipts"; receipts: DeliveryReceipt[] }
	| { type: "operations"; operations: PartyOperation[] }
	| { type: "operation-results"; results: OperationResult[] }
	/** Pi settings mirroring (Desk settings-sync.ts), sent only to computers that announce "settings". */
	| { type: "settings"; manifest: unknown }
	| { type: "settings-request"; keys: unknown }
	| { type: "settings-files"; files: unknown }
	/** Files of a message held for them, asked for one part at a time, from computers that announce "message-parts". */
	| { type: "message-file-request"; message: string; name: string; offset: number }
	| { type: "message-file-part"; message: string; name: string; offset: number; data?: string; error?: string }
	/** Conversation copies and moves (Desk teleport.ts), sent only to computers that announce "copies". */
	| { type: "copies-status" | "copies" | "copies-ack" | "moves" | "copy-fetch" | "copy-data"; [key: string]: unknown }
	| { type: "search-inventory" | "search-offer" | "search-fetch" | "search-data" | "search-query" | "search-result"; [key: string]: unknown }
	/** Watches run for agents on other computers (Desk watches.ts), sent only to computers that announce "watches". */
	| { type: "watch-requests" | "watch-results" | "watch-events" | "watch-acks"; [key: string]: unknown };

export function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid party packet.");
	return value as Record<string, unknown>;
}
function text(value: unknown, maximum: number): string {
	if (typeof value !== "string" || value.length > maximum) throw Error("Invalid party text.");
	return value;
}
function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) throw Error("Invalid party number.");
	return value as number;
}
function id(value: unknown): string {
	if (!uuid(value)) throw Error("Invalid party agent identity.");
	return value;
}
export function remoteMember(computer: string, value: unknown, now: number): Member {
	// "restarting" is a conversation Desk is moving onto a new version; Desks before 0.5.347 refused it, which dropped
	// the link to that computer until its restarts were over.
	const input = record(value), state = text(input.state, 20), kind = text(input.kind, 20);
	if (!["idle", "working", "offline", "restarting"].includes(state) || !["session", "child"].includes(kind)) throw Error("Invalid party agent state.");
	return { session: agentId(id(computer), id(input.session)), computer, owner: "",
		room: "", epoch: id(input.epoch), agent_epoch: id(input.agent_epoch),
		label: text(input.label, 120), cwd: text(input.cwd, 4096), description: text(input.description, 1600),
		state, kind, heartbeat: state === "offline" ? 0 : now, seen: input.seen === undefined ? 0 : integer(input.seen), wakes: integer(input.wakes, 8),
		delivery: integer(input.delivery, 1), muted: integer(input.muted, 1),
		group_name: input.group_name === undefined ? "" : text(input.group_name, GROUP_NAME_LIMIT) };
}
export function remoteMessage(value: unknown): PartyMessage {
	const input = record(value);
	if (input.kind !== "message" || input.room !== "") throw Error("Only direct agent messages are supported.");
	const message: PartyMessage = { id: id(input.id), sender: id(input.sender), recipient: id(input.recipient),
		sender_epoch: id(input.sender_epoch), recipient_epoch: id(input.recipient_epoch),
		sender_label: text(input.sender_label, 120), text: text(input.text, MAX_NETWORK_PACKET), room: "",
		created: integer(input.created), wake: integer(input.wake, 1), kind: "message", invite_room: "" };
	if (!message.text.trim()) throw Error("Invalid agent message.");
	return message;
}
export function partyOperation(value: unknown): PartyOperation {
	const input = record(value), kind = text(input.kind, 20);
	if (kind !== "create" && kind !== "fork" && kind !== "resume" && kind !== "move" && kind !== "close" && kind !== "handbook" && kind !== "group" && kind !== "email") throw Error("Invalid agent operation.");
	const operation: PartyOperation = { id: id(input.id), sender: id(input.sender), sender_epoch: id(input.sender_epoch),
		kind, created: integer(input.created), expires: integer(input.expires),
		cwd: text(input.cwd, 4096), task: text(input.task, MAX_NETWORK_PACKET), label: text(input.label, 120) };
	if (operation.expires <= operation.created || operation.expires - operation.created > 300_000) throw Error("Invalid agent operation lifetime.");
	if (kind === "create") {
		if (input.model !== undefined) operation.model = text(input.model, 300);
		if (input.reasoning !== undefined) operation.reasoning = text(input.reasoning, 20);
	}
	if (kind === "fork") {
		operation.call = text(input.call, 512);
		if (!operation.call) throw Error("Specify the executing fork call.");
	}
	if (kind === "resume" || kind === "handbook") {
		operation.session = id(input.session);
		return operation;
	}
	if (kind === "close" || kind === "group") {
		operation.session = id(input.session);
		if (input.keep !== undefined) operation.keep = input.keep === true;
		return operation;
	}
	if (kind === "move") {
		if (!operation.task.trim()) throw Error("Say what to do after the move.");
		return operation;
	}
	if (kind === "email") {
		if (!operation.label.trim() || !operation.task.trim()) throw Error("An email needs a subject and a body.");
		return operation;
	}
	if (!operation.cwd.trim() || !operation.task.trim() || !operation.label.trim()) throw Error("Specify a directory, task and name for the new agent.");
	return operation;
}
/** The most operations a computer may announce; Desk before 0.5.541 refused more than OLD_OPERATIONS (party-network.ts announcementFor). */
export const MAX_OPERATIONS = 64, OLD_OPERATIONS = 16;
export function partyComputer(value: unknown): PartyComputer | undefined {
	if (value === undefined) return undefined;
	const input = record(value);
	if (!Array.isArray(input.operations) || input.operations.length > MAX_OPERATIONS) throw Error("Invalid party computer.");
	return { name: text(input.name, 200), platform: text(input.platform, 40), version: text(input.version, 40),
		operations: input.operations.map(item => text(item, 40)) };
}
export function operationResult(value: unknown): OperationResult {
	const input = record(value), result: OperationResult = { id: id(input.id) };
	if (input.error !== undefined) result.error = text(input.error, 2000);
	else {
		const output = record(input.result);
		result.result = { session: id(output.session), state: text(output.state, 40),
			...(output.key !== undefined ? { key: id(output.key) } : {}),
			...(output.model !== undefined ? { model: text(output.model, 300) } : {}),
			...(output.reasoning !== undefined ? { reasoning: text(output.reasoning, 20) } : {}),
			...(output.text !== undefined ? { text: text(output.text, 200_000) } : {}) };
	}
	return result;
}
/**
 * The members another computer can name, with what it is told about them. Pi takes any session ID (an Idea Arena run
 * named its sessions with 32 hex digits), but other computers accept only UUIDs, and Desks before 0.5.498 refused
 * the whole directory for one such member, which dropped the link.
 */
export function networkMembers(members: Member[], now: number, lease: number): NetworkMember[] {
	return members.filter(member => uuid(member.session) && uuid(member.epoch) && uuid(member.agent_epoch))
		.map(({ owner: _owner, computer: _computer, heartbeat, ...member }) => ({ ...member,
		label: member.label.slice(0, 120), cwd: member.cwd.slice(0, 4096), description: member.description.slice(0, 1600),
		// A running member's seen changes with every heartbeat; it is sent only once closed, so the directory changes only when membership does.
		...heartbeat > now - lease ? { state: member.state, seen: 0 } : { state: "offline", seen: member.seen } })).sort((a, b) => a.session.localeCompare(b.session));
}
