import { open, readFile, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { dirname, join, resolve } from "node:path";
import {
  createReadToolDefinition, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, getAgentDir, SettingsManager, truncateHead,
  type ExtensionAPI, type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { ArtifactStore } from "./artifacts.ts";
import { collapseProgress, imageSource } from "./text.ts";
import { acquireArtifactAccess } from "./ownership.ts";
import { capAnthropicImages } from "./image-budget.ts";
import { sendable } from "./image-check.ts";
import { SUPERSEDED, withoutSuperseded } from "./superseded.ts";
import { editHint, gitRoot, missingPath, missingPathHint, selfKillHint } from "./repair.ts";
import type { Static } from "typebox";
import { documentOperations, READ_DOCUMENTS, ReadParameters } from "../../pi-show/extensions/document-read.ts";
import { isAudioPath, READ_AUDIO, readAudio } from "./audio.ts";

export function outputArtifactStore(): ArtifactStore {
  return new ArtifactStore(join(getAgentDir(), "tool-output"));
}

/**
 * The most an image read sends, within the model's own limits (Pi's are 2000 pixels a side and 4.5 MB). Every
 * request resends every image in the conversation, and full-size screenshots pushed conversations past
 * Anthropic's 32 MB request limit.
 */
const IMAGE_BYTES = 1.5 * 1024 * 1024;

/** The context the native reader sees: Pi resizes to the model's image limits, so the cap goes into them. */
function imageCapped(ctx: ExtensionToolContext): ExtensionToolContext {
  const model = ctx.model, images = model?.inputLimits?.images;
  if (!model) return ctx;
  const resize = { ...images?.resize, maxBytes: Math.min(images?.resize?.maxBytes ?? IMAGE_BYTES, IMAGE_BYTES) };
  return Object.create(ctx, { model: { value: { ...model, inputLimits: { ...model.inputLimits, images: { ...images, resize } } } } });
}

/** Pi's tools cut their own output (read, bash and PowerShell, grep, find and ls at 2000 lines or 50 KB; codemode
 * and MCP tools at their own limits), so their results are left as Pi made them. */
const piTool = (tool: string) => ["read", "bash", "powershell", "grep", "find", "ls", "codemode"].includes(tool) || tool.startsWith("mcp__");

/**
 * A document's page read as an image, labelled with the page: Pi's read names only the file ("Read image file a.pdf
 * [image/png]"), and a model shown several pages then guesses which is which. The label of the text and of a program's
 * value (its note) both name it.
 */
function withPage<T extends { content: ({ type: string; text?: string })[]; structuredContent?: unknown }>(result: T, page: unknown): T {
  if (page === undefined || !result.content.some(block => block.type === "image")) return result;
  const label = (text: string) => text.replace(/^(Read image file .*) \[/, (_label, file: string) => `${imageSource(file, page)} [`);
  const value = result.structuredContent as { note?: unknown } | undefined;
  return { ...result, content: result.content.map(block => block.type === "text" && block.text !== undefined ? { ...block, text: label(block.text) } : block),
    ...(value && typeof value === "object" && typeof value.note === "string" ? { structuredContent: { ...value, note: label(value.note) } } : {}) };
}
/**
 * Pi's read, with images capped at IMAGE_BYTES, PDF and Office files read as text or a page as an image (pi-show), and
 * audio files attached for models that listen (audio.ts). Its text output is Pi's own: 2000 lines or 50 KB, then offset.
 */
export function readTool() {
  const definition = createReadToolDefinition(process.cwd());
  return { ...definition, description: `${definition.description} ${READ_DOCUMENTS} ${READ_AUDIO}`, parameters: ReadParameters,
    async execute(id: string, { page, ...params }: Static<typeof ReadParameters>, signal: AbortSignal | undefined,
    update: Parameters<typeof definition.execute>[3], ctx: ExtensionToolContext) {
    if (page === undefined && isAudioPath(params.path)) return readAudio(params.path, ctx.cwd, ctx.model, signal);
    const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
    const native = createReadToolDefinition(ctx.cwd, { autoResizeImages: settings.getImageAutoResize(), resizeOptions: { maxBytes: IMAGE_BYTES },
      operations: documentOperations(page) });
    try { return withPage(await native.execute(id, params, signal, update, imageCapped(ctx)), page); }
    catch (error) {
      // Reading past the end is an answer, not a failure: there is nothing more.
      const past = /Offset (\d+) is beyond end of file \((\d+) lines? total\)/.exec(error instanceof Error ? error.message : String(error));
      if (!past) throw error;
      return { content: [{ type: "text" as const, text: `[The file has ${past[2]} lines; offset ${past[1]} is past the end. Nothing more to read.]` }], details: undefined };
    }
  } };
}

/** How much of a long output the model sees: the lines most likely to matter, and where the whole is. */
const EXCERPT_LINES = 40, EXCERPT_BYTES = 3_000;
/** Room kept for the line between a command's first and last lines. */
const GAP_BYTES = 60;

/** The start or end of `text` within `bytes`, cut between characters. */
function cut(text: string, from: "head" | "tail", bytes: number): string {
	const all = Buffer.from(text, "utf8");
	if (all.length <= bytes) return text;
	// A UTF-8 continuation byte is 10xxxxxx.
	let at = from === "head" ? bytes : all.length - bytes;
	if (from === "head") { while (at > 0 && (all[at]! & 0xc0) === 0x80) at--; return all.subarray(0, at).toString("utf8"); }
	while (at < all.length && (all[at]! & 0xc0) === 0x80) at++;
	return all.subarray(at).toString("utf8");
}
/** The first or last lines of `lines`, as many of `count` as fit in `bytes`, cut inside a line when one alone is longer. */
function edge(lines: string[], from: "head" | "tail", count: number, bytes: number): { lines: number; text: string } {
	let shown = from === "head" ? lines.slice(0, count) : lines.slice(-count);
	while (shown.length > 1 && Buffer.byteLength(shown.join("\n"), "utf8") > bytes) shown = from === "head" ? shown.slice(0, -1) : shown.slice(1);
	return { lines: shown.length, text: cut(shown.join("\n"), from, bytes) };
}
const count = (lines: number) => lines === 1 ? "line" : `${lines} lines`;
const fits = (lines: string[]) => lines.length <= EXCERPT_LINES && Buffer.byteLength(lines.join("\n"), "utf8") <= EXCERPT_BYTES;

/**
 * A long output as the model reads it: a line saying how long it is and where the whole of it is, then its first lines,
 * or for a command or program ("ends") a third of the room for its first lines and the rest for its last. A command's
 * end holds its result and last error, its start often the first error: in the Harness Leaderboard's runs the last
 * error was at the end of 66% of long outputs and the first at the start of 33%. There progress bars are shown as their
 * last frame, which can leave few enough lines to show whole. The model reads or greps the file for anything else;
 * sending 50 KB of a long output cost about 12,000 tokens, kept in every later request.
 *
 * `tail` is the end of a file too large to read whole, read apart from `text`, its start; `size` is the file's.
 */
export function excerpt(text: string, path: string, from: "head" | "ends", size = Buffer.byteLength(text, "utf8"), tail?: string): string {
	// A command's output ends with a line break, which would make an empty last line.
	const lines = (from === "ends" ? collapseProgress(text).replace(/\n$/, "") : text).split("\n");
	const length = tail === undefined ? `${lines.length.toLocaleString("en")} ${lines.length === 1 ? "line" : "lines"}, ${formatSize(size)}` : formatSize(size);
	const where = `The whole output: ${path} (read or grep it for more).`;
	if (from === "head") {
		const head = edge(lines, "head", EXCERPT_LINES, EXCERPT_BYTES);
		return `[Output: ${length}. Below: its first ${count(head.lines)}. ${where}]\n${head.text}`;
	}
	if (tail === undefined && fits(lines)) return `[Output: ${length}. Below: all of it${text.includes("\r") ? ", each progress bar as its last frame" : ""}. ${where}]\n${lines.join("\n")}`;
	const head = edge(lines, "head", EXCERPT_LINES / 4 + 3, EXCERPT_BYTES / 3);
	// One long line shows its start and its end.
	const rest = tail !== undefined ? collapseProgress(tail).replace(/\n$/, "").split("\n") : lines.length === 1 ? lines : lines.slice(head.lines);
	const end = edge(rest, "tail", EXCERPT_LINES - head.lines, EXCERPT_BYTES - GAP_BYTES - Buffer.byteLength(head.text, "utf8"));
	const left = lines.length - head.lines - end.lines;
	const gap = tail !== undefined ? "[… the middle is left out …]" : lines.length === 1 ? "[… the middle of the line is left out …]"
		: left > 1 ? `[… lines ${(head.lines + 1).toLocaleString("en")}–${(lines.length - end.lines).toLocaleString("en")} are left out …]`
		: left === 1 ? `[… line ${(head.lines + 1).toLocaleString("en")} is left out …]` : "[… part of a long line is left out …]";
	const which = lines.length === 1 && tail === undefined ? "its start and end" : `its first ${count(head.lines)} and last ${count(end.lines)}`;
	return `[Output: ${length}. Below: ${which}. ${where}]\n${head.text}\n${gap}\n${end.text}`;
}

/** The start (and for "ends" the end) of a saved output, without reading a very large file whole. */
async function excerptFile(path: string, from: "head" | "ends"): Promise<string> {
	const { size } = await stat(path);
	if (size <= 32 * 1024 * 1024) return excerpt(await readFile(path, "utf8"), path, from, size);
	const handle = await open(path, "r");
	try {
		const read = async (at: number) => {
			const buffer = Buffer.alloc(64 * 1024);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
			return buffer.subarray(0, bytesRead);
		};
		// Whole lines where there are any: the start's last line and the end's first may be cut. A chunk without a line
		// break is kept, cut between characters: the decoder holds back a character the start cuts, and the end skips
		// continuation bytes (10xxxxxx).
		const start = await read(0), lastBreak = start.lastIndexOf(10);
		const head = new StringDecoder("utf8").write(lastBreak > 0 ? start.subarray(0, lastBreak) : start);
		if (from === "head") return excerpt(head, path, from, size, "");
		const finish = await read(size - 64 * 1024), firstBreak = finish.indexOf(10);
		let at = firstBreak >= 0 && firstBreak < finish.length - 1 ? firstBreak + 1 : 0;
		while (at < finish.length && (finish[at]! & 0xc0) === 0x80) at++;
		return excerpt(head, path, from, size, finish.subarray(at).toString("utf8"));
	} finally { await handle.close(); }
}

/** A text result over Pi's limits (2000 lines or 50 KB), saved whole and returned as an excerpt. Undefined when it fits. */
export async function cutLikePi(text: string, store: ArtifactStore, from: "head" | "ends" = "head"): Promise<{ text: string; artifact: string } | undefined> {
	if (!truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES }).truncated) return;
	const artifact = await store.put(text);
	return { artifact, text: excerpt(text, store.path(artifact), from) };
}

/** Commands and programs end with their result and may start with the first error; other tools put what matters first. */
const bothEnds = (tool: string) => ["bash", "powershell", "codemode"].includes(tool);

/** Safe to install explicitly in SDK children; does not discover unrelated extensions. */
export default function outputBudget(pi: ExtensionAPI): void {
  pi.on("session_start", async () => { await acquireArtifactAccess(outputArtifactStore().directory); });
  // Folders the conversation works in, from files it read or changed: where a mistyped relative path is likely to be.
  const roots: string[] = [];
  pi.on("tool_result", async (event, ctx) => {
    const input = event.input as Record<string, unknown>;
    if (!event.isError) {
      if (["read", "edit", "write"].includes(event.toolName) && typeof input.path === "string") {
        const folder = dirname(resolve(ctx.cwd, input.path)), root = gitRoot(folder) ?? folder;
        if (!roots.includes(root)) { roots.unshift(root); roots.length = Math.min(roots.length, 12); }
      }
      return;
    }
    const error = event.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    let hint: string | undefined;
    try {
      const path = ["read", "grep", "ls", "find", "edit", "write"].includes(event.toolName) ? missingPath(error, input) : undefined;
      hint = path ? await missingPathHint(path, ctx.cwd, roots) : undefined;
      if (!hint && event.toolName === "edit") hint = editHint(error, input, ctx.cwd);
      if (!hint && event.toolName === "bash") hint = selfKillHint(error, input);
    } catch { hint = undefined; }
    if (hint) return { content: [...event.content, { type: "text" as const, text: `\n${hint}` }] };
  });
  pi.registerTool(readTool());

  pi.on("tool_result", async (event, ctx) => {
    const details = event.details as { fullOutputPath?: unknown; outputBudgeted?: boolean } | undefined;
    if (details?.outputBudgeted) return;
    const store = outputArtifactStore();
    // A call made from a codemode program returns to the program, not the model: it gets the whole result to select
    // from, and the program's own result is the one cut down.
    const nested = !!event.parentToolCallId;
    if (piTool(event.toolName)) {
      // Pi's own spill file is kept, so Desk can show the complete output after Pi deletes it; the result is Pi's.
      // Only that path is followed, never a path a tool or server put in its payload.
      if (typeof details?.fullOutputPath !== "string" || !details || Object.getPrototypeOf(details) !== Object.prototype) return;
      let artifact: string;
      try { artifact = await store.putFile(details.fullOutputPath); } catch { return; }
      if (nested) return { details: { ...details, full_output_artifact: artifact } };
      // Pi kept 50 KB of the output; the model gets an excerpt of the saved whole instead. Images stay as they are.
      let text: string | undefined;
      try { text = await excerptFile(store.path(artifact), bothEnds(event.toolName) ? "ends" : "head"); } catch { text = undefined; }
      // A program's output is its first text block; the notes pi-tools adds after it (failed operations, search checks)
      // aren't in the spill file, so they stay.
      const first = event.content.findIndex(block => block.type === "text");
      const kept = event.content.filter((block, index) => event.toolName === "codemode" ? index !== first : block.type !== "text");
      // Codemode joins the label of the first image it shows to the end of that text ("[Image …]"), which isn't in the spill file.
      const output = event.content[first], label = event.toolName === "codemode" && output?.type === "text" && event.content[first + 1]?.type === "image"
        ? /\[Image [^\n]*\]$/.exec(output.text)?.[0] : undefined;
      const content = text === undefined ? undefined : [{ type: "text" as const, text: label ? `${text}\n${label}` : text }, ...kept];
      return { ...(content ? { content } : {}), details: { ...details, full_output_artifact: artifact } };
    }
    if (nested || !event.content.every(block => block.type === "text")) return;
    ctx.signal?.throwIfAborted();
    const cut = await cutLikePi(event.content.map(block => block.type === "text" ? block.text : "").join("\n"), store);
    if (!cut) return;
    const content = [{ type: "text" as const, text: cut.text }];
    // Preserve native details, errors and nested usage.
    const plain = details == null || (typeof details === "object" && !Array.isArray(details) && [Object.prototype, null].includes(Object.getPrototypeOf(details)));
    return plain ? { content, details: { ...details, outputBudgeted: true, outputArtifact: cut.artifact } } : { content };
  });

  // context_with_system: only message content changes, so prompt and tool changes stay where they are.
  pi.on("context_with_system", (event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    let messages = withoutSuperseded(event.messages, branch, ctx.model, ctx.cwd, stubs => pi.appendEntry(SUPERSEDED, { stubs })) ?? event.messages;
    messages = sendable(messages, branch, ctx.model);
    if (messages !== event.messages) return { messages };
  });
  // Budgets apply only when a result is created. Earlier results are never rewritten later: replacing them
  // mid-conversation changed the prompt prefix and broke warm caches (first-turn misses rose from ~2% to 6–10%).
  capAnthropicImages(pi);
}
