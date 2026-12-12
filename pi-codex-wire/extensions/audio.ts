/**
 * Audio for models that listen to it. Pi's messages carry only text and images, so a recording travels through Pi as an
 * image block whose MIME type is audio/*; Codex Wire sends it to Codex as input_audio (shapeModelBody), and requests to
 * any model that can't listen leave it out (pi-output-budget/extensions/image-check.ts).
 */

/** The formats Codex 0.177 sends, by the MIME type it gives each (codex-rs/utils/audio canonical_audio_mime). */
export const AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  ".wav": "audio/wav", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".webm": "audio/webm", ".ogg": "audio/ogg",
};

// Codex models whose catalog lists audio input: gpt-6.3-astra, read with client 0.177.3 on 12 December 2026. Codex
// Wire records each model's input_modalities from the live catalog, which take precedence.
const LISTENING = new Set(["gpt-6.3-astra"]);
const liveKey = Symbol.for("pi.codex.audio-input.v1");
const shared = globalThis as typeof globalThis & { [liveKey]?: Map<string, boolean> };
// Shared by every extension loader in this process, like Codex capacities (pi-context-window/config.ts).
const live = shared[liveKey] ??= new Map();

export function recordAudioInput(modelId: string, modalities: unknown): void {
  if (Array.isArray(modalities)) live.set(modelId, modalities.includes("audio"));
}

/** Whether requests to this model can carry audio: only Codex models whose catalog lists audio input. */
export function hearsAudio(model: { provider: string; id: string } | undefined): boolean {
  return model?.provider === "openai-codex" && (live.get(model.id) ?? LISTENING.has(model.id));
}

/** What a model that can't listen gets in place of a recording. */
export const AUDIO_LEFT_OUT = "[A recording was left out: this model can't listen to audio.]";

export const isAudio = (part: unknown): part is { type: "image"; data: string; mimeType: string } => {
  const block = part as { type?: unknown; data?: unknown; mimeType?: unknown } | null;
  return block?.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string" && block.mimeType.startsWith("audio/");
};

/** The audio format of a file's first bytes, whatever its name says, as Codex identifies it; undefined for other data. */
export function audioType(head: Uint8Array): string | undefined {
  const bytes = Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE") return "audio/wav";
  if (bytes.toString("latin1", 0, 3) === "ID3" || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mpeg";
  if (bytes.toString("latin1", 4, 8) === "ftyp") return "audio/mp4";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "audio/webm";
  if (bytes.toString("latin1", 0, 4) === "OggS") return "audio/ogg";
}
