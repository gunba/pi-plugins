import { useEffect, useRef, useState } from "react";
import { CHUNK_BYTES, FILE_COUNT, FILE_LIMIT, MESSAGE_FILE_LIMIT, type UploadCommand } from "../shared/attachments.ts";
import { draftTransaction } from "./draft-database.ts";
import { lighterPhoto } from "./photos.ts";

export interface DraftFile {
	id: string; name: string; blob: Blob;
	/** Its copy at the conversation's computer; `done` once all of it is there. */
	uploaded?: { session: string; id: string; done?: true };
}
async function change(key: string, update?: (files: DraftFile[]) => DraftFile[]): Promise<DraftFile[]> {
	const transaction = await draftTransaction(update ? "readwrite" : "readonly");
	return new Promise((resolve, reject) => {
		const store = transaction.objectStore("attachments"), request = store.get(key);
		let value: DraftFile[] = [], failure: unknown;
		request.onsuccess = () => {
			try {
				value = update ? update(request.result ?? []) : request.result ?? [];
				if (update) { if (value.length) store.put(value, key); else store.delete(key); }
			} catch (error) { failure = error; transaction.abort(); }
		};
		transaction.oncomplete = () => resolve(value);
		transaction.onabort = transaction.onerror = () => reject(failure ?? transaction.error ?? new Error("Could not save attachments on this device."));
	});
}
export async function draftAttachments(): Promise<Map<string, DraftFile[]>> {
	const transaction = await draftTransaction("readonly");
	return new Promise((resolve, reject) => {
		const store = transaction.objectStore("attachments");
		const result = new Map<string, DraftFile[]>(), cursor = store.openCursor();
		cursor.onsuccess = () => {
			const value = cursor.result;
			if (!value) return;
			if (typeof value.key === "string" && Array.isArray(value.value) && value.value.length) result.set(value.key, value.value);
			value.continue();
		};
		transaction.oncomplete = () => resolve(result);
		transaction.onabort = transaction.onerror = () => reject(new Error("Cannot read saved attachments."));
	});
}
export async function copyDraftAttachments(source: string, target: string, commit: () => () => void): Promise<void> {
	if (source === target) throw new Error("Choose another conversation.");
	const transaction = await draftTransaction("readwrite");
	await new Promise<void>((resolve, reject) => {
		const store = transaction.objectStore("attachments");
		const read = store.get(source), destination = store.get(target);
		let completed = 0, failure: unknown, rollback: (() => void) | undefined;
		const ready = () => {
			if (++completed !== 2) return;
			try {
				if (destination.result?.length) throw new Error("The current conversation already has attachments.");
				const files = (read.result ?? []) as DraftFile[];
				if (files.length > FILE_COUNT || files.some(file => !(file.blob instanceof Blob) || file.blob.size > FILE_LIMIT)
					|| files.reduce((sum, file) => sum + file.blob.size, 0) > MESSAGE_FILE_LIMIT) throw new Error("Saved attachments exceed the message limits.");
				rollback = commit();
				if (files.length) store.put(files.map(file => ({ id: crypto.randomUUID(), name: file.name, blob: file.blob })), target);
			} catch (error) { failure = error; transaction.abort(); }
		};
		read.onsuccess = destination.onsuccess = ready;
		transaction.oncomplete = () => resolve();
		transaction.onabort = transaction.onerror = () => {
			try { rollback?.(); } finally { reject(failure ?? new Error("Cannot copy saved attachments.")); }
		};
	});
	dispatchEvent(new CustomEvent("pi-desk:draft-changed", { detail: target }));
}
/** Where an unanswered question's attached files are saved on this device, by the form's draft key. */
export const QUESTION_FILES = "question:";
/** Deletes the attached files saved for questions that `keep`, given the form's draft key, doesn't keep. */
export async function forgetQuestionFiles(keep: (draftKey: string) => boolean): Promise<void> {
	const transaction = await draftTransaction("readwrite");
	await new Promise<void>((resolve, reject) => {
		const store = transaction.objectStore("attachments"), cursor = store.openCursor();
		cursor.onsuccess = () => {
			const value = cursor.result;
			if (!value) return;
			if (typeof value.key === "string" && value.key.startsWith(QUESTION_FILES) && !keep(value.key.slice(QUESTION_FILES.length))) value.delete();
			value.continue();
		};
		transaction.oncomplete = () => resolve();
		transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error("Cannot tidy saved attachments."));
	});
}
export const encoded = (blob: Blob): Promise<string> => new Promise((resolve, reject) => {
	const reader = new FileReader();
	reader.onload = () => resolve(String(reader.result).split(",")[1]!);
	reader.onerror = () => reject(reader.error);
	reader.readAsDataURL(blob);
});

