import type { WorkerCommand } from "../shared/protocol.ts";
import type { UiValue } from "../../../pi-ui/index.ts";
import { CHUNK_BYTES, FILE_COUNT, type UploadCommand } from "../shared/attachments.ts";
import { PAGE_ANSWER_LIMIT } from "../shared/pages.ts";

export function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
	return value as Record<string, unknown>;
}
export function string(value: unknown, max = 1_000_000): string {
	if (typeof value !== "string" || value.length > max) throw new Error("Invalid text field.");
	return value;
}
export function workerCommandFrom(value: unknown): WorkerCommand {
	const command = commandFrom(value);
	switch (command.kind) {
		case "upload_begin": case "upload_chunk": case "upload_finish": case "upload_discard":
			throw new Error("Use the upload endpoint.");
		default: return command;
	}
}
export function commandFrom(value: unknown): WorkerCommand | UploadCommand {
	const data = object(value);
	const origin = () => {
		const value = object(data.origin);
		return { message: string(value.message, 100), source: value.source === undefined ? undefined : string(value.source, 100) };
	};
	switch (data.kind) {
		case "file": {
			const id = string(data.id, 64);
			if (data.operation === "info") return { kind: "file", id, operation: "info", origin: origin() };
			if (data.operation === "state") return { kind: "file", id, operation: "state", origin: origin() };
			if (data.operation === "save") return { kind: "file", id, operation: "save", changes: object(data.changes),
				...(data.sent === undefined ? {} : { sent: string(data.sent, PAGE_ANSWER_LIMIT) }), origin: origin() };
			const version = string(data.version, 64);
			// The Work pane asked for "pages" before it drew Office files itself (client/office-pages.tsx).
			if (data.operation === "pages") throw new Error("Reload Desk to see this file: it is now drawn in the browser.");
			if (data.operation === "open" || data.operation === "reveal") return { kind: "file", id, operation: data.operation, version, origin: origin() };
			if (data.offset !== undefined && (!Number.isSafeInteger(data.offset) || Number(data.offset) < 0)) throw new Error("Invalid file position.");
			const offset = data.offset === undefined ? undefined : Number(data.offset);
			if (data.operation === "chunk" && offset !== undefined) return { kind: "file", id, operation: "chunk", version, offset, origin: origin() };
			if (data.operation === "text") {
				if (data.line !== undefined && (!Number.isSafeInteger(data.line) || Number(data.line) < 1)) throw new Error("Invalid line.");
				if (data.line !== undefined && offset !== undefined) throw new Error("Use a line or byte position, not both.");
				return { kind: "file", id, operation: "text", version, offset, line: data.line === undefined ? undefined : Number(data.line), origin: origin() };
			}
			throw new Error("Invalid file operation.");
		}
		case "upload_begin":
			if (!Number.isSafeInteger(data.size)) throw new Error("Invalid file size.");
			return { kind: data.kind, name: string(data.name, 255), size: Number(data.size) };
		case "upload_chunk":
			if (!Number.isSafeInteger(data.offset)) throw new Error("Invalid upload position.");
			return { kind: data.kind, id: string(data.id, 64), offset: Number(data.offset), base64: string(data.base64, CHUNK_BYTES / 3 * 4) };
		case "upload_finish": return { kind: data.kind, id: string(data.id, 64), ...(typeof data.sha256 === "string" && /^[a-f0-9]{64}$/.test(data.sha256) ? { sha256: data.sha256 } : {}) };
		case "upload_discard": return { kind: data.kind, id: string(data.id, 64) };
		case "snapshot": case "models": case "abort": case "reload": case "context_inspect": return { kind: data.kind };
		case "context_read": return { kind: data.kind, path: string(data.path, 8000) };
		case "context_update":
			if (!["tool", "skill", "instruction"].includes(String(data.resource)) || typeof data.included !== "boolean") throw Error("Invalid context choice.");
			return { kind: data.kind, resource: data.resource as "tool" | "skill" | "instruction", id: string(data.id, 8000), included: data.included, revision: string(data.revision, 100) };
		case "context_save": return { kind: data.kind, path: string(data.path, 8000), version: string(data.version, 64), text: string(data.text, 512_000) };
		case "history": {
			if (["before", "after", "from"].filter(key => data[key] !== undefined).length > 1) throw new Error("Use one history position.");
			return { kind: data.kind, before: data.before === undefined ? undefined : string(data.before, 100),
				after: data.after === undefined ? undefined : string(data.after, 100),
				from: data.from === undefined ? undefined : string(data.from, 100),
				source: data.source === undefined ? undefined : string(data.source, 100) };
		}
		case "navigate": return { kind: data.kind, entry: string(data.entry, 100), summarize: data.summarize === true };
		case "switch": return { kind: data.kind, file: string(data.file, 8000) };
		case "sent_messages": return { kind: data.kind };
		case "fork":
			if (data.position !== "before" && data.position !== "at") throw new Error("Invalid fork position.");
			return { kind: data.kind, entry: string(data.entry, 100), position: data.position };
		case "compact": return { kind: data.kind, instructions: data.instructions === undefined ? undefined : string(data.instructions, 10_000),
			...(data.reason === "cache" ? { reason: "cache" as const } : {}) };
		case "asset": return { kind: data.kind, id: string(data.id, 100), origin: origin() };
		case "artifact":
			if (!Number.isSafeInteger(data.offset) || Number(data.offset) < 0) throw new Error("Invalid artifact position.");
			return { kind: data.kind, id: string(data.id, 80), offset: Number(data.offset), origin: origin(),
				query: data.query === undefined ? undefined : string(data.query, 1000) };
		case "name": return { kind: data.kind, name: string(data.name, 300) };
		case "queue_read": case "queue_edit": {
			if (data.queue !== "steering" && data.queue !== "followUp") throw new Error("Invalid queue.");
			const entry = { queue: data.queue, id: string(data.id, 100) } as const;
			return data.kind === "queue_read" ? { kind: data.kind, ...entry }
				: { kind: data.kind, ...entry, original: string(data.original), text: string(data.text) };
		}
		case "queue_now": case "queue_cancel":
			if (data.queue !== "steering" && data.queue !== "followUp") throw new Error("Invalid queue.");
			if (!data.id) throw new Error("Reload Desk before changing waiting messages.");
			return { kind: data.kind, queue: data.queue, id: string(data.id, 100) };
		case "model": {
			if (data.makeDefault !== undefined && typeof data.makeDefault !== "boolean") throw Error("Invalid default model selection.");
			const context = data.context as { mode?: unknown; leaf?: unknown } | undefined;
			if (context !== undefined && (!context || context.mode !== "portable" || data.makeDefault)) throw Error("Invalid model context choice.");
			return { kind: data.kind, provider: string(data.provider, 200), id: string(data.id, 300),
				...(data.makeDefault === true ? { makeDefault: true } : {}),
				...(context ? { context: { mode: "portable", leaf: string(context.leaf, 100) } as const } : {}) };
		}
		case "thinking": return { kind: data.kind, level: string(data.level, 30) };
		case "answer": {
			// An answer's files come only from its uploads (attachments), which the conversation's process looks up.
			const answer = data.answer && typeof data.answer === "object" ? { ...data.answer as Record<string, unknown>, files: undefined } : data.answer;
			return { kind: data.kind, id: string(data.id, 100), answer };
		}
		case "action":
			if (!Number.isSafeInteger(data.revision) || Number(data.revision) < 0) throw new Error("Invalid view revision.");
			return { kind: data.kind, view: string(data.view, 200), revision: Number(data.revision),
				action: string(data.action, 200), value: data.value as UiValue | undefined };
		case "learn":
			if (typeof data.enabled !== "boolean") throw new Error("Invalid learn mode setting.");
			return { kind: "learn", enabled: data.enabled };
		case "brief": return { kind: "brief", ...(data.reply !== undefined ? { reply: string(data.reply, 100) } : {}), ...(data.refresh === true ? { refresh: true } : {}) };
		case "native": case "native_read":
			return { kind: data.kind, name: string(data.name, 100), args: string(data.args, 10_000) };
		case "prompt":
			if (data.behavior !== undefined && data.behavior !== "steer" && data.behavior !== "followUp" && data.behavior !== "now") throw new Error("Invalid queue behavior.");
			if (data.attachments !== undefined && (!Array.isArray(data.attachments) || data.attachments.length > FILE_COUNT)) throw new Error("Invalid attachments.");
			return { kind: data.kind, text: string(data.text), behavior: data.behavior,
				attachments: data.attachments?.map((id: unknown) => string(id, 64)) };
		default: throw new Error("Unknown command.");
	}
}
