import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HomeApp } from "../shared/home.ts";
import { clientDirectory } from "./app-assets.ts";
import { readPageState, savePageState } from "./pages.ts";

/** The longest page, and the most its pictures may take together. */
const PAGE_LIMIT = 2_000_000, PICTURES_LIMIT = 6_000_000;
/** Versions that worked, kept for going back to. */
const KEPT = 20;
const TYPES: Record<string, string> = { ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2" };
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };
/** Written whole or not at all, as a browser may read it at any moment. */
function replace(file: string, text: string): void {
	const temp = `${file}.${randomUUID()}.tmp`;
	mkdirSync(dirname(file), { recursive: true });
	try { writeFileSync(temp, text); renameSync(temp, file); } finally { rmSync(temp, { force: true }); }
}

/**
 * The dashboard Home shows, a folder that the Home conversation edits: index.html is the page, data/<name>.json what
 * its jobs found, and pictures/ the images they name. Desk puts its own page there, and a newer one while Home hasn't
 * changed it; afterwards Desk's goes to desk.html beside it. A version that a browser has shown without an error is kept
 * in versions/, and the last such one is shown while the page Home wrote fails.
 */
export class HomeAppFiles {
	readonly directory: string;
	private signature = "";
	private latest?: HomeApp;
	constructor(directory: string) { this.directory = directory; }
	private get file(): string { return join(this.directory, "index.html"); }
	private get good(): string { return join(this.directory, "versions"); }
	private get failure(): string { return join(this.directory, "problem.json"); }
	private own(): string {
		const built = join(clientDirectory(), "home");
		return existsSync(join(built, "index.html")) ? built : join(dirname(fileURLToPath(import.meta.url)), "../../public/home");
	}
	/** Puts Desk's page in the folder, leaving one that Home changed alone. */
	prepare(): void {
		const shipped = read(join(this.own(), "index.html"));
		if (!shipped) return;
		const mark = join(this.directory, ".desk-version"), now = read(this.file);
		if (now === undefined || hash(now) === read(mark)) { if (now !== shipped) replace(this.file, shipped); }
		else if (now !== shipped && read(join(this.directory, "desk.html")) !== shipped) replace(join(this.directory, "desk.html"), shipped);
		if (read(mark) !== hash(shipped) && (now === undefined || read(this.file) === shipped)) replace(mark, hash(shipped));
		for (const folder of ["data", "pictures"]) mkdirSync(join(this.directory, folder), { recursive: true });
	}
	/** Changes with any file the page is made of. */
	private sign(): string {
		const parts: string[] = [];
		for (const folder of ["", "data", "pictures"]) {
			let names: string[] = [];
			try { names = readdirSync(join(this.directory, folder)); } catch { /* Not there yet. */ }
			for (const name of names) {
				if (name.endsWith(".tmp") || (!folder && !["index.html", "state.json", "problem.json"].includes(name))) continue;
				try { const info = statSync(join(this.directory, folder, name)); if (info.isFile()) parts.push(`${folder}/${name}:${info.mtimeMs}:${info.size}`); } catch { /* Just removed. */ }
			}
		}
		return parts.join("|");
	}
	private versions(): string[] { try { return readdirSync(this.good).filter(name => name.endsWith(".html")).sort(); } catch { return []; } }
	private worked(version: string): boolean { return this.versions().some(name => name.endsWith(`-${version}.html`)); }
	private problem(): { version: string; error: string } | undefined { try { return JSON.parse(read(this.failure) ?? ""); } catch { return undefined; } }

	/** The page as a browser shows it, with every file it names inside it: the frame it runs in loads nothing. */
	read(): HomeApp {
		const signature = this.sign();
		if (this.latest && signature === this.signature) return this.latest;
		const written = read(this.file) ?? "", problem = this.problem(), failed = problem && problem.version === hash(written) ? problem.error : undefined;
		const last = failed === undefined ? undefined : this.versions().at(-1);
		const shown = failed === undefined ? written : read(last ? join(this.good, last) : join(this.own(), "index.html")) ?? written;
		const data: Record<string, unknown> = {}, broken: string[] = [];
		let names: string[] = [];
		try { names = readdirSync(join(this.directory, "data")).filter(name => name.endsWith(".json")).sort(); } catch { /* No data yet. */ }
		for (const name of names) { try { data[name.slice(0, -5)] = JSON.parse(readFileSync(join(this.directory, "data", name), "utf8")); } catch { broken.push(name); } }
		// Only what the data names is sent, so pictures of stories that have gone cost nothing.
		const text = JSON.stringify(data), pictures: Record<string, string> = {};
		let left = PICTURES_LIMIT;
		for (const name of new Set(text.match(/pictures\/[\w.-]+/g) ?? [])) {
			const type = TYPES[extname(name).toLowerCase()];
			if (!type) continue;
			try { const image = readFileSync(join(this.directory, name)); if ((left -= image.length) < 0) break; pictures[name] = `data:${type};base64,${image.toString("base64")}`; } catch { /* Named but not there. */ }
		}
		const html = shown.slice(0, PAGE_LIMIT).replace(/\bassets\/([\w-]+\.\w+)/g, (whole, name: string) => {
			const type = TYPES[extname(name).toLowerCase()];
			for (const folder of [join(this.directory, "assets"), this.own()]) { try { if (type) return `data:${type};base64,${readFileSync(join(folder, name)).toString("base64")}`; } catch { /* Try Desk's own. */ } }
			return whole;
		});
		let state = {};
		try { state = readPageState(join(this.directory, "state.json")).state; } catch { broken.push("state.json"); }
		const app: Omit<HomeApp, "revision"> = { version: hash(written), html, data, pictures, state, ...(failed === undefined ? {} : { problem: failed }), ...(broken.length ? { broken } : {}) };
		this.signature = signature;
		return this.latest = { ...app, revision: hash(JSON.stringify(app)) };
	}
	/** What a browser found when it showed a version: it worked, or the error. One that has worked elsewhere stays. */
	result(version: string, error?: string): void {
		const written = read(this.file) ?? "";
		if (hash(written) !== version) return;
		if (error !== undefined) { if (!this.worked(version)) replace(this.failure, JSON.stringify({ version, error: error.slice(0, 2000), at: new Date().toISOString() }, null, "\t")); return; }
		if (this.problem()) rmSync(this.failure, { force: true });
		const before = this.versions(), latest = before.at(-1);
		if (latest?.endsWith(`-${version}.html`)) return;
		replace(join(this.good, `${new Date().toISOString().replace(/[:.]/g, "-")}-${version}.html`), written);
		for (const name of before.slice(0, Math.max(0, before.length + 1 - KEPT))) rmSync(join(this.good, name), { force: true });
	}
	/** What Jordan did on the page that isn't a task, such as the stories he sent on; null removes a key. */
	save(changes: Record<string, unknown>): void { savePageState(join(this.directory, "state.json"), this.file, changes); }
}
