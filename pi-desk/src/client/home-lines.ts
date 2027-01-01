/**
 * Jordan's own changes to list items and headings on his Home page, made on the tasks file's lines (numbered from 1, as
 * Markdown positions are). An item is one line: its indent, its marker, a checkbox when it is a task, and its text. The
 * lines indented further beneath it are its subtree: subtasks and notes, which are items without a checkbox.
 */
const ITEM = /^(\s*)([-*+]|\d+[.)])[ \t]+(?:\[([ xX])\][ \t]+)?(.*)$/;
/** A heading: ## titles a column and ### a category in it. */
const HEADING = /^(#{1,6})[ \t]+(.*)$/;
interface Item { indent: number; marker: string; task?: string; text: string }

/** A line's indentation in columns, a tab reaching the next multiple of 4 as Markdown counts it. Lines are rewritten with spaces. */
function indentOf(line: string): number {
	let column = 0;
	for (const char of line) { if (char === " ") column++; else if (char === "\t") column += 4 - column % 4; else break; }
	return column;
}
const reindent = (line: string, indent: number) => " ".repeat(Math.max(0, indent)) + line.trimStart();

function parseItem(line: string | undefined): Item | undefined {
	const found = line === undefined ? null : ITEM.exec(line);
	return found ? { indent: indentOf(found[1]!), marker: found[2]!, ...(found[3] === undefined ? {} : { task: found[3] }), text: found[4]! } : undefined;
}
const itemLine = (indent: number, marker: string, task: string | undefined, text: string) =>
	" ".repeat(indent) + marker + " " + (task === undefined ? "" : `[${task}] `) + text;
/** Where an item's subtasks and notes start: past its marker. */
const childIndent = (item: Item) => item.indent + item.marker.length + 1;

/** Home labels a job's watch with the job and the path of its instructions (home-extension.ts); people see the job. */
export const watchTitle = (title: string) => title.replace(/\s*[—:-]\s*~?\/\S+$/, "") || title;

/** How deep the heading on a line is (2 for ##), or 0 when the line isn't a heading. */
export const headingLevel = (line: string | undefined): number => HEADING.exec(line ?? "")?.[1]!.length ?? 0;

/** The page without the notes Home keeps in HTML comments, which it doesn't show; every line keeps its number. */
const withoutNotes = (page: string): string => page.replace(/<!--[\s\S]*?-->/g, comment => "\n".repeat(comment.split("\n").length - 1));

/** The last line of the item on line `first` and of everything indented beneath it. */
export function subtreeEnd(lines: readonly string[], first: number): number {
	const own = indentOf(lines[first - 1] ?? "");
	let end = first;
	for (let index = first; index < lines.length; index++) {
		const text = lines[index]!;
		if (!text.trim()) continue;
		if (indentOf(text) <= own) break;
		end = index + 1;
	}
	return end;
}

/** The last line with text in the column whose ## heading is on line `heading`, or the heading when it has none. */
function columnEnd(lines: readonly string[], heading: number): number {
	let last = heading, fence = false;
	for (let index = heading; index < lines.length; index++) {
		const text = lines[index]!;
		if (/^\s*(```|~~~)/.test(text)) fence = !fence;
		if (!fence && /^##\s/.test(text)) break;
		if (text.trim()) last = index + 1;
	}
	return last;
}

/**
 * The line that still reads `original`: line `hint` when it does, else the only other line that does. Undefined when
 * the line was changed or removed meanwhile (Home keeps the same file), so a change never lands on another item.
 */
export function locate(lines: readonly string[], original: string, hint: number): number | undefined {
	if (lines[hint - 1] === original) return hint;
	const found = lines.flatMap((text, index) => text === original ? [index + 1] : []);
	return found.length === 1 ? found[0] : undefined;
}

/**
 * An item's text as the page shows it, apart from the notes Home keeps in HTML comments on its line, which a change to
 * the text keeps. Undefined when a comment runs on past the line.
 */
export function shownText(text: string): { shown: string; notes: string } | undefined {
	if (/<!--(?![\s\S]*?-->)/.test(text)) return undefined;
	return { shown: text.replace(/\s*<!--[\s\S]*?-->\s*/g, " ").trim(), notes: (text.match(/<!--[\s\S]*?-->/g) ?? []).join(" ") };
}

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, " ").trim();

/** The item or heading on line `at` with new text; "[ ] " typed at the start of a note's text makes it a task. */
export function withText(lines: readonly string[], at: number, text: string): string[] {
	const heading = HEADING.exec(lines[at - 1] ?? ""), item = heading ? undefined : parseItem(lines[at - 1]), notes = shownText(heading?.[2] ?? item?.text ?? "");
	const clean = oneLine(text);
	if (!(heading || item) || !notes || !clean) return [...lines];
	const kept = notes.notes ? " " + notes.notes : "";
	const next = [...lines];
	if (!item) { next[at - 1] = heading![1] + " " + clean + kept; return next; }
	const typed = item.task === undefined ? /^\[([ xX])\][ \t]+(.*)$/.exec(clean) : null;
	next[at - 1] = typed ? itemLine(item.indent, item.marker, typed[1], typed[2]! + kept) : itemLine(item.indent, item.marker, item.task, clean + kept);
	return next;
}

/**
 * A new item after the subtree of the item on line `anchor`, beneath it when `child`, else beside it; or right under the
 * heading there.
 */
function withAdded(lines: readonly string[], anchor: number, child: boolean, task: boolean, text: string): { lines: string[]; at: number } | undefined {
	const heading = headingLevel(lines[anchor - 1]) > 0, item = heading ? { indent: 0, marker: "-", text: "" } : parseItem(lines[anchor - 1]), clean = oneLine(text);
	if (!item || !clean) return undefined;
	const at = (heading ? anchor : subtreeEnd(lines, anchor)) + 1, beneath = child && !heading;
	const added = itemLine(beneath ? childIndent(item) : item.indent, /^\d/.test(item.marker) && beneath ? "-" : item.marker, task ? " " : undefined, clean);
	return { lines: [...lines.slice(0, at - 1), added, ...lines.slice(at - 1)], at };
}

/** A new category at the end of the column whose heading is on line `column`, or without one a new column at the end of the page. */
function withHeading(lines: readonly string[], text: string, column?: number): { lines: string[]; at: number } | undefined {
	const clean = oneLine(text);
	if (!clean) return undefined;
	let after = column === undefined ? lines.length : columnEnd(lines, column);
	while (after && !lines[after - 1]!.trim()) after--;
	const before = [...lines.slice(0, after), ...after ? [""] : []], rest = lines.slice(after);
	return { lines: [...before, (column === undefined ? "## " : "### ") + clean, ...rest[0]?.trim() ? [""] : [], ...rest], at: before.length + 1 };
}

/**
 * The item on line `at` and its subtree moved one level in, beneath the item before it at its level, or out, after the
 * rest of its parent's subtree so that the items after it stay where they were; unchanged when there is no such item.
 * at is where the item is then.
 */
function withShift(lines: readonly string[], at: number, inward: boolean): { lines: string[]; at: number } {
	const item = parseItem(lines[at - 1]), same = { lines: [...lines], at };
	if (!item) return same;
	let target: number | undefined, parent = 0;
	for (let index = at - 2; index >= 0; index--) {
		const text = lines[index]!, other = parseItem(text);
		if (!text.trim()) continue;
		// A heading, or a paragraph, rule or comment no deeper than the item, ends its list.
		if (!other) { if (/^#{1,6}\s/.test(text) || indentOf(text) <= item.indent) break; continue; }
		if (other.indent < item.indent) { if (!inward) { target = other.indent; parent = index + 1; } break; }
		if (inward && other.indent === item.indent) { target = childIndent(other); break; }
	}
	const end = subtreeEnd(lines, at);
	if (target === undefined || (!inward && subtreeEnd(lines, parent) < end)) return same;
	const by = target - item.indent;
	const block = lines.slice(at - 1, end).map(text => text.trim() ? reindent(text, indentOf(text) + by) : text);
	if (inward) return { lines: [...lines.slice(0, at - 1), ...block, ...lines.slice(end)], at };
	const rest = [...lines.slice(0, at - 1), ...lines.slice(end)], after = subtreeEnd(lines, parent) - block.length;
	return { lines: [...rest.slice(0, after), ...block, ...rest.slice(after)], at: after + 1 };
}

/**
 * The page's lines without the category or column whose heading is on file line `first`: the heading and the lines under
 * it, up to the next heading of its level or above, apart from the notes Home keeps in HTML comments. Also how many list
 * items went with it.
 */
function withoutCategory(lines: readonly string[], first: number): { lines: string[]; items: number } {
	const level = headingLevel(lines[first - 1]);
	let end = first, fence = false;
	for (; end < lines.length; end++) {
		if (/^\s*(```|~~~)/.test(lines[end]!)) fence = !fence;
		const next = fence ? 0 : headingLevel(lines[end]);
		if (next && next <= level) break;
	}
	const kept: string[] = [];
	let items = 0, comment = false;
	lines.forEach((text, index) => {
		const note = comment || text.includes("<!--");
		if (text.includes("<!--")) comment = !text.slice(text.lastIndexOf("<!--")).includes("-->");
		else if (comment && text.includes("-->")) comment = false;
		if (index < first - 1 || index >= end || note) { kept.push(text); return; }
		if (/^\s*(?:[-*+]|\d+[.)])\s/.test(text)) items++;
	});
	return { lines: kept, items };
}