type SendUpload = (command: UploadCommand) => Promise<unknown>;
/** Tries in a row that got nothing across before an upload is given up, and the wait between them. */
const UPLOAD_TRIES = 5, UPLOAD_WAIT_MS = 2_000;
/** The connection dropped or the computer is busy; what the computer has of the file so far stays there. */
const interrupted = (error: unknown) => error instanceof TypeError || [429, 502, 503, 504].includes((error as { status?: number }).status ?? 0);
const lost = (error: unknown) => /ENOENT|Attachment.*unavailable|Upload contents changed|arrived different/.test(String(error));

/**
 * The files attached to one draft, kept on this device until the message is sent. With `early`, the open conversation
 * they are for, each is uploaded as soon as it is attached, so that sending needn't wait for it.
 */
export function useAttachments(key: string, report: (text: string) => void, early?: { session: string; send: SendUpload }) {
	const [stored, setStored] = useState<{ key: string; files: DraftFile[] }>();
	/** The share uploaded, of the files being uploaded. */
	const [progress, setProgress] = useState<Record<string, number>>({});
	const uploads = useRef(new Map<string, { session: string; id?: string; offset: number; running?: Promise<string> }>()), removed = useRef(new Set<string>());
	const earlyRef = useRef(early); earlyRef.current = early;
	const current = useRef(key); current.current = key;
	const files = stored?.key === key ? stored.files : [];
	const ready = stored?.key === key;
	useEffect(() => {
		let cancelled = false;
		const refresh = () => {
			void change(key).then(files => { if (!cancelled) setStored({ key, files }); })
				.catch(error => { if (!cancelled) report(String(error)); });
		};
		const changed = (event: Event) => { if ((event as CustomEvent).detail === key) refresh(); };
		refresh(); addEventListener("pi-desk:draft-changed", changed);
		return () => { cancelled = true; removeEventListener("pi-desk:draft-changed", changed); };
	}, [key]);
	const mutate = async (update: (files: DraftFile[]) => DraftFile[]) => {
		const files = await change(key, update);
		if (current.current === key) setStored({ key, files });
	};
	/** Uploads a file, or waits for its upload under way, and returns its ID there. */
	const transfer = (file: DraftFile, session: string, send: SendUpload): Promise<string> => {
		const known = file.uploaded?.session === session ? file.uploaded : undefined;
		const remember = (uploaded?: DraftFile["uploaded"]) => mutate(files => files.map(item => item.id === file.id ? { ...item, uploaded } : item));
		let upload = uploads.current.get(file.id);
		if (upload?.session !== session) uploads.current.set(file.id, upload = { session, id: known?.id, offset: known?.done ? file.blob.size : 0 });
		const state = upload;
		return state.running ??= (async () => {
			for (let failures = 0, restarted = false, done = known?.done;;) {
				try {
					if (removed.current.has(file.id)) throw new Error("The file was removed.");
					if (!state.id) {
						const response = await send({ kind: "upload_begin", name: file.name, size: file.blob.size }) as { result: { id: string } };
						state.id = response.result.id; state.offset = 0;
						await remember({ session, id: state.id });
					}
					while (state.offset < file.blob.size) {
						if (removed.current.has(file.id)) throw new Error("The file was removed.");
						const { id, offset } = state;
						setProgress(shares => ({ ...shares, [file.id]: offset / file.blob.size }));
						await send({ kind: "upload_chunk", id, offset, base64: await encoded(file.blob.slice(offset, offset + CHUNK_BYTES)) });
						state.offset = offset + CHUNK_BYTES; failures = 0;
					}
					// crypto.subtle exists only on secure origins; without it the host still checks the image itself.
					const sha256 = globalThis.crypto?.subtle ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", await file.blob.arrayBuffer()))]
						.map(byte => byte.toString(16).padStart(2, "0")).join("") : undefined;
					await send({ kind: "upload_finish", id: state.id, ...(sha256 ? { sha256 } : {}) });
					if (!done) await remember({ session, id: state.id, done: true });
					return state.id;
				} catch (error) {
					if (removed.current.has(file.id)) { if (state.id) await send({ kind: "upload_discard", id: state.id }); throw error; }
					// The computer deletes an upload that no message used within a day.
					if (lost(error)) {
						state.id = undefined; done = undefined; await remember();
						if (restarted) throw error;
						restarted = true;
					} else if (interrupted(error) && ++failures < UPLOAD_TRIES) await new Promise(resolve => setTimeout(resolve, UPLOAD_WAIT_MS));
					else throw error;
				}
			}
		})().finally(() => { state.running = undefined; setProgress(({ [file.id]: _, ...rest }) => rest); });
	};
	const waiting = files.map(file => file.id).join(" "), target = early?.session;
	useEffect(() => {
		if (!target) return;
		// Another conversation may be opened meanwhile; this one's uploads carry on. While it is open, its latest process is used.
		const send: SendUpload = command => (earlyRef.current?.session === target ? earlyRef.current : early!).send(command);
		// One at a time. A failure waits: sending tries again, and says what is wrong.
		void (async () => { for (const file of files) if (!file.uploaded?.done || file.uploaded.session !== target) await transfer(file, target, send).catch(() => {}); })();
	}, [waiting, target]);
	const add = async (values: FileList | File[]) => {
		// One at a time, each shown when it is ready: several opened photos would fill a phone's memory.
		for (const file of Array.from(values)) await attach({ id: crypto.randomUUID(), name: file.name, blob: await lighterPhoto(file) });
	};
	const attach = async (file: DraftFile) => {
		await mutate(previous => {
			const next = [...previous, file];
			if (next.length > FILE_COUNT) throw new Error("Attach up to eight files.");
			if (next.some(file => file.blob.size > FILE_LIMIT)) throw new Error("Each attachment must be at most 8 MiB.");
			if (next.reduce((sum, file) => sum + file.blob.size, 0) > MESSAGE_FILE_LIMIT) throw new Error("Attachments must total at most 32 MiB.");
			return next;
		}).catch(error => report(String(error)));
	};
	return {
		files, ready, progress,
		add: (values: FileList | File[]) => { void add(values).catch(error => report(String(error))); },
		remove: (id: string) => {
			removed.current.add(id);
			// An upload under way deletes its copy itself. One that can't be deleted now goes within a day.
			const uploaded = files.find(file => file.id === id)?.uploaded;
			if (uploaded && uploaded.session === early?.session && !uploads.current.get(id)?.running) void early.send({ kind: "upload_discard", id: uploaded.id }).catch(() => {});
			void mutate(files => files.filter(file => file.id !== id)).catch(error => report(String(error)));
		},
		clear: (ids: string[]) => mutate(files => files.filter(file => !ids.includes(file.id))),
		upload: async (session: string, send: SendUpload) => {
			const ids: string[] = [];
			for (const file of files) ids.push(await transfer(file, session, send));
			return ids;
		},
	};
}

