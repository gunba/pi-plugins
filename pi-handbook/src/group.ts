import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { groupKey } from "../../pi-agents/groups.ts";

/** The most of a group's handbook the prompt carries, in characters (about 1,500 tokens). */
export const GROUP_LIMIT = 6_000;

/** A group's handbook: a text file that Desk mirrors between the user's computers with AGENTS.md (pi-desk settings-sync.ts). */
export const groupHandbookFile = (agentDir: string, group: string) => join(agentDir, "groups", groupKey(group) + ".md");

/** The icon Desk drew for a group (pi-desk pictures.ts), beside its handbook. */
export const groupIconFile = (agentDir: string, group: string) => join(agentDir, "groups", groupKey(group) + ".jpg");

/** Replaces one of a group's files. The mirror skips names that start with a dot, so it never sees half of one. */
export function replaceGroupFile(file: string, data: string | Buffer): void {
	const temporary = join(dirname(file), "." + basename(file) + ".new");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(temporary, data); renameSync(temporary, file);
}

/** A group's handbook, or "" while nobody has written one. */
export function readGroupHandbook(agentDir: string, group: string): string {
	try { return readFileSync(groupHandbookFile(agentDir, group), "utf8").trim(); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

/**
 * Replaces a group's handbook; with no text, removes it. `was` is the text the editor started from: an agent may have
 * added to the file since, and its line must not be lost.
 */
export function writeGroupHandbook(agentDir: string, group: string, text: string, was: string): void {
	const file = groupHandbookFile(agentDir, group);
	if (readGroupHandbook(agentDir, group) !== was.trim()) throw Error("The group's handbook changed while you were editing it. Copy your text, then open it again.");
	if (!text.trim()) { rmSync(file, { force: true }); return; }
	replaceGroupFile(file, text.trim() + "\n");
}

/** What an agent in a group reads after its own handbook. */
export function groupSection(agentDir: string, group: string): string {
	const text = readGroupHandbook(agentDir, group), file = groupHandbookFile(agentDir, group);
	return "Group: " + group + ". Its agents share the handbook below, kept in " + file + " on each of the user's computers. When the user gives an "
		+ "instruction that all of them should follow, or you learn something all of them need, add it there, one line each. agent_list with the "
		+ "group's name as query shows the others and what each does.\n"
		+ (!text ? "(The group's handbook is empty.)" : text.length > GROUP_LIMIT ? text.slice(0, GROUP_LIMIT) + "\n(Cut here: read the file for the rest.)" : text);
}