/** An item, note or paragraph as the dashboard gets it. A paragraph, and an item whose comment runs on, can't be changed there. */
export interface PageItem { line: number; original: string; text: string; task?: boolean; done?: boolean; fixed?: boolean; items: PageItem[] }
/** What stands under a ### heading, or before the first one, which has no name. */
export interface PageGroup { name: string; line?: number; original?: string; items: PageItem[] }
export interface PageSection { name: string; line: number; original: string; groups: PageGroup[] }
export interface PageOutline { lead: string; sections: PageSection[] }

/** The tasks file as the dashboard gets it: its ## sections, their ### groups and the items in them, without Home's own comments. */
export function outline(lines: readonly string[]): PageOutline {
	const shown = withoutNotes(lines.join("\n")).split("\n"), sections: PageSection[] = [], lead: string[] = [];
	let group: PageGroup | undefined, parents: { indent: number; item: PageItem }[] = [], fence = false;
	shown.forEach((text, index) => {
		const line = index + 1, original = lines[index]!, level = fence ? 0 : headingLevel(text);
		if (/^\s*(```|~~~)/.test(text)) fence = !fence;
		if (!text.trim()) return;
		const title = text.replace(/^#+\s*/, "").trim();
		if (level === 2) { group = { name: "", items: [] }; parents = []; sections.push({ name: title, line, original, groups: [group] }); return; }
		if (!sections.length) { if (level !== 1) lead.push(text); return; }
		if (level) { group = { name: title, line, original, items: [] }; parents = []; sections.at(-1)!.groups.push(group); return; }
		const item = fence ? undefined : parseItem(text), own = item && shownText(parseItem(original)?.text ?? original);
		const next: PageItem = item ? { line, original, text: own?.shown ?? item.text.trim(), ...(item.task === undefined ? {} : { task: true, done: item.task !== " " }), ...(own ? {} : { fixed: true }), items: [] }
			: { line, original, text: text.trim(), fixed: true, items: [] };
		const indent = indentOf(text);
		while (parents.length && parents.at(-1)!.indent >= indent) parents.pop();
		(parents.at(-1)?.item.items ?? group!.items).push(next);
		if (item) parents.push({ indent, item: next });
	});
	return { lead: lead.join("\n"), sections: sections.map(section => ({ ...section, groups: section.groups.filter(each => each.name || each.items.length) })) };
}

/**
 * A change the dashboard asks for. line and original name the line it was made on, as the page showed it: original finds
 * the line again when others moved it. add puts a line beside or beneath an item, or right under a heading; heading adds a
 * category to the column on that line, or without one a column.
 */
export type PageChange = { line: number; original: string } & ({ kind: "tick"; done: boolean } | { kind: "text"; text: string } | { kind: "shift"; inward: boolean }
	| { kind: "add"; text: string; task: boolean; beneath: boolean } | { kind: "delete" }) | { kind: "heading"; text: string; line?: number; original?: string };

/** The lines after a change and the line it is on then; undefined when the line it was made on was changed or removed meanwhile. */
export function applyChange(lines: readonly string[], change: PageChange): { lines: string[]; at?: number; items?: number } | undefined {
	const at = change.original === undefined ? undefined : locate(lines, change.original, change.line ?? 0);
	if (change.kind === "heading") return change.original !== undefined && at === undefined ? undefined : withHeading(lines, change.text, at);
	if (at === undefined) return undefined;
	if (change.kind === "add") return withAdded(lines, at, change.beneath, change.task, change.text);
	if (change.kind === "shift") return withShift(lines, at, change.inward);
	if (change.kind === "text") return { lines: withText(lines, at, change.text), at };
	if (change.kind === "delete") {
		if (headingLevel(lines[at - 1])) return withoutCategory(lines, at);
		const last = subtreeEnd(lines, at);
		return { lines: lines.filter((_, index) => index < at - 1 || index >= last) };
	}
	const item = parseItem(lines[at - 1]);
	if (item?.task === undefined) return undefined;
	return { lines: lines.map((text, index) => index === at - 1 ? itemLine(item.indent, item.marker, change.done ? "x" : " ", item.text) : text), at };
}
