import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ChangeTracker, READ_ONLY, type CallChanges } from "./changes.ts";
import { encodeContent, filtered, readVersion } from "./content.ts";
import { diffOffice, officeKind, readOffice, unlistedCells, type OfficeDocument } from "./documents.ts";
import { lineDiff } from "./sequence-diff.ts";
import { SHOWN_ENTRY, type DocumentChange, type Shown, type ShownItem } from "./types.ts";
import { restoredParts, updatePart, type PartUpdate } from "./parts.ts";
import { callDescription, VISIBLE_OPERATIONS } from "../../pi-ui/tool-descriptions.ts";
import { shownUrl } from "./links.ts";
import { pageStateFile } from "./page-state.ts";

export type { DocumentChange, Shown, ShownItem };


const IMAGE = /\.(png|jpe?g|gif|webp)$/i, HTML = /\.(html?|svg)$/i;
const TEXT_LIMIT = 2 * 1024 * 1024, OFFICE_LIMIT = 64 * 1024 * 1024;
const COMMAND_TOOLS = new Set(["bash", "powershell", "codemode"]);
const EXTENSION = String.raw`\.(?:xlsx|xlsm|docx|docm|pptx|pptm)`;
const DOCUMENT_PATH = new RegExp(String.raw`"([^"\n]+?${EXTENSION})"|'([^'\n]+?${EXTENSION})'|([^\s"'\x60|;&<>(),]+?${EXTENSION})(?![\w.])`, "gi");
const SCRIPT_PATH = /(?:"([^"\n]+?\.(?:py|js|mjs|cjs|ts|ps1|sh|r|jl))"|'([^'\n]+?\.(?:py|js|mjs|cjs|ts|ps1|sh|r|jl))'|([^\s"'`|;&<>()]+?\.(?:py|js|mjs|cjs|ts|ps1|sh|r|jl)))(?![\w.])/gi;

