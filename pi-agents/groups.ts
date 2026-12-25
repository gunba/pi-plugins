/**
 * Groups of conversations: the user's name for agents that belong together, such as "Tax", whichever computers they run
 * on. A group is nothing but its name, kept with each conversation in it, and a handbook they share
 * (pi-handbook/src/group.ts); one with no conversations left is gone.
 */
export const GROUP_NAME_LIMIT = 40;

/** What two spellings of one group's name have in common; it also names the group's handbook file, so it holds only letters, digits and dashes. */
export const groupKey = (name: string): string => name.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

/** A group's name as it is kept: on one line and without spaces around it. "" is no group. */
export function groupName(value: string): string {
	const name = value.replace(/\s+/g, " ").trim();
	if (!name) return "";
	if (name.length > GROUP_NAME_LIMIT) throw Error(`A group's name is at most ${GROUP_NAME_LIMIT} characters.`);
	if (!groupKey(name)) throw Error("A group's name needs a letter or a number.");
	return name;
}
