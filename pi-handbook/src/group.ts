import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { groupKey } from "../../pi-agents/groups.ts";

/** The most of a group's handbook the prompt carries, in characters (about 1,500 tokens). */
export const GROUP_LIMIT = 6_000;

/**
 * A group is a text file: its name as a heading, then the handbook its agents share. The user makes groups in Desk, which
 * mirrors the files between the user's computers with AGENTS.md (pi-desk settings-sync.ts).
 */
export const groupHandbookFile = (agentDir: string, group: string) => join(agentDir, "groups", groupKey(group) + ".md");

/** The icon Desk drew for a group (pi-desk pictures.ts), beside its handbook. */
export const groupIconFile = (agentDir: string, group: string) => join(agentDir, "groups", groupKey(group) + ".jpg");

/** Replaces one of a group's files. The mirror skips names that start with a dot, so it never sees half of one. */
export function replaceGroupFile(file: string, data: string | Buffer): void {
	const temporary = join(dirname(file), "." + basename(file) + ".new");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(temporary, data); renameSync(temporary, file);
}

/** A group's file: its name, undefined when the heading isn't the group's, and the handbook without the heading. */
function readGroup(agentDir: string, group: string): { name?: string; text: string } | undefined {
	let text: string;
	try { text = readFileSync(groupHandbookFile(agentDir, group), "utf8").trim(); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
	const heading = /^# *(\S.*)(?:\n|$)/.exec(text);
	return heading && groupKey(heading[1]!) === groupKey(group) ? { name: heading[1]!.trim(), text: text.slice(heading[0].length).trim() } : { text };
}

/** A group's handbook, or "" while nobody has written one. */
export const readGroupHandbook = (agentDir: string, group: string): string => readGroup(agentDir, group)?.text ?? "";

/** The user's groups, by name. */
export function groupNames(agentDir: string): string[] {
	let files: string[];
	try { files = readdirSync(join(agentDir, "groups")); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
	return files.filter(file => file.endsWith(".md") && !file.startsWith(".")).map(file => file.slice(0, -3))
		.map(key => readGroup(agentDir, key)?.name ?? key).sort((a, b) => a.localeCompare(b));
}
/** The group of this name as the user spelled it, or undefined when there is none. */
export const findGroup = (agentDir: string, group: string): string | undefined => groupNames(agentDir).find(name => groupKey(name) === groupKey(group));

/** Makes a group, or finds the one there is; returns its name. */
export function createGroup(agentDir: string, group: string): string {
	const known = findGroup(agentDir, group);
	if (!known) replaceGroupFile(groupHandbookFile(agentDir, group), `# ${group}\n`);
	return known ?? group;
}
/** Removes a group with its handbook and icon; its conversations stay, in no group. */
export function deleteGroup(agentDir: string, group: string): void {
	for (const file of [groupHandbookFile(agentDir, group), groupIconFile(agentDir, group)]) rmSync(file, { force: true });
}

/**
 * Replaces a group's handbook. `was` is the text the editor started from: an agent may have
 * added to the file since, and its line must not be lost.
 */
export function writeGroupHandbook(agentDir: string, group: string, text: string, was: string): void {
	const file = groupHandbookFile(agentDir, group);
	if (readGroupHandbook(agentDir, group) !== was.trim()) throw Error("The group's handbook changed while you were editing it. Copy your text, then open it again.");
	replaceGroupFile(file, [`# ${findGroup(agentDir, group) ?? group}`, text.trim()].filter(Boolean).join("\n\n") + "\n");
}

/** What an agent reads about groups after its own handbook: its group's handbook, or which groups it could join. */
export function groupSection(agentDir: string, group: string): string {
	const names = groupNames(agentDir), text = readGroupHandbook(agentDir, group), file = groupHandbookFile(agentDir, group);
	if (!group || !names.some(name => groupKey(name) === groupKey(group))) return !names.length ? "" : "Groups: " + names.join(", ") + ". The user made these to keep "
		+ "conversations about the same work together. If this conversation's continuing work belongs in one, join it with agent_group, without asking; "
		+ "leave one-off questions, and work you are unsure about, in none. agent_list with a group's name as query shows its agents and what each does.";
	return "Group: " + group + ". Its agents share the handbook below, kept in " + file + " on each of the user's computers. When the user gives an "
		+ "instruction that all of them should follow, or you learn something all of them need, add it there, one line each. agent_list with the "
		+ "group's name as query shows the others and what each does. If this conversation's work moves away from the group's, leave it with agent_group.\n"
		+ (!text ? "(The group's handbook is empty.)" : text.length > GROUP_LIMIT ? text.slice(0, GROUP_LIMIT) + "\n(Cut here: read the file for the rest.)" : text);
}
