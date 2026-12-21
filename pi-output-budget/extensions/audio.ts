import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, readFile, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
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

/**
 * The file Pi's read would open for path. Pi's resolution (~, file:// URLs, Windows shell paths such as /c/Users,
 * Unicode spaces, and macOS name variants) isn't exported, so its read is started with file operations that record the
 * file it found and stop it there. It asks access about one spelling after another, going on only after an ENOENT;
 * when none exists, the answer is the path as written.
 */
async function piPath(path: string, cwd: string): Promise<string> {
  let resolved: string | undefined;
  const stop = new Error("Resolved.");
  const halt = async (file: string) => { resolved = file; throw stop; };
  // An unreadable match is the answer too: readAudio then says why.
  const look = async (file: string) => {
    resolved ??= file;
    try { await access(file, constants.R_OK); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") resolved = file; throw error; }
  };
  const read = createReadToolDefinition(cwd, { operations: { access: look, readFile: halt, detectImageMimeType: halt } });
  try { await read.execute("audio-path", { path }, undefined, undefined, { cwd } as Parameters<typeof read.execute>[4]); }
  catch (error) { if (error !== stop && resolved === undefined) throw error; }
  return resolved ?? resolve(cwd, path);
}

/**
 * The recording's length in seconds by ffprobe: undefined where ffprobe isn't installed or the file doesn't record a
 * length (a WebM recorded live, as browsers write them), or why it isn't audio (no audio stream, or unreadable).
 */
function probe(path: string, signal: AbortSignal | undefined): Promise<number | undefined | Error> {
  const args = ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type,duration:format=duration", "-of", "json", path];
  return new Promise((done, fail) => execFile("ffprobe", args, { timeout: 30_000, windowsHide: true, signal }, (error, stdout, stderr) => {
    if (signal?.aborted) return fail(signal.reason);
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return done(undefined);
    if (error) return done(new Error(String(stderr).trim().split("\n")[0] || "ffprobe could not read it"));
    let found: { streams?: { codec_type?: string; duration?: string }[]; format?: { duration?: string } };
    try { found = JSON.parse(String(stdout)); } catch { return done(new Error("ffprobe could not read it")); }
    if (!found.streams?.some(stream => stream.codec_type === "audio")) return done(new Error("it has no audio stream"));
    const seconds = [found.streams[0]?.duration, found.format?.duration].map(value => Number.parseFloat(value ?? "")).find(Number.isFinite);
    done(seconds);
  }));
}

function minutes(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

/**
 * Pi's read for an audio file: the recording as an image block of its audio type (pi-codex-wire/extensions/audio.ts),
 * after a note that says what it is. A model that can't listen, a file over AUDIO_BYTES or AUDIO_SECONDS, and data that
 * isn't one of the formats Codex sends are refused, since a recording the provider rejects is sent again with the next
 * request before it is left out (pi-output-budget/extensions/image-check.ts).
 */
export async function readAudio(path: string, cwd: string, model: { provider: string; id: string; name?: string } | undefined,
  signal: AbortSignal | undefined) {
  signal?.throwIfAborted();
  const file = await piPath(path, cwd), name = basename(file);
  if (!hearsAudio(model)) {
    throw new Error(`This conversation's model (${model?.name ?? "none"}) can't listen to audio. GPT-6.3 Astra through the ChatGPT sign-in can: switch the conversation to it to hear ${name}.`);
  }
  await access(file, constants.R_OK);
  const size = (await stat(file)).size;
  const megabytes = (size / 1024 / 1024).toFixed(1);
  if (size > AUDIO_BYTES) {
    throw new Error(`${name} is ${megabytes} MB, over the 20 MB limit for a recording. Make a smaller copy to read, for example with ffmpeg -i <file> -ac 1 -b:a 48k <copy>.mp3 (about 7 MB for 20 minutes).`);
  }
  const head = Buffer.alloc(16), handle = await open(file);
  try { await handle.read(head, 0, 16, 0); } finally { await handle.close(); }
  const mimeType = audioType(head);
  if (!mimeType) throw new Error(`${name} is not WAV, MP3, M4A, WebM or Ogg audio.`);
  const seconds = await probe(file, signal);
  if (seconds instanceof Error) throw new Error(`${name} can't be read as audio: ${seconds.message}.`);
  if (seconds !== undefined && seconds > AUDIO_SECONDS) {
    throw new Error(`${name} is ${minutes(seconds)} long; a model listens to at most 20 minutes of one recording. Split it first, for example with ffmpeg -i <file> -f segment -segment_time 1200 -c copy <part>%02d${extname(name)}.`);
  }
  const data = (await readFile(file, { signal })).toString("base64");
  const note = `Recording ${name} (${seconds !== undefined ? `${minutes(seconds)}, ` : ""}${megabytes} MB) is attached to this result for you to hear.`;
  return { content: [{ type: "text" as const, text: note }, { type: "image" as const, data, mimeType }], details: undefined, structuredContent: note };
}
