import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { extname, join } from "node:path";
import { imageDamage } from "../../../pi-output-budget/extensions/image-check.ts";
import { CHUNK_BYTES, FILE_COUNT, FILE_LIMIT, MESSAGE_FILE_LIMIT, type Attachment, type UploadCommand } from "../shared/attachments.ts";
import { atomicJson } from "../../manage/store.ts";
import type { UiFile } from "../../../pi-ui/index.ts";

/** The upload IDs an answer from the app names, which the worker turns into the answer's files (UiAnswer files). */
export function answerAttachments(answer: unknown): string[] {
	const ids = answer && typeof answer === "object" ? (answer as { attachments?: unknown }).attachments : undefined;
	if (ids === undefined) return [];
	if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) throw new Error("Invalid attachments.");
	return ids as string[];
}

interface Stored extends Attachment { created: number; ready: boolean; used: boolean }
const ID = /^[a-f0-9]{64}$/;
const SESSION_LIMIT = 128 * 1024 * 1024;
const extension = (name: string) => /^\.[a-zA-Z0-9]{1,16}$/.test(extname(name)) ? extname(name).toLowerCase() : ".bin";
const imageType = (head: Buffer): string => {
	if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
	if (head[0] === 255 && head[1] === 216 && head[2] === 255) return "image/jpeg";
	if (/^GIF8[79]a/.test(head.toString("ascii"))) return "image/gif";
	if (head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	return "application/octet-stream";
};

/**
 * Files, not a second message store. Accepted paths remain usable from native Pi history until newer files need the
 * conversation's room (upload_begin).
 */
export class Attachments {
	private readonly directory: string;
	private readonly referenced: (id: string) => boolean;
	constructor(agentDir: string, sessionId: string, referenced: (id: string) => boolean = () => false) {
		this.directory = join(agentDir, "desk", "attachments", createHash("sha256").update(sessionId).digest("hex"));
		this.referenced = referenced;
	}
	private folder(id: string): string {
		if (!ID.test(id)) throw new Error("Invalid attachment.");
		return join(this.directory, id);
	}
	private metadata(id: string): Stored {
		const folder = this.folder(id);
		if (!lstatSync(folder).isDirectory()) throw new Error("Attachment is unavailable.");
		const data = JSON.parse(readFileSync(join(folder, "metadata.json"), "utf8")) as Stored;
		if (data.id !== id || typeof data.name !== "string" || !Number.isSafeInteger(data.size)
			|| data.size < 0 || data.size > FILE_LIMIT) throw new Error("Invalid attachment metadata.");
		return data;
	}
	private save(data: Stored): void {
		const path = join(this.folder(data.id), "metadata.json");
		atomicJson(path, data, { compact: true });
	}
	private path(data: Stored): string { return join(this.folder(data.id), `attachment${extension(data.name)}`); }
	private open(data: Stored, writable = false): number {
		const descriptor = openSync(this.path(data), (writable ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0));
		const stat = fstatSync(descriptor);
		if (!stat.isFile() || stat.size > data.size) { closeSync(descriptor); throw new Error("Attachment size changed."); }
		return descriptor;
	}
	command(command: UploadCommand): unknown {
		if (command.kind === "upload_begin") {
			if (!command.name || command.name.length > 255 || !Number.isSafeInteger(command.size) || command.size < 0 || command.size > FILE_LIMIT)
				throw new Error("Each attachment must be at most 8 MiB.");
			mkdirSync(this.directory, { recursive: true, mode: 0o700 });
			let reserved = 0, count = 0;
			const sent: Stored[] = [];
			for (const id of readdirSync(this.directory)) {
				if (/^[a-f0-9]{64}\.staging$/.test(id)) {
					const path = join(this.directory, id);
					if (lstatSync(path).mtimeMs < Date.now() - 24 * 60 * 60 * 1000) rmSync(path, { recursive: true, force: true });
					continue;
				}
				if (!ID.test(id)) continue;
				const item = this.metadata(id);
				const updated = Math.max(lstatSync(this.path(item)).mtimeMs, lstatSync(join(this.folder(id), "metadata.json")).mtimeMs);
				if (!item.used && !this.referenced(id) && updated < Date.now() - 24 * 60 * 60 * 1000) {
					rmSync(this.folder(id), { recursive: true }); continue;
				}
				reserved += item.size; count++;
				if (item.used && !this.referenced(id)) sent.push(item);
			}
			// A sent file went to the model with its message, which keeps any image in the conversation's history; only
			// the copy its path names goes, oldest first. Kept for good, they filled a long conversation's room, and it
			// could attach nothing more.
			sent.sort((a, b) => a.created - b.created);
			for (const old of sent) {
				if (reserved + command.size <= SESSION_LIMIT && count < 256) break;
				rmSync(this.folder(old.id), { recursive: true, force: true }); reserved -= old.size; count--;
			}
			if (reserved + command.size > SESSION_LIMIT || count >= 256) throw new Error("This conversation has reached its attachment storage limit (128 MiB or 256 files).");
			const data: Stored = { id: randomBytes(32).toString("hex"), name: command.name, size: command.size,
				mimeType: "application/octet-stream", created: Date.now(), ready: false, used: false };
			const staging = `${this.folder(data.id)}.staging`;
			mkdirSync(staging, { mode: 0o700 });
			try {
				writeFileSync(join(staging, `attachment${extension(data.name)}`), "", { flag: "wx", mode: 0o600 });
				writeFileSync(join(staging, "metadata.json"), JSON.stringify(data), { flag: "wx", mode: 0o600 });
				renameSync(staging, this.folder(data.id));
			} finally { rmSync(staging, { recursive: true, force: true }); }
			return { id: data.id };
		}
		const data = this.metadata(command.id);
		if (command.kind === "upload_discard") {
			if (data.used || this.referenced(data.id)) throw new Error("A submitted prompt references this file.");
			rmSync(this.folder(data.id), { recursive: true });
			return;
		}
		const descriptor = this.open(data, command.kind === "upload_chunk");
		try {
			const size = fstatSync(descriptor).size;
			if (command.kind === "upload_chunk") {
				if (command.base64.length > CHUNK_BYTES / 3 * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(command.base64))
					throw new Error("Invalid upload chunk.");
				const chunk = Buffer.from(command.base64, "base64");
				if (!chunk.length || !Number.isSafeInteger(command.offset) || command.offset < 0 || command.offset > size
					|| command.offset + chunk.length > data.size) throw new Error("Invalid upload position.");
				// A lost acknowledgement can be retried, but must not overwrite different bytes.
				let written = Math.min(chunk.length, size - command.offset);
				if (written) {
					const previous = Buffer.alloc(written);
					if (readSync(descriptor, previous, 0, written, command.offset) !== written || !previous.equals(chunk.subarray(0, written)))
						throw new Error("Upload contents changed. Attach the file again.");
				}
				if (written < chunk.length) {
					if (data.ready) throw new Error("This upload has already finished.");
					while (written < chunk.length) written += writeSync(descriptor, chunk, written, chunk.length - written, command.offset + written);
				}
				return { offset: command.offset + chunk.length };
			}
			if (size !== data.size) throw new Error("Upload is incomplete.");
			const whole = Buffer.alloc(size);
			for (let read = 0; read < size;) read += readSync(descriptor, whole, read, size - read, read);
			// The browser's own digest: a mismatch means bytes changed between its copy and this one.
			if (command.sha256 && createHash("sha256").update(whole).digest("hex") !== command.sha256)
				throw new Error("The upload arrived different from the file. Attach it again.");
			const mimeType = imageType(whole.subarray(0, 16));
			// A damaged image would make every later request in the conversation fail at the provider.
			const damage = mimeType.startsWith("image/") ? imageDamage(whole) : undefined;
			if (damage) throw new Error(`This image is damaged (${damage}). Take or copy it again, then attach it.`);
			data.mimeType = mimeType; data.ready = true; this.save(data);
			return { id: data.id, name: data.name, size: data.size, mimeType: data.mimeType } satisfies Attachment;
		} finally { closeSync(descriptor); }
	}
	private files(ids: string[]): Stored[] {
		if (ids.length > FILE_COUNT || new Set(ids).size !== ids.length) throw new Error("Attach up to eight different files.");
		const files = ids.map(id => this.metadata(id));
		if (files.reduce((sum, file) => sum + file.size, 0) > MESSAGE_FILE_LIMIT) throw new Error("Attachments must total at most 32 MiB.");
		for (const file of files) {
			if (!file.ready) throw new Error("Finish uploading attachments before sending.");
			const descriptor = this.open(file);
			try {
				if (fstatSync(descriptor).size !== file.size) throw new Error("Attachment size changed.");
			} finally { closeSync(descriptor); }
		}
		return files;
	}
	/** Checks that the files are ready to send and returns their names. */
	check(ids: string[]): string[] { return this.files(ids).map(file => file.name); }
	/** Only the host writes metadata; the worker's image preparation is read-only. */
	retain(ids: string[]): void {
		const files = this.files(ids);
		for (const file of files) { file.used = true; this.save(file); }
	}
	/** The files as an answer gives them to the agent. */
	describe(ids: string[]): UiFile[] {
		return this.files(ids).map(file => ({ name: file.name, path: this.path(file), size: file.size, mimeType: file.mimeType }));
	}
	prepare(ids: string[], imagesSupported: boolean) {
		const files = this.files(ids);
		const images: { type: "image"; data: string; mimeType: string }[] = [];
		for (const file of files) if (imagesSupported && file.mimeType.startsWith("image/")) {
			const descriptor = this.open(file);
			try { images.push({ type: "image", data: readFileSync(descriptor).toString("base64"), mimeType: file.mimeType }); }
			finally { closeSync(descriptor); }
		}
		return { images, text: files.length ? `\n\nAttached files on the host:\n${files.map(file =>
			`- ${JSON.stringify(file.name)} (${file.size} bytes): ${JSON.stringify(this.path(file))}`).join("\n")}` : "" };
	}
}
