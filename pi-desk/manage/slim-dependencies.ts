import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, sep } from "node:path";

/** Libraries of many small modules that every conversation loads as it starts. */
const PACKED = ["typebox"];

/**
 * Packs those libraries in place, each into a few files. The files a package exports keep their paths and share their
 * modules, so whatever imports it still gets one copy. A conversation's start loaded 1,648 files, 668 of them
 * typebox's (Desk 0.5.519); on Windows, Defender checks each one.
 */
export async function packLibraries(app: string, build: typeof import("esbuild").build): Promise<void> {
	for (const name of PACKED) {
		const root = join(app, "node_modules", name), { exports } = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { exports: Record<string, string | { import: string }> };
		const entries = [...new Set(Object.values(exports).map(target => typeof target === "string" ? target : target.import).filter(file => file !== "./package.json"))];
		if (!entries.length || entries.some(file => typeof file !== "string" || file.includes("*") || extname(file) !== extname(entries[0]!)))
			throw new Error(`${name}'s exports changed: packLibraries can't tell which files it is imported by.`);
		const files = entries.map(file => join(root, file));
		let folder = dirname(files[0]!);
		while (!files.every(file => file.startsWith(folder + sep))) folder = dirname(folder);
		if (folder === root) throw new Error(`${name}'s code isn't in a folder of its own, so its files can't be replaced.`);
		const { outputFiles } = await build({ entryPoints: files, bundle: true, splitting: true, format: "esm", platform: "node", target: "node22", packages: "external",
			outdir: folder, outbase: folder, outExtension: { ".js": extname(entries[0]!) }, chunkNames: "packed-[hash]", legalComments: "inline", write: false });
		await rm(folder, { recursive: true });
		for (const file of outputFiles) { await mkdir(dirname(file.path), { recursive: true }); await writeFile(file.path, file.contents); }
	}
}

/**
 * Removes what Desk never reads from a runtime's packages: type declarations and source maps, half of a release's
 * 26,793 files, which every update writes. Pi's own declarations stay: agents read them along with Pi's documentation.
 */
export async function slimDependencies(folder: string, dependency = false, pi = false): Promise<void> {
	await Promise.all((await readdir(folder, { withFileTypes: true })).map(async item => {
		const path = join(folder, item.name);
		if (item.isDirectory()) await slimDependencies(path, dependency || item.name === "node_modules", item.name === "@earendil-works" || pi && item.name !== "node_modules");
		else if (dependency && item.isFile() && (item.name.endsWith(".map") || !pi && /\.d\.[cm]?ts$/.test(item.name))) await rm(path);
	}));
}
