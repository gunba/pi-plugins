import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { AUDIO_LEFT_OUT, hearsAudio, isAudio } from "../../pi-codex-wire/extensions/audio.ts";

/**
 * Whether a JPEG's picture is all there: its markers lead to the one that ends it. More may follow in the same file, as
 * the video of a phone's motion photo does.
 */
function wholeJpeg(bytes: Buffer): boolean {
	for (let at = bytes.indexOf(0xff, 2); at >= 0 && at + 1 < bytes.length; at = bytes.indexOf(0xff, at)) {
		const marker = bytes[at + 1]!;
		if (marker === 0xd9) return true;
		if (marker === 0xff) at++;
		// These stand alone. A zero says that the byte before it belongs to the picture's data.
		else if (marker <= 0x01 || marker >= 0xd0 && marker <= 0xd8) at += 2;
		else if (at + 4 > bytes.length) return false;
		else at += 2 + bytes.readUInt16BE(at + 2);
	}
	return false;
}

/**
 * Why an image file cannot be read, or undefined when its structure is sound: PNG chunk CRCs and IEND, the marker that
 * ends a JPEG's picture, and the WebP RIFF size. GIFs aren't checked: providers read those that lack their trailer or
 * have bytes after it. Cheap enough to run on every image a request carries.
 */
export function imageDamage(data: Uint8Array): string | undefined {
	const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
		let at = 8, sawData = false;
		while (at + 12 <= bytes.length) {
			const length = bytes.readUInt32BE(at), type = bytes.toString("latin1", at + 4, at + 8);
			if (at + 12 + length > bytes.length) return `PNG chunk ${type} at byte ${at} runs past the end of the file`;
			if ((crc32(bytes.subarray(at + 4, at + 8 + length)) >>> 0) !== bytes.readUInt32BE(at + 8 + length)) return `PNG chunk ${type} at byte ${at} is corrupt`;
			if (type === "IDAT") sawData = true;
			if (type === "IEND") return sawData ? undefined : "PNG has no image data";
			at += 12 + length;
		}
		return "PNG ends before its IEND chunk";
	}
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return wholeJpeg(bytes) ? undefined : "JPEG ends before its end marker";
	if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
		return bytes.length >= 8 && bytes.readUInt32LE(4) + 8 <= bytes.length ? undefined : "WebP is shorter than its declared size";
}

export const DAMAGED_IMAGE_NOTE = (reason: string) => `[An attached image could not be read and was left out: ${reason}.]`;

type Content = { type: string; data?: string; mimeType?: string; text?: string };
type Message = { role: string; content?: unknown; timestamp?: number; stopReason?: string; errorMessage?: string; provider?: string; model?: string };
const REJECTED = /could not process image|invalid[_ ]image|image (?:is )?(?:invalid|corrupt|unsupported|could not be (?:processed|decoded))|unsupported image/i;
const REJECTED_AUDIO = /\baudio\b/i;
const checked = new Map<string, string | undefined>();
// The same image is the same object in every request of a conversation: looked up without hashing it again.
const verdicts = new WeakMap<Content, string | undefined>();
function damageOf(image: Content): string | undefined {
	if (verdicts.has(image)) return verdicts.get(image);
	const damage = damageByContent(image);
	verdicts.set(image, damage);
	return damage;
}
function damageByContent(image: Content): string | undefined {
	const data = image.data ?? "", key = createHash("sha1").update(data).digest("hex");
	if (!checked.has(key)) {
		let damage: string | undefined;
		try { damage = imageDamage(Buffer.from(data, "base64")); } catch { damage = "it is not valid base64"; }
		checked.set(key, damage);
		if (checked.size > 500) checked.delete(checked.keys().next().value!);
	}
	return checked.get(key);
}
/**
 * Images left out of the provider request, never the session: damaged ones, and those sent in a turn the provider
 * rejected for an image, so one bad file cannot make every later request in the conversation fail. Recordings, which
 * travel as images of type audio/*, are left out of requests to a model that can't listen (listens false) and after a
 * rejection that names audio, but are not checked for damage: read accepts only the formats Codex sends.
 */
export function withoutUnreadableImages<T extends Message>(messages: T[], rejectedAt: number[], listens: boolean,
	audioRejectedAt: number[]): T[] | undefined {
	// The turn a rejection answered: after the last reply before it that shows the provider took what came earlier. An
	// aborted reply shows nothing, and a recording only reached models that listen: other replies were sent without it.
	const turns = (times: number[], took: (message: Message) => boolean) => times.map(at => {
		const before = messages.filter(message => message.role === "assistant" && message.stopReason !== "error"
			&& message.stopReason !== "aborted" && took(message) && (message.timestamp ?? 0) < at);
		return [Math.max(0, ...before.map(message => message.timestamp ?? 0)), at] as const;
	});
	const windows = turns(rejectedAt, () => true);
	const audioWindows = turns(audioRejectedAt, message => hearsAudio({ provider: message.provider ?? "", id: message.model ?? "" }));
	const within = (message: Message, spans: (readonly [number, number])[]) =>
		spans.some(([from, to]) => (message.timestamp ?? 0) > from && (message.timestamp ?? 0) <= to);
	let changed = false;
	const next = messages.map(message => {
		if (!Array.isArray(message.content) || !message.content.some((part: Content) => part?.type === "image")) return message;
		const rejected = within(message, windows), rejectedAudio = within(message, audioWindows);
		let replaced = false;
		const content = (message.content as Content[]).map(part => {
			if (part?.type !== "image") return part;
			if (isAudio(part)) {
				if (listens && !rejectedAudio) return part;
				replaced = changed = true;
				return { type: "text", text: listens ? "[A recording was left out: the model's provider could not process it.]" : AUDIO_LEFT_OUT };
			}
			const reason = rejected ? "the model's provider could not process it" : damageOf(part);
			if (!reason) return part;
			replaced = changed = true;
			return { type: "text", text: DAMAGED_IMAGE_NOTE(reason) };
		});
		return replaced ? { ...message, content } : message;
	});
	return changed ? next : undefined;
}
/**
 * The messages with the images and recordings this model's requests leave out (withoutUnreadableImages), for code that
 * builds a request outside Pi's request hooks: compaction summaries and Codex compaction.
 */
export function sendable<T extends Message>(messages: T[], branch: readonly { type: string; message?: Message }[],
	model: { provider: string; id: string } | undefined): T[] {
	return withoutUnreadableImages(messages, imageRejections(branch), hearsAudio(model), audioRejections(branch)) ?? messages;
}
/** Timestamps of requests a provider rejected naming audio, from the session branch. */
export function audioRejections(branch: readonly { type: string; message?: Message }[]): number[] {
	return branch.flatMap(entry => entry.type === "message" && entry.message?.role === "assistant" && entry.message.stopReason === "error"
		&& REJECTED_AUDIO.test(entry.message.errorMessage ?? "") ? [entry.message.timestamp ?? 0] : []);
}
/** Timestamps of requests a provider rejected because of an image, from the session branch. */
export function imageRejections(branch: readonly { type: string; message?: Message }[]): number[] {
	return branch.flatMap(entry => entry.type === "message" && entry.message?.role === "assistant" && entry.message.stopReason === "error"
		&& REJECTED.test(entry.message.errorMessage ?? "") ? [entry.message.timestamp ?? 0] : []);
}
