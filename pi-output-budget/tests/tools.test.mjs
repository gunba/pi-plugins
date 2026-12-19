import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import extension, { readTool } from "../extensions/index.ts";
import { ArtifactStore } from "../extensions/artifacts.ts";

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-output-tools-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = cwd;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
    await rm(cwd, { recursive: true, force: true });
  });
  const tools = new Map(), handlers = new Map();
  extension({ registerTool: tool => tools.set(tool.name, tool), on: (name, fn) => handlers.set(name, fn) });
  // The budget hook is the last tool_result handler registered.
  return { cwd, tools, budget: handlers.get("tool_result"), ctx: { cwd, isProjectTrusted: () => false }, store: new ArtifactStore(join(cwd, "tool-output")) };
}
const lines = count => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");

test("read is Pi's read, with page for documents: 2000 lines, then an offset to continue, and a plain answer past the end", async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, "long.txt"), lines(2500));
  const read = f.tools.get("read");
  const result = await read.execute("id", { path: "long.txt" }, undefined, undefined, f.ctx);
  assert.match(result.content[0].text, /line 2000\n\n\[Showing lines 1-2000 of 2500\. Use offset=2001 to continue\.\]$/);
  assert.deepEqual(Object.keys(read.parameters.properties).sort(), ["limit", "offset", "page", "path"]);
  const past = await read.execute("id", { path: "long.txt", offset: 3000 }, undefined, undefined, f.ctx);
  assert.equal(past.content[0].text, "[The file has 2500 lines; offset 3000 is past the end. Nothing more to read.]");
});

/** A mono WAV file of silence, 16-bit at 8 kHz unless given another rate and sample size. */
function wav(seconds, rate = 8000, bytesPerSample = 2) {
  const bytes = rate * bytesPerSample * seconds, head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + bytes, 4); head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * bytesPerSample, 28); head.writeUInt16LE(bytesPerSample, 32); head.writeUInt16LE(8 * bytesPerSample, 34);
  head.write("data", 36, "latin1"); head.writeUInt32LE(bytes, 40);
  return Buffer.concat([head, Buffer.alloc(bytes, bytesPerSample === 1 ? 0x80 : 0)]);
}
const astra = { provider: "openai-codex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra" };
const ffprobe = spawnSync("ffprobe", ["-version"]).error === undefined;
const ffmpeg = ffprobe && spawnSync("ffmpeg", ["-version"]).error === undefined;