function FilePreview({ file }: { file: DraftFile }) {
	const [url, setUrl] = useState("");
	useEffect(() => {
		if (!/^image\/(png|jpeg|gif|webp)$/.test(file.blob.type)) return;
		const url = URL.createObjectURL(file.blob); setUrl(url);
		return () => URL.revokeObjectURL(url);
	}, [file.blob]);
	return url ? <img src={url} alt="" /> : <span className="file-icon">▤</span>;
}
/** `progress`: the share uploaded, of the files being uploaded. */
export function AttachmentList({ files, progress, disabled, remove }: { files: DraftFile[]; progress?: Record<string, number>; disabled: boolean; remove: (id: string) => void }) {
	if (!files.length) return null;
	return <div className="attachments">{files.map(file => <div className="attachment" key={file.id}>
		<FilePreview file={file} />
		<div><strong title={file.name}>{file.name}</strong><small>{file.blob.size < 1024 * 1024
			? `${Math.ceil(file.blob.size / 1024)} KiB` : `${(file.blob.size / 1024 / 1024).toFixed(1)} MiB`}{progress?.[file.id] !== undefined && ` · ${Math.round(progress[file.id]! * 100)}% uploaded`}</small></div>
		<button type="button" disabled={disabled} aria-label={`Remove ${file.name}`} onClick={() => remove(file.id)}>×</button>
	</div>)}</div>;
}
