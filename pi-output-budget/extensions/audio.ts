import { execFile } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";
import { AUDIO_EXTENSIONS, audioType, hearsAudio } from "../../pi-codex-wire/extensions/audio.ts";

/** What read's description adds for audio. */
export const READ_AUDIO = "Audio files (wav, mp3, m4a, webm, ogg) are attached to the result for you to hear, on models that listen to audio (GPT-6.3 Astra).";

/**
 * The largest recording read sends. Codex takes 50 MB, but the recording stays in the conversation and its session
 * file, and is sent again whenever a request can't continue the last one; compressed speech is about 0.4 MB a minute.
 */
const AUDIO_BYTES = 20 * 1024 * 1024;
/** The longest recording Responses accepts (codex-rs/utils/audio MAX_AUDIO_SECONDS). */
const AUDIO_SECONDS = 20 * 60;

export const isAudioPath = (path: string) => extname(path).toLowerCase() in AUDIO_EXTENSIONS;

/** The recording's length in seconds by ffprobe, undefined where ffprobe isn't installed, or why it can't be read. */
function probe(path: string): Promise<number | undefined | Error> {
  return new Promise(done => execFile("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
    { timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return done(undefined);
      const seconds = Number.parseFloat(String(stdout));
      done(error || !Number.isFinite(seconds) ? new Error(String(stderr).trim().split("\n")[0] || "ffprobe found no audio") : seconds);
    }));
}

const minutes = (seconds: number) => `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;

/**
 * Pi's read for an audio file: the recording as an image block of its audio type (pi-codex-wire/extensions/audio.ts),
 * after a note that says what it is. A model that can't listen, a file over AUDIO_BYTES or AUDIO_SECONDS, and data that
 * isn't one of the formats Codex sends are refused, since a recording the provider rejects would be sent again with
 * every later request until it is left out.
 */
export async function readAudio(path: string, cwd: string, model: { provider: string; id: string; name?: string } | undefined) {
  const name = basename(path);
  if (!hearsAudio(model)) {
    throw new Error(`${model?.name ?? "This model"} can't listen to audio. GPT-6.3 Astra can: switch the conversation to it to hear ${name}.`);
  }
  const file = resolve(cwd, path.replace(/^@/, "").replace(/^~(?=$|[\\/])/, homedir()));
  const size = (await stat(file)).size;
  const megabytes = (size / 1024 / 1024).toFixed(1);
  if (size > AUDIO_BYTES) {
    throw new Error(`${name} is ${megabytes} MB, over the 20 MB limit for a recording. Make a smaller copy to read, for example with ffmpeg -i <file> -ac 1 -b:a 48k <copy>.mp3 (about 7 MB for 20 minutes).`);
  }
  const head = Buffer.alloc(16), handle = await open(file);
  try { await handle.read(head, 0, 16, 0); } finally { await handle.close(); }
  const mimeType = audioType(head);
  if (!mimeType) throw new Error(`${name} is not WAV, MP3, M4A, WebM or Ogg audio.`);
  const seconds = await probe(file);
  if (seconds instanceof Error) throw new Error(`${name} can't be read as audio: ${seconds.message}`);
  if (seconds !== undefined && seconds > AUDIO_SECONDS) {
    throw new Error(`${name} is ${minutes(seconds)} long; a model listens to at most 20 minutes of one recording. Split it first, for example with ffmpeg -i <file> -f segment -segment_time 1200 -c copy <part>%02d${extname(name)}.`);
  }
  const note = `Recording ${name} (${seconds !== undefined ? `${minutes(seconds)}, ` : ""}${megabytes} MB) is attached to this result for you to hear.`;
  return { content: [{ type: "text" as const, text: note }, { type: "image" as const, data: (await readFile(file)).toString("base64"), mimeType }],
    details: undefined, structuredContent: note };
}