test("read attaches a recording for a model that listens, and refuses one it can't send", async t => {
  const f = await fixture(t);
  const read = f.tools.get("read"), ctx = model => ({ ...f.ctx, model });
  await writeFile(join(f.cwd, "note.wav"), wav(2));
  const result = await read.execute("id", { path: "note.wav" }, undefined, undefined, ctx(astra));
  assert.match(result.content[0].text, ffprobe ? /^Recording note\.wav \(0 min 2 s, 0\.0 MB\) is attached/ : /^Recording note\.wav \(0\.0 MB\) is attached/);
  assert.deepEqual({ ...result.content[1], data: Buffer.from(result.content[1].data, "base64").equals(wav(2)) },
    { type: "image", mimeType: "audio/wav", data: true });
  assert.equal(result.structuredContent, result.content[0].text);
  await assert.rejects(read.execute("id", { path: "note.wav" }, undefined, undefined, ctx({ provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" })),
    /model \(Claude Opus 5\.5\) can't listen to audio\. GPT-6\.3 Astra through the ChatGPT sign-in can/);
  const viaUrl = await read.execute("id", { path: pathToFileURL(join(f.cwd, "note.wav")).href }, undefined, undefined, ctx(astra));
  assert.equal(viaUrl.content[1].mimeType, "audio/wav", "a path read accepts, such as a file URL, works for audio too");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(read.execute("id", { path: "note.wav" }, controller.signal, undefined, ctx(astra)), /abort/i);
  await writeFile(join(f.cwd, "fake.mp3"), "not audio at all");
  await assert.rejects(read.execute("id", { path: "fake.mp3" }, undefined, undefined, ctx(astra)), /fake\.mp3 is not WAV, MP3, M4A, WebM or Ogg audio/);
  await writeFile(join(f.cwd, "big.wav"), Buffer.concat([wav(0), Buffer.alloc(21 * 1024 * 1024)]));
  await assert.rejects(read.execute("id", { path: "big.wav" }, undefined, undefined, ctx(astra)), /big\.wav is 21\.0 MB, over the 20 MB limit/);
});

test("read refuses a recording longer than 20 minutes", { skip: !ffprobe && "measuring a recording's length needs ffprobe" }, async t => {
  const f = await fixture(t);
  await writeFile(join(f.cwd, "long.wav"), wav(21 * 60, 1000, 1));
  await assert.rejects(f.tools.get("read").execute("id", { path: "long.wav" }, undefined, undefined, { ...f.ctx, model: astra }),
    /long\.wav is 21 min 0 s long; a model listens to at most 20 minutes/);
});

test("read takes a recording without a recorded length and refuses a file without audio", { skip: !ffmpeg && "making the recordings needs ffmpeg and ffprobe" }, async t => {
  const f = await fixture(t);
  const make = (name, ...args) => spawnSync("ffmpeg", ["-v", "error", "-y", ...args, join(f.cwd, name)]).status;
  // Browsers record WebM live, without the length in its header.
  assert.equal(make("live.webm", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libopus", "-live", "1", "-f", "webm"), 0);
  assert.equal(make("silent.webm", "-f", "lavfi", "-i", "color=c=black:s=16x16:d=1", "-c:v", "libvpx", "-f", "webm"), 0);
  const read = f.tools.get("read"), ctx = { ...f.ctx, model: astra };
  const live = await read.execute("id", { path: "live.webm" }, undefined, undefined, ctx);
  assert.match(live.content[0].text, /^Recording live\.webm \(\d+\.\d MB\) is attached/);
  await assert.rejects(read.execute("id", { path: "silent.webm" }, undefined, undefined, ctx), /silent\.webm can't be read as audio: it has no audio stream/);
});

test("cancelled reads stop", async t => {
  const f = await fixture(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(readTool().execute("id", { path: "none" }, controller.signal, undefined, f.ctx), /abort/i);
});

test("other tools' long text becomes a short excerpt, with the whole of it in a file read can open", async t => {
  const f = await fixture(t);
  const text = lines(2500);
  const result = await f.budget({ toolName: "web_fetch", content: [{ type: "text", text }], details: { model: "parallel" }, isError: true, usage: { input: 1 } }, f.ctx);
  const path = f.store.path(result.details.outputArtifact);
  assert.equal(result.content[0].text, `[Output: 2,500 lines, 23.3KB. Below: its first 40 lines. The whole output: ${path} (read or grep it for more).]\n${lines(40)}`);
  assert.equal(await readFile(path, "utf8"), text);
  assert.equal(result.details.model, "parallel");
  assert.equal(result.isError, undefined, "omitted patches keep the original error flag");
  assert.equal(result.usage, undefined, "omitted patches keep native nested usage");
  // Long lines: as many whole lines as fit in 3,000 bytes, or the start of one.
  const wide = await f.budget({ toolName: "web_fetch", content: [{ type: "text", text: Array.from({ length: 100 }, () => "x".repeat(1000)).join("\n") }] }, f.ctx);
  assert.match(wide.content[0].text, /^\[Output: 100 lines, 97\.8KB\. Below: its first 2 lines\..*\]\nx{1000}\nx{1000}$/);
  const line = await f.budget({ toolName: "web_fetch", content: [{ type: "text", text: "y".repeat(60_000) }] }, f.ctx);
  assert.match(line.content[0].text, /^\[Output: 1 line, 58\.6KB\. Below: its first line\..*\]\ny{3000}$/);
});

test("short results, images, results already cut and non-record details are left alone or kept whole", async t => {
  const f = await fixture(t);
  assert.equal(await f.budget({ toolName: "web_fetch", content: [{ type: "text", text: lines(10) }] }, f.ctx), undefined);
  assert.equal(await f.budget({ toolName: "show", content: [{ type: "text", text: lines(3000) }, { type: "image", data: "", mimeType: "image/png" }] }, f.ctx), undefined);
  assert.equal(await f.budget({ toolName: "web_fetch", content: [{ type: "text", text: lines(3000) }], details: { outputBudgeted: true } }, f.ctx), undefined);
  const arrayDetails = await f.budget({ toolName: "web_fetch", content: [{ type: "text", text: lines(3000) }], details: ["native"] }, f.ctx);
  assert.equal(arrayDetails.details, undefined, "non-record native details must not be reshaped");
});

test("Pi's own tools: a spilled output becomes an excerpt of the saved whole; images and details stay", async t => {
  const f = await fixture(t);
  assert.equal(await f.budget({ toolName: "bash", content: [{ type: "text", text: lines(5000) }] }, f.ctx), undefined);
  assert.equal(await f.budget({ toolName: "mcp__docs__search", content: [{ type: "text", text: lines(5000) }] }, f.ctx), undefined);
  const file = join(f.cwd, "bash-output.log");
  await writeFile(file, lines(5000));
  const content = [{ type: "text", text: `tail\n\n[Showing lines 4001-5000 of 5000. Full output: ${file}]` }];
  const result = await f.budget({ toolName: "bash", content, details: { fullOutputPath: file, exitCode: 2 } }, f.ctx);
  const saved = f.store.path(result.details.full_output_artifact);
  // A command's excerpt keeps its start, where the first error often is, and its end.
  const all = lines(5000).split("\n");
  assert.equal(result.content[0].text, `[Output: 5,000 lines, 47.7KB. Below: its first 13 lines and last 27 lines. The whole output: ${saved} (read or grep it for more).]\n${all.slice(0, 13).join("\n")}\n[… lines 14–4,973 are left out …]\n${all.slice(-27).join("\n")}`);
  assert.equal(result.details.exitCode, 2);
  assert.equal(await f.store.get(result.details.full_output_artifact), lines(5000));
  // Images are kept after the excerpt.
  const image = { type: "image", data: "", mimeType: "image/png" };
  // A program's notes after its output (pi-tools) aren't in the spill file and are kept.
  const notes = { type: "text", text: "1 operation failed: bash: exit 1" };
  const script = await f.budget({ toolName: "codemode", content: [{ type: "text", text: "cut" }, image, notes], details: { fullOutputPath: file } }, f.ctx);
  assert.match(script.content[0].text, /^\[Output: 5,000 lines, .*Below: its first 13 lines and last 27 lines\..*\]\nline 1\n[^]*\n\[… lines 14–4,973 are left out …\]\n/);
  assert.deepEqual(script.content.slice(1), [image, notes]);
  // A spill path from another tool's payload, or a missing spill file, is not followed.
  assert.equal(await f.budget({ toolName: "web_search", content: [{ type: "text", text: "small" }], details: { fullOutputPath: file } }, f.ctx), undefined);
  assert.equal(await f.budget({ toolName: "bash", content, details: { fullOutputPath: join(f.cwd, "missing.log") } }, f.ctx), undefined);
});
