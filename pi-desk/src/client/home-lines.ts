/**
 * Jordan's own changes to list items on his Home page, made on the tasks file's lines (numbered from 1, as Markdown
 * positions are). An item is one line: its indent, its marker, a checkbox when it is a task, and its text. The lines
 * indented further beneath it are its subtree: subtasks and notes, which are items without a checkbox.
 */
const ITEM = /^(\s*)([-*+]|\d+[.)])[ \t]+(?:\[([ xX])\][ \t]+)?(.*)$/;
export interface Item { indent: number; marker: string; task?: string; text: string }

/** A line's indentation in columns, a tab reaching the next multiple of 4 as Markdown counts it. Lines are rewritten with spaces. */
export function indentOf(line: string): number {
	let column = 0;
	for (const char of line) { if (char === " ") column++; else if (char === "\t") column += 4 - column % 4; else break; }
	return column;
}
const reindent = (line: string, indent: number) => " ".repeat(Math.max(0, indent)) + line.trimStart();

export function parseItem(line: string | undefined): Item | undefined {
	const found = line === undefined ? null : ITEM.exec(line);
	return found ? { indent: indentOf(found[1]!), marker: found[2]!, ...(found[3] === undefined ? {} : { task: found[3] }), text: found[4]! } : undefined;
}
const itemLine = (indent: number, marker: string, task: string | undefined, text: string) =>
	" ".repeat(indent) + marker + " " + (task === undefined ? "" : `[${task}] `) + text;
/** Where an item's subtasks and notes start: past its marker. */
export const childIndent = (item: Item) => item.indent + item.marker.length + 1;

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
export function columnEnd(lines: readonly string[], heading: number): number {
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

/** The item on line `at` with new text; "[ ] " typed at the start of a note's text makes it a task. */
export function withText(lines: readonly string[], at: number, text: string): string[] {
	const item = parseItem(lines[at - 1]), notes = item && shownText(item.text);
	const clean = text.replace(/\s*\n\s*/g, " ").trim();
	if (!item || !notes || !clean) return [...lines];
	const typed = item.task === undefined ? /^\[([ xX])\][ \t]+(.*)$/.exec(clean) : null;
	const kept = notes.notes ? " " + notes.notes : "";
	const next = [...lines];
	next[at - 1] = typed ? itemLine(item.indent, item.marker, typed[1], typed[2]! + kept) : itemLine(item.indent, item.marker, item.task, clean + kept);
	return next;
}

/** A new item after the subtree of the item on line `anchor`: beneath it when `child`, else beside it. */
export function withAdded(lines: readonly string[], anchor: number, child: boolean, task: boolean, text: string): { lines: string[]; at: number } | undefined {
	const item = parseItem(lines[anchor - 1]), clean = text.replace(/\s*\n\s*/g, " ").trim();
	if (!item || !clean) return undefined;
	const at = subtreeEnd(lines, anchor) + 1;
	const added = itemLine(child ? childIndent(item) : item.indent, /^\d/.test(item.marker) && child ? "-" : item.marker, task ? " " : undefined, clean);
	return { lines: [...lines.slice(0, at - 1), added, ...lines.slice(at - 1)], at };
}

/**
 * The item on line `at` and its subtree moved one level in, beneath the item before it at its level, or out, after the
 * rest of its parent's subtree so that the items after it stay where they were; unchanged when there is no such item.
 * at is where the item is then.
 */
export function withShift(lines: readonly string[], at: number, inward: boolean): { lines: string[]; at: number } {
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