const expand = (path: string) => path === "~" ? homedir() : /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path.replace(/^\$HOME(?=[\\/])/, homedir());
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}…` : text;

/** Office files a command or script names, resolved against the folder it runs in (after any leading cd). */
export function mentionedDocuments(text: string, cwd: string, readScript: (path: string) => string | undefined = path => {
	try { return statSync(path).size <= 256 * 1024 ? readFileSync(path, "utf8") : undefined; } catch { return; }
}): string[] {
	const cd = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*(?:&&|;)/.exec(text)?.[1]?.replace(/^["']|["']$/g, "");
	const base = cd ? resolve(cwd, expand(cd)) : cwd, found = new Set<string>();
	const collect = (source: string, folder: string) => {
		for (const match of source.matchAll(DOCUMENT_PATH)) if (found.size < 24) found.add(resolve(folder, expand(match[1] ?? match[2] ?? match[3]!)));
	};
	collect(text, base);
	for (const match of text.matchAll(SCRIPT_PATH)) {
		const script = resolve(base, expand(match[1] ?? match[2] ?? match[3]!)), source = readScript(script);
		if (source) collect(source, base);
	}
	return [...found];
}

type Version = { exists: boolean; size?: number; mtimeMs?: number; data?: Buffer };
function version(path: string, limit: number): Version {
	try {
		const stat = statSync(path);
		if (!stat.isFile()) return { exists: false };
		return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs, ...(stat.size <= limit ? { data: readFileSync(path) } : {}) };
	} catch { return { exists: false }; }
}
const textual = (data: Buffer) => !data.subarray(0, 8192).includes(0);

/** The first version of each file the agent touched in a conversation, so later changes can be shown against it. */
class Baselines {
	private directory: string;
	private index: Record<string, string | null>;
	constructor(directory: string) {
		this.directory = directory;
		try { this.index = JSON.parse(readFileSync(join(directory, "index.json"), "utf8")); } catch { this.index = {}; }
	}
	remember(path: string, before: Version): void {
		if (path in this.index || before.exists && !before.data) return;
		mkdirSync(this.directory, { recursive: true, mode: 0o700 });
		// Office files are kept as their content and other binary files as a fingerprint, never whole.
		const data = before.data && filtered(path) ? encodeContent(path, before.data) : before.data;
		if (data) { const id = sha(data); writeFileSync(join(this.directory, id), data, { mode: 0o600 }); this.index[path] = id; }
		else this.index[path] = null;
		writeFileSync(join(this.directory, "index.json"), JSON.stringify(this.index), { mode: 0o600 });
	}
	/** Undefined when untracked; null when the file did not exist at first. */
	first(path: string): Buffer | null | undefined {
		const id = this.index[path];
		if (id === undefined) return;
		if (id === null) return null;
		try { return readFileSync(join(this.directory, id)); } catch { return; }
	}
}

/** A remembered or stored version of an Office file, whether kept as content or as the file itself. */
const documentOf = (data: Buffer, path: string): OfficeDocument | undefined => { const version = readVersion(data, path); return version.type === "office" ? version.document : undefined; };

/** Changes between two versions of an Office file, or a summary of a new one. */
export function documentChange(path: string, before: Buffer | null, after: Buffer): DocumentChange | undefined {
	const kind = officeKind(path);
	if (!kind) return;
	return documentDiff(path, before && readOffice(before, kind), readOffice(after, kind));
}
export function documentDiff(path: string, before: OfficeDocument | null, now: OfficeDocument): DocumentChange | undefined {
	const kind = now.kind;
	if (!before) {
		const summary = now.kind === "xlsx" ? `New workbook: ${now.sheets.length} sheet${now.sheets.length === 1 ? "" : "s"}`
			: now.kind === "docx" ? `New document: ${now.paragraphs.filter(text => text.trim()).length} paragraphs` : `New deck: ${now.slides.length} slides`;
		return { path, kind, created: true, summary };
	}
	const changes = diffOffice(before, now);
	return changes && { path, kind, summary: changes.summary, changes };
}

const SHOW_PARAMETERS = Type.Object({
	id: Type.Optional(Type.String({ description: "Keeps the part in place: show this id again to update it." })),
	title: Type.Optional(Type.String()),
	spec: Type.Optional(Type.Unknown({ description: "{root, elements, state?}, as described above." })),
	patch: Type.Optional(Type.Array(Type.Object({ op: Type.Union(["add", "remove", "replace", "move", "copy", "test"].map(value => Type.Literal(value))), path: Type.String(), value: Type.Optional(Type.Unknown()), from: Type.Optional(Type.String()) }))),
	before: Type.Optional(Type.String({ description: "Put this part before the part with this id." })),
	pinned: Type.Optional(Type.Boolean()), collapsed: Type.Optional(Type.Boolean()), remove: Type.Optional(Type.Boolean()),
	source: Type.Optional(Type.Union([Type.Null(), Type.Object({ file: Type.String(), pattern: Type.Optional(Type.String()), format: Type.Optional(Type.Literal("jsonl")), fields: Type.Optional(Type.Object({ done: Type.String(), total: Type.String(), item: Type.Optional(Type.String()), rate: Type.Optional(Type.String()), eta: Type.Optional(Type.String()) })) })])),
	note: Type.Optional(Type.String({ description: "Markdown" })),
	items: Type.Optional(Type.Array(Type.Object({
		file: Type.Optional(Type.String()),
		url: Type.Optional(Type.String({ maxLength: 8000, description: "A web link, instead of file." })),
		label: Type.Optional(Type.String({ description: "The link's text." })),
		focus: Type.Optional(Type.String({ description: "Where to open a text file: text to start at, or lines 40-80." })),
		changes: Type.Optional(Type.Array(Type.Object({ where: Type.String(), before: Type.Optional(Type.String()), after: Type.Optional(Type.String()) }))),
	}))),
});

/** Waits for a promise for at most `ms`; the work carries on after that, the caller does not wait for it. */
const bounded = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
	Promise.race([promise, new Promise<undefined>(done => { (setTimeout(done, ms) as unknown as { unref?: () => void }).unref?.(); })]);

export default function show(pi: ExtensionAPI) {
	const pending = new Map<string, Map<string, Version>>();
	const tracker = new ChangeTracker(join(getAgentDir(), "changes"), getAgentDir()), tracked = new Map<string, Promise<void>>();
	let baselines: Baselines | undefined, session = "";
	const store = (ctx: ExtensionContext) => {
		const id = ctx.sessionManager.getSessionId();
		if (!baselines || id !== session) { session = id; baselines = new Baselines(join(getAgentDir(), "show", id)); }
		return baselines;
	};

	pi.on("session_start", () => {
		// Baselines are kept for a month after a conversation last changed a file.
		const root = join(getAgentDir(), "show");
		try {
			for (const name of readdirSync(root)) {
				const path = join(root, name);
				if (Date.now() - statSync(path).mtimeMs > 30 * 86_400_000) rmSync(path, { recursive: true, force: true });
			}
		} catch { /* Nothing kept yet. */ }
		tracker.prune();
	});
	pi.on("session_shutdown", () => tracker.close());
	// A call blocked before it ran has no tool_result; this event comes for it all the same.
	pi.on("tool_execution_end", event => {
		const started = tracked.get(event.toolCallId);
		if (!started) return;
		tracked.delete(event.toolCallId); pending.delete(event.toolCallId);
		void started.then(() => tracker.abandon(event.toolCallId));
	});

	pi.on("tool_call", async (event, ctx) => {
		const input = event.input as Record<string, unknown>, paths: string[] = [];
		// Root requests retain all changes; selected commands need their own snapshot for attribution.
		// Nested edits and writes already identify the file to compare below.
		if (!READ_ONLY.has(event.toolName) && (!event.parentToolCallId || event.toolName === "bash" && input.show === true)) {
			const text = [input.command, input.code, input.path].filter(value => typeof value === "string").join("\n");
			const workdir = typeof input.cwd === "string" ? input.cwd : undefined;
			const started = tracker.start(event.toolCallId, text, ctx.cwd, ctx.sessionManager.getSessionId(), workdir).catch(() => undefined);
			tracked.set(event.toolCallId, started);
			// A first snapshot of a large folder may take a while; the call does not wait for it.
			await bounded(started, 3000);
		}
		if ((event.toolName === "write" || event.toolName === "edit") && typeof input.path === "string") paths.push(resolve(ctx.cwd, expand(input.path)));
		else if (COMMAND_TOOLS.has(event.toolName)) {
			const text = [input.command, input.code].filter(value => typeof value === "string").join("\n");
			if (/\.(?:xlsx|xlsm|docx|docm|pptx|pptm|py|js|mjs|cjs|ts|ps1|sh|r|jl)\b/i.test(text)) paths.push(...mentionedDocuments(text, ctx.cwd));
		}
		if (!paths.length) return;
		const before = new Map<string, Version>(), base = store(ctx);
		for (const path of paths) {
			const current = version(path, officeKind(path) ? OFFICE_LIMIT : TEXT_LIMIT);
			if (current.data && !officeKind(path) && !textual(current.data)) continue;
			before.set(path, current);
			try { base.remember(path, current); } catch { /* Showing changes later is optional. */ }
		}
		if (before.size) pending.set(event.toolCallId, before);
	});

	pi.on("tool_result", async (event, ctx) => {
		const started = tracked.get(event.toolCallId);
		tracked.delete(event.toolCallId);
		let changes: CallChanges | undefined;
		if (started) {
			const input = event.input ?? {};
			// Edits and writes report their own file; the snapshot reports anything else the call changed.
			const own = ["edit", "write"].includes(event.toolName) && typeof input.path === "string" ? [resolve(ctx.cwd, expand(input.path))]
				: Array.isArray((event.details as { changes?: unknown } | undefined)?.changes) ? ((event.details as { changes: { path?: unknown }[] }).changes)
					.flatMap(change => typeof change.path === "string" ? [resolve(ctx.cwd, change.path)] : []) : [];
			await bounded(started, 3000);
			changes = await bounded(tracker.finish(event.toolCallId, own).catch(() => undefined), 10_000);
		}
		const before = pending.get(event.toolCallId) ?? new Map<string, Version>();
		pending.delete(event.toolCallId);
		const documentChanges: DocumentChange[] = [];
		let written: { path: string; diff: NonNullable<ShownItem["diff"]>; created: boolean } | undefined;
		for (const [path, old] of before) {
			const office = !!officeKind(path), now = version(path, office ? OFFICE_LIMIT : TEXT_LIMIT);
			if (!now.exists || !now.data || old.exists && old.size === now.size && old.mtimeMs === now.mtimeMs && (!old.data || old.data.equals(now.data))) continue;
			if (old.exists && !old.data) continue;
			try {
				if (office) { const change = documentChange(path, old.data ?? null, now.data); if (change) documentChanges.push(change); }
				else if (event.toolName === "write" && textual(now.data)) {
					const diff = lineDiff(old.data?.toString("utf8") ?? "", now.data.toString("utf8"));
					if (diff) written = { path, diff, created: !old.exists };
				}
			} catch { /* A file that cannot be read as its type is left to the agent to describe. */ }
		}
		for (const document of changes?.documents ?? []) {
			if (documentChanges.some(change => change.path === document.path)) continue;
			try { const change = documentDiff(document.path, document.before, document.after); if (change) documentChanges.push(change); } catch { /* Left to the agent to describe. */ }
		}
		const files = changes?.files.filter(file => file.path !== written?.path) ?? [];
		const visible = VISIBLE_OPERATIONS.has(event.toolName) && event.input?.show === true;
		if (!documentChanges.length && !written && !files.length && !changes?.fromGit && !changes?.more && !visible) return;
		const details = event.details && typeof event.details === "object" ? event.details as Record<string, unknown> : {};
		const result = { ...details, ...(event.toolName === "edit" && typeof event.input?.path === "string" ? { path: resolve(ctx.cwd, expand(event.input.path)) } : {}), ...(documentChanges.length ? { documentChanges } : {}),
			...(files.length ? { files } : {}), ...(changes?.fromGit ? { filesFromGit: changes.fromGit } : {}), ...(changes?.more ? { filesMore: changes.more.slice(0, 200) } : {}),
			...(written ? { diff: written.diff.text, path: written.path, added: written.diff.added, removed: written.diff.removed, ...(written.created ? { created: true } : {}) } : {}) };
		if (visible) pi.appendEntry("pi-show:activity", { toolName: event.toolName, description: callDescription(event.input) ?? event.toolName,
			content: event.content.filter(block => block.type === "text").map(block => ({ type: "text", text: (block as { text: string }).text.slice(0, 12_000) })).slice(0, 2),
			details: result, isError: event.isError });
		return { details: result };
	});

	pi.registerTool({
		name: "show",
		label: "Show",
		description: "Show Jordan something in the Work pane beside the conversation: a result, progress, a dashboard, or a file or link. Do it when it matters, not for routine steps.\n"
			+ "A part with an id stays in place. Show the same id again to change it, sending only what changed: a new spec, a patch, or pinned, collapsed, before or remove to arrange it.\n"
			+ "spec is {root, elements, state?}. Each element is {type, props, children?}, and children name other elements: "
			+ "{root:'r',elements:{r:{type:'Column',props:{},children:['m']},m:{type:'Metric',props:{label:'Done',value:12}}}}. Desk draws everything in its own style. Types: "
			+ "Column and Row (children); Part (title, collapsed, children); Text (text); Metric (label, value, detail?); Progress (done, total, label?, item?, rate?, eta?); "
			+ "Table (columns, rows of plain values); List (items); Link (url, label?); Image (item, alt) and File (item), where item is an index into items; Code (text, language?); "
			+ "Diff (before, after); Chart (spec: Vega-Lite with inline data, without URLs, expressions or transforms). "
			+ "A prop can read state: {$state:'/done'}. patch is a list of JSON Patch (RFC 6902) operations on the spec.\n"
			+ "Live progress costs no model calls: give source {file, pattern:'{done}/{total} {item}'} and have the job append lines such as '12/340 a.txt' to that file. "
			+ "For JSON lines, give {file, format:'jsonl', fields:{done:'processed', total:'count'}}, naming the job's own fields (item, rate and eta too if it has them). "
			+ "While the command runs, Desk reads each new line into the spec's state as done, total, item, rate and eta. source:null stops reading.\n"
			+ "To show a file (HTML or SVG, image, spreadsheet, code) or a link, use items.\n"
			+ "An HTML file can be a page Jordan uses, for what ask_user's options can't do: a choice on each row, sliders, sorting. Its script has desk.state (what he did before; {} at first), "
			+ "desk.save({key: value}) to keep it (null removes a key), desk.onstate = state => {} for changes made on another device, and desk.answer(text) to offer his answer: "
			+ "Desk shows that text with a Send button that only he can press, and you get it as his message, so end your turn and wait. Call it again as he changes things, with '' while there is nothing to send. "
			+ "<html class=\"desk\"> gives the page Desk's look and its colours (--bg, --surface, --border, --text, --muted, --accent, --danger). It has no network; https links open in a new tab. Keep it narrow enough for a phone.\n"
			+ "Limits: 64 parts, 256 elements a part, 128 patch operations a call, 16 sources. More examples: pi-show/README.md.",
		promptSnippet: "Show Jordan results and changes",
		parameters: SHOW_PARAMETERS,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const base = store(ctx), notes: string[] = [], kept = new Map<string, string>();
			const parts = restoredParts(ctx.sessionManager.getBranch?.() ?? []);
			const items = (params.items ?? []).slice(0, 12).map((item): ShownItem => {
				const shown: ShownItem = {};
				if (item.url !== undefined) {
					if (item.file || item.focus || item.changes?.length) throw new Error("Use a web link or a file/change item, not both.");
					const url = shownUrl(item.url);
					if (!url) throw new Error("Links must be HTTP or HTTPS URLs without embedded credentials.");
					return { url, ...(item.label?.trim() ? { label: clip(item.label.trim(), 200) } : {}) };
				}
				if (!item.file && !item.changes?.length) throw new Error("Each item needs a file, web link, or described changes.");
				if (item.changes?.length) shown.described = item.changes.slice(0, 100).map(change => ({ where: clip(change.where, 300),
					...(change.before !== undefined ? { before: clip(change.before, 2000) } : {}), ...(change.after !== undefined ? { after: clip(change.after, 2000) } : {}) }));
				if (!item.file) return shown;
				const path = resolve(ctx.cwd, expand(item.file)), kind = officeKind(path);
				shown.path = path;
				const current = version(path, kind ? OFFICE_LIMIT : IMAGE.test(path) ? 0 : TEXT_LIMIT);
				if (!current.exists) { shown.missing = true; notes.push(`${item.file} was not found.`); return shown; }
				try {
					if (IMAGE.test(path)) shown.kind = "image";
					else if (kind && current.data) {
						shown.kind = "office";
						const first = base.first(path);
						const earlier = first ? documentOf(first, path) : undefined;
						if (earlier) shown.changes = diffOffice(earlier, readOffice(current.data, kind));
						if (shown.changes?.kind === "xlsx" && shown.described) {
							const missed = unlistedCells(shown.changes, shown.described.map(change => change.where));
							if (missed.length) {
								shown.unlisted = { count: missed.length, examples: missed.slice(0, 5).map(cell => `${cell.sheet}!${cell.cell}`) };
								notes.push(`${basename(path)}: Desk found ${missed.length} changed cell${missed.length === 1 ? "" : "s"} you did not list (${shown.unlisted.examples.join(", ")}${missed.length > 5 ? ", …" : ""}).`);
							}
						}
					} else if (HTML.test(path) && current.data && textual(current.data)) {
						shown.kind = "html";
						if (/\bdesk\.save\b/.test(current.data.toString("utf8"))) kept.set(path, pageStateFile(getAgentDir(), ctx.sessionManager.getSessionId(), path));
					}
					else if (current.data && textual(current.data)) {
						shown.kind = "text";
						const text = current.data.toString("utf8"), first = base.first(path);
						const diff = first !== undefined ? lineDiff(first?.toString("utf8") ?? "", text) : undefined;
						if (diff && !item.focus) shown.diff = diff;
						else {
							const lines = text.split(/\r?\n/), range = /^(?:L)?(\d+)(?:\s*[-:]\s*L?(\d+))?$/i.exec(item.focus?.trim() ?? "");
							const start = range ? Math.max(1, Number(range[1])) : Math.max(1, lines.findIndex(line => item.focus && line.includes(item.focus)) + 1);
							const end = range?.[2] ? Math.min(Number(range[2]), start + 199) : start + 59;
							shown.excerpt = { firstLine: start, text: lines.slice(start - 1, end).join("\n").slice(0, 16_000), truncated: end < lines.length };
						}
					} else shown.kind = "file";
				} catch (error) {
					shown.kind = "file"; notes.push(`${basename(path)} could not be read as ${extname(path)}: ${error instanceof Error ? error.message : String(error)}`);
				}
				return shown;
			});
			const update = params as PartUpdate;
			if (update.source) update.source = { ...update.source, file: resolve(ctx.cwd, expand(update.source.file)) };
			const result = updatePart(parts, params.id ?? _toolCallId.replace(/[^\w.-]/g, "-").slice(0, 100), update, params.items !== undefined ? items : undefined);
			pi.appendEntry(SHOWN_ENTRY, result);
			return { content: [{ type: "text", text: [`Shown to Jordan in Desk: ${result.title}.`, ...notes, ...[...kept].map(([path, file]) => `What Jordan does on ${basename(path)} is kept in ${file}.`)].join("\n") }], details: { show: result }, structuredContent: { id: result.id!, title: result.title, removed: result.remove === true, items: result.items.map(item => ({ ...(item.path ? { file: item.path } : {}), ...(item.url ? { url: item.url } : {}), ...(item.missing ? { missing: true } : {}), ...(item.path && kept.has(item.path) ? { kept: kept.get(item.path) } : {}) })) } };
		},
	});
}

