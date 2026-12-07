import { Children, createContext, isValidElement, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type MouseEvent,
	type ReactNode } from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import { useConfirmation } from "./confirmation.tsx";
import type { HomeWatch, HomeWork } from "../shared/home.ts";
import { wakeLabel } from "./activity.ts";
import { markdownPlugins, markdownUrl } from "./markdown-links.ts";
import { columnEnd, locate, parseItem, shownText, subtreeEnd, withAdded, withShift, withText } from "./home-lines.ts";

/** A run of the page's lines: line is the file line (from 1) of the body's first line, end its last. */
interface Part { body: string; line: number; end: number }
/**
 * The page split at its ## headings: what comes before the first spans the page, and each section is a column. Hidden
 * parts keep their line breaks, so each shown line has its file line and a change on the page goes to the right line.
 */
function sections(page: string): { lead: Part; columns: (Part & { title: string; heading: number })[] } {
	// Notes the agent keeps for itself sit in HTML comments, which the page doesn't show.
	const lines = page.replace(/<!--[\s\S]*?-->/g, comment => "\n".repeat(comment.split("\n").length - 1)).split("\n");
	const columns: (Part & { title: string; heading: number })[] = [], lead: Part = { body: "", line: 1, end: 0 };
	let fence = false, titled = false;
	lines.forEach((text, index) => {
		const line = index + 1;
		if (/^\s*(```|~~~)/.test(text)) fence = !fence;
		const heading = !fence && /^##\s+(.*)$/.exec(text);
		if (heading) { columns.push({ title: heading[1]!.trim(), heading: line, body: "", line: line + 1, end: line }); return; }
		const part = columns.at(-1) ?? lead;
		// Home's header names the page, so a title line is left out.
		const shown = part === lead && !titled && /^#\s+/.test(text) ? (titled = true, "") : text;
		part.body += (part.body || part.end >= part.line ? "\n" : "") + shown; part.end = line;
	});
	return { lead, columns };
}
/** How much a column shows: its text without notes, link addresses or Markdown marks. */
const size = (body: string) => body.replace(/<!--[\s\S]*?-->/g, "").replace(/\]\([^)]*\)/g, "]").replace(/[*_`#>[\]]|^\s*[-+]\s/gm, "").replace(/\s+/g, " ").trim().length;
/** Each column's share of a row: more for one holding more, within limits so none is squeezed or sprawls. */
function weights(bodies: string[]): number[] {
	const sizes = bodies.map(size), mean = sizes.reduce((sum, value) => sum + value, 0) / (sizes.length || 1) || 1;
	return sizes.map(value => Math.round(Math.min(1.6, Math.max(0.85, Math.sqrt(value / mean))) * 100) / 100);
}
const tone = (status: string) => /waiting|approv|question/i.test(status) ? "waiting" : /block|fail/i.test(status) ? "blocked"
	: /^(idle|closed|watching|offline)/i.test(status) ? "quiet" : "working";
/** Chips in the order they need Jordan: questions first, then problems, work under way, and conversations at rest. */
const RANK = { waiting: 0, blocked: 1, working: 2, quiet: 3 };
/** Secondary agents shown for each conversation before the rest are counted. */
const AGENTS = 3;
const wakeTime = (at: number) => wakeLabel(at).replace(/^Wakes /, "");
/** Home labels a job's watch with the job and the path of its instructions (home-extension.ts); the timeline shows the job. */
const watchTitle = (title: string) => title.replace(/\s*[—:-]\s*\/\S+$/, "") || title;
/** Wakes each timeline shows, nearest first; it scrolls sideways. */
const WAKES = 16;
const TASK = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/;

/**
 * The line Jordan is writing in place: new text for the item on line at (edit), or a new item after that item's subtree,
 * beside it or beneath it when child (add). original is that line as it read, by which it is found again when lines
 * above it change meanwhile; id names one line's writing while its text changes.
 */
interface Open { id: number; kind: "edit" | "add"; at: number; original: string; text: string; initial?: string; child?: boolean; task?: boolean }
/** How writing a line ends: kept, kept with the next line started, moved in or out, or dropped. */
type Finish = "keep" | "next" | "in" | "out" | "drop";
/**
 * Changes to the page's lines, made over the lines Jordan sees; undefined while the page can't be changed. apply shows a
 * change at once and saves it after those before it, resolving to whether it was saved. open is the line being written
 * and at the line it is on now, undefined when that line has gone.
 */
interface Editing {
	lines: string[]; apply: (lines: string[], text?: string) => Promise<boolean>; open?: Open; at?: number; write: (open?: Open) => void;
	/** Changes the line being written when it is still line id; a field left as the next line opens changes nothing. */
	update: (id: number, change: Partial<Pick<Open, "text" | "task">>) => void;
	/** Ends writing line id; the line the item written is on afterwards. */
	finish: (how: Finish, id: number) => number | undefined;
	/**
	 * Keeps the line being written, as leaving it does, so another change starts from it. at is the line that item is on
	 * afterwards, and line is the given line moved past any line keeping it added. Every other change settles first and
	 * then works on current(), the latest lines, finding its own line by its text from that line.
	 */
	settle: (line: number) => { at?: number; line: number }; current: () => string[];
	/** The line being written now; after settle, only one whose place has gone, which stays open with its notice. */
	writing: () => Open | undefined;
}
let writes = 0;
const EditContext = createContext<Editing | undefined>(undefined);
/** Whether the Markdown shown is a column's, whose items Jordan writes in place. */
const ColumnContext = createContext(false);
/** The file line of the list item a checkbox belongs to. */
const ItemContext = createContext<number | undefined>(undefined);
/** The file line of the first line of the Markdown being shown. */
const LineContext = createContext(1);

function TaskBox({ checked }: { checked: boolean }) {
	const edit = useContext(EditContext), line = useContext(ItemContext);
	const toggle = () => {
		if (!edit || line === undefined) return;
		// The item being written is wherever keeping it put it; another is found by its text.
		const original = edit.lines[line - 1] ?? "", written = edit.open?.kind === "edit" && edit.at === line, settled = edit.settle(line);
		const lines = [...edit.current()], at = written ? settled.at : locate(lines, original, settled.line), task = at === undefined ? null : TASK.exec(lines[at - 1] ?? "");
		if (at === undefined || !task) return;
		lines[at - 1] = task[1] + (task[2] === " " ? "[x]" : "[ ]") + lines[at - 1]!.slice(task[0].length);
		void edit.apply(lines);
	};
	return <input type="checkbox" checked={checked} disabled={!edit || line === undefined} onChange={toggle} aria-label={checked ? "Mark not done" : "Mark done"} />;
}

/**
 * The field of the line being written. Enter keeps it and starts the next line, Tab and Shift+Tab move it in and out,
 * Escape drops it, and leaving it keeps it.
 */
function LineEditor({ open }: { open: Open }) {
	const edit = useContext(EditContext)!, field = useRef<HTMLTextAreaElement>(null), leaving = useRef<ReturnType<typeof setTimeout>>(undefined);
	useLayoutEffect(() => { const node = field.current; if (node) { node.style.height = "auto"; node.style.height = node.scrollHeight + "px"; } }, [open.text]);
	useLayoutEffect(() => { const node = field.current; node?.focus(); node?.setSelectionRange(node.value.length, node.value.length); }, []);
	const leave = useRef(() => {});
	leave.current = () => { clearTimeout(leaving.current); leaving.current = undefined; edit.finish("keep", open.id); };
	const stay = () => { clearTimeout(leaving.current); leaving.current = undefined; };
	// Leaving Home (another conversation opened) unmounts the field before the delay ends: it keeps the line then.
	useEffect(() => () => { if (leaving.current !== undefined) leave.current(); }, []);
	return <span className="home-line">
		{/* A tap on a phone leaves the field before it reaches this; leaving waits a moment, and this takes it back. */}
		{open.kind === "add" && <button type="button" className={"home-line-kind" + (open.task ? " task" : "")} aria-label={open.task ? "Make it a note" : "Make it a task"}
			title={open.task ? "A task · click for a note" : "A note · click for a task"} onMouseDown={event => event.preventDefault()}
			onClick={() => { stay(); edit.update(open.id, { task: !open.task }); field.current?.focus(); }} />}
		<textarea ref={field} className="home-line-editor" rows={1} value={open.text} aria-label={open.kind === "add" ? "New line" : "Edit line"}
			placeholder={open.kind === "add" ? (open.task ? "New task" : "Note") : undefined}
			onChange={event => edit.update(open.id, { text: event.target.value })}
			// Moving to the field's own control is not leaving it.
			onFocus={stay}
			onBlur={event => {
				if (event.relatedTarget instanceof Node && event.currentTarget.parentElement?.contains(event.relatedTarget)) return;
				// The press that left it (on the item's checkbox, or the line's marker) lands first.
				leaving.current = setTimeout(() => leave.current(), 250);
			}}
			onKeyDown={event => {
				if (event.nativeEvent.isComposing) return;
				const how: Finish | undefined = event.key === "Escape" ? "drop" : event.key === "Enter" ? "next" : event.key === "Tab" ? (event.shiftKey ? "out" : "in") : undefined;
				if (how) { event.preventDefault(); event.stopPropagation(); edit.finish(how, open.id); }
			}} />
	</span>;
}

type Parts = ReturnType<typeof Children.toArray>;
const isList = (child: unknown) => isValidElement(child) && (child.type === "ul" || child.type === "ol");
const isCheckbox = (child: unknown) => isValidElement(child) && (child.props as { node?: { tagName?: string } }).node?.tagName === "input";
/** A task's checkbox, which a loose list puts inside the item's first paragraph. */
function checkbox(parts: Parts) {
	for (const part of parts) {
		if (isCheckbox(part)) return part;
		if (isValidElement(part) && part.type === "p") return Children.toArray((part.props as { children?: ReactNode }).children).find(isCheckbox);
	}
	return undefined;
}

function Item({ node, children, className }: ComponentProps<"li"> & ExtraProps) {
	const edit = useContext(EditContext), line = useContext(LineContext), column = useContext(ColumnContext);
	const start = node?.position?.start.line, end = node?.position?.end.line;
	const first = start === undefined ? undefined : line + start - 1, last = end === undefined ? undefined : line + end - 1;
	const parsed = edit && column && first !== undefined ? parseItem(edit.lines[first - 1]) : undefined, shown = parsed && shownText(parsed.text);
	const item = shown ? parsed : undefined;
	const open = item && edit && edit.at === first ? edit.open : undefined;
	const editing = open?.kind === "edit" ? open : undefined, adding = open?.kind === "add" ? open : undefined;
	// A click on the item's own text, not on a link, a control or a line beneath it, writes it in place.
	const own = (event: MouseEvent<HTMLLIElement>) => (event.target as HTMLElement).closest("li") === event.currentTarget;
	const begin = (event: MouseEvent<HTMLLIElement>) => {
		const target = event.target as HTMLElement;
		if (!edit || !item || !shown || first === undefined || editing || target.closest("a, input, button, textarea") || !own(event)
			|| !window.getSelection()?.isCollapsed) return;
		const original = edit.lines[first - 1]!, { line } = edit.settle(first);
		// A line that couldn't be kept stays open with its notice.
		if (locate(edit.current(), original, line) === undefined || edit.writing()) return;
		edit.write({ id: ++writes, kind: "edit", at: line, original, text: shown.shown, initial: shown.shown });
	};
	// Pressing beside the field of the item being written keeps it focused; its checkbox still works.
	const keep = (event: MouseEvent<HTMLLIElement>) => {
		if (editing && own(event) && !(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) event.preventDefault();
	};
	const parts = Children.toArray(children);
	const added = adding && <li key="home-new-line" className={"home-new-line" + (adding.task ? " task-list-item" : "")}><LineEditor key={adding.id} open={adding} /></li>;
	const body = <ItemContext.Provider value={first}><li className={(className ?? "") + (item ? " home-editable" : "")} onClick={begin} onMouseDown={keep}>
		{editing ? <>{checkbox(parts)}<LineEditor key={editing.id} open={editing} />{parts.filter(isList)}</> : children}
		{adding?.child && <ul>{added}</ul>}
		{edit && column && first !== undefined && last !== undefined && !editing && <>
			{item && <button type="button" className="home-item-add" aria-label="Add a line beneath" title="Add a note or subtask beneath"
				onClick={() => {
					const original = edit.lines[first - 1]!, { line } = edit.settle(first);
					if (!edit.writing()) edit.write({ id: ++writes, kind: "add", at: line, original, text: "", child: true, task: false });
				}}>+</button>}
			<button type="button" className="home-item-delete" aria-label="Delete" title="Delete"
				onClick={() => {
					const original = edit.lines[first - 1]!, { line } = edit.settle(first);
					const lines = edit.current(), at = locate(lines, original, line);
					if (at === undefined) return;
					// An item goes with everything beneath it, a line just kept there included.
					const end = parseItem(lines[at - 1]) ? subtreeEnd(lines, at) : at + last - first;
					void edit.apply(lines.filter((_, index) => index < at - 1 || index >= end));
				}}>×</button>
		</>}
	</li></ItemContext.Provider>;
	return adding && !adding.child ? <>{body}{added}</> : body;
}
/**
 * The page's lines without the category whose heading is on file line `first`: the heading and the lines under it, up
 * to the next heading, apart from the notes Home keeps in HTML comments. Also how many list items went with it.
 */
export function withoutCategory(lines: readonly string[], first: number): { lines: string[]; items: number } {
	let end = first, fence = false;
	for (; end < lines.length; end++) {
		if (/^\s*(```|~~~)/.test(lines[end]!)) fence = !fence;
		if (!fence && /^#{1,3}\s/.test(lines[end]!)) break;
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
function Category({ node, children }: ComponentProps<"h3"> & ExtraProps) {
	const column = useContext(ColumnContext), shared = useContext(EditContext), line = useContext(LineContext);
	// Only a column's categories are changed here; the text above the columns is changed with Edit page.
	const edit = column ? shared : undefined;
	const start = node?.position?.start.line, first = start === undefined ? undefined : line + start - 1;
	const confirmation = useConfirmation(`home-category:${first}`);
	const remove = async () => {
		if (!edit || first === undefined) return;
		const heading = edit.lines[first - 1]!, name = heading.replace(/^#+\s*/, ""), { line } = edit.settle(first);
		const before = edit.current(), at = locate(before, heading, line), { items } = at === undefined ? { items: 0 } : withoutCategory(before, at);
		// An empty category goes at once; one with tasks only once Jordan has seen what goes with it.
		if (items && !await confirmation.request({ title: "Delete this category?", context: name, accept: "Delete",
			body: <p>Its {items === 1 ? "task goes" : `${items} tasks go`} with it.</p> })) return;
		// The page can change while he decides: the category is found again in the lines as they are then.
		const lines = edit.current(), now = locate(lines, heading, at ?? first);
		if (now !== undefined) void edit.apply(withoutCategory(lines, now).lines);
	};
	return <h3>{children}
		{edit && first !== undefined && <button type="button" className="home-item-delete"
			aria-label="Delete category" title="Delete category" onClick={() => void remove()}>×</button>}
		{confirmation.dialog}
	</h3>;
}
// Constant, so React updates the rendered page in place rather than replacing elements whose component changed.
const COMPONENTS: Components = {
	a: ({ children, href }) => href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
	input: ({ type, checked }) => type === "checkbox" ? <TaskBox checked={!!checked} /> : null,
	li: Item,
	h3: Category,
};
const PLUGINS = markdownPlugins();
const pageUrl = (url: string) => markdownUrl(undefined, url);
/** A part of the page; it is parsed again only when its text changes. */
const Text = memo(function Text({ children, line, column = false }: { children: string; line: number; column?: boolean }) {
	return <ColumnContext.Provider value={column}><LineContext.Provider value={line}><div className="markdown">
		<Markdown remarkPlugins={PLUGINS} urlTransform={pageUrl} components={COMPONENTS}>{children}</Markdown></div></LineContext.Provider></ColumnContext.Provider>;
});

/** A line Jordan adds to a column, as an open task after the last line of the column whose ## heading is on line heading. */
function AddTask({ heading }: { heading: number }) {
	const edit = useContext(EditContext), [text, setText] = useState(""), [open, setOpen] = useState(false);
	if (!edit) return null;
	if (!open) return <button type="button" className="home-add" onClick={() => setOpen(true)}>+ Add</button>;
	return <form className="home-add-form" onSubmit={event => {
		event.preventDefault();
		if (!text.trim()) return;
		const original = edit.lines[heading - 1]!, { line } = edit.settle(heading);
		const lines = edit.current(), at = locate(lines, original, line);
		if (at === undefined) return;
		const after = columnEnd(lines, at);
		void edit.apply([...lines.slice(0, after), "- [ ] " + text.trim(), ...lines.slice(after)], text); setText("");
	}}><input autoFocus aria-label="New task" placeholder="New task" value={text} onChange={event => setText(event.target.value)}
		onKeyDown={event => { if (event.key === "Escape") { setOpen(false); setText(""); } }} onBlur={() => { if (!text.trim()) setOpen(false); }} /></form>;
}

function Wakes({ title, items }: { title: string; items: { key: string; at: number; title: string; hint: string; home: boolean; open: () => void }[] }) {
	if (!items.length) return null;
	return <section className="home-wakes" aria-label={title}><h3>{title}</h3>
		<ol>{items.map(item => <li key={item.key} className={item.home ? "home" : undefined}><button title={item.hint} onClick={item.open}>
			<time>{wakeTime(item.at)}</time><span>{item.title}</span></button></li>)}</ol></section>;
}

/**
 * Home: the live work Desk knows about, then Jordan's tasks file as his page, which the Home conversation keeps and
 * lays out. Each ## section is a column, side by side when there is room and stacked on a phone. Jordan can tick,
 * delete, add and edit lines himself, write an item in place and add notes and subtasks beneath it. change saves the
 * whole file over the version it was made on and resolves to the new version; it is absent when the page can't change.
 */
export const HomePage = memo(function HomePage({ page, version, work, watches, open, openWatches, change }: {
	page: string; version?: string; work: HomeWork[]; watches: HomeWatch[]; open: (work: HomeWork) => void; openWatches: () => void;
	change?: (text: string, version: string) => Promise<string | undefined>;
}) {
	// Jordan's changes show at once, as pending, until they are saved.
	const [pending, setPending] = useState<string[]>(), [unsaved, setUnsaved] = useState<string[]>([]);
	const shown = useMemo(() => pending?.join("\n") ?? page, [pending, page]);
	const { lead, columns } = useMemo(() => sections(shown), [shown]), lines = useMemo(() => shown.split("\n"), [shown]);
	const shares = useMemo(() => weights(columns.map(column => column.body)), [columns]);
	const [draft, setDraft] = useState<string>(), [writing, setWriting] = useState<Open>();
	// What handlers need between renders: the lines shown and the line being written as soon as they change.
	const latest = useRef({ page, lines, version, change, writing });
	latest.current = { page, lines, version, change, writing };
	/**
	 * The saves: the lines still to save, who waits for them, and what Jordan wrote in them. saved is the version the last
	 * save made, and behind the versions it saved over: the page as rendered can still be one of those for a moment, so
	 * the pending lines stay shown and the next save goes over saved until the page has caught up.
	 */
	const queue = useRef<{ running: boolean; next?: string[]; waiting: ((saved: boolean) => void)[]; texts: string[]; saved?: string; behind: Set<string> }>(
		{ running: false, waiting: [], texts: [], behind: new Set() });
	/** Shows the page as rendered again once it has caught up with the saves, or moved past them. */
	const caughtUp = () => {
		const q = queue.current;
		if (q.running || q.next || q.behind.has(latest.current.version ?? "")) return;
		q.saved = undefined; q.behind.clear();
		setPending(undefined);
	};
	/** Saves the latest pending lines, one save at a time, each over the version the one before it made. */
	const drain = async () => {
		const q = queue.current;
		q.running = true;
		let base = q.saved !== undefined && q.behind.has(latest.current.version ?? "") ? q.saved : latest.current.version;
		while (q.next) {
			const next = q.next, waiting = q.waiting.splice(0), texts = q.texts.splice(0), save = latest.current.change, over = base;
			q.next = undefined;
			let saved = false;
			try { if (save && over) { base = await save(next.join("\n"), over); saved = true; } } catch { /* home.tsx shows the error. */ }
			if (!saved || !base) {
				// The file changed meanwhile, or Desk couldn't be reached (or a save made the file too long to change here):
				// the page shows the file again, with what Jordan wrote that wasn't saved.
				const lost = [...saved ? [] : texts, ...q.texts.splice(0)], later = q.waiting.splice(0);
				q.next = undefined; q.running = false; q.saved = undefined; q.behind.clear();
				if (lost.length) setUnsaved(current => [...current, ...lost]);
				latest.current.lines = latest.current.page.split("\n");
				setPending(undefined);
				for (const done of waiting) done(saved);
				for (const done of later) done(false);
				return;
			}
			// Versions name contents, so a save that puts back an earlier text makes a version it saved over current again.
			q.behind.add(over!); q.behind.delete(base); q.saved = base;
			for (const done of waiting) done(true);
		}
		q.running = false;
		caughtUp();
	};
	useEffect(caughtUp, [version]);
	const apply = (next: string[], text?: string) => new Promise<boolean>(resolve => {
		const q = queue.current;
		latest.current.lines = next; setPending(next);
		q.next = next; q.waiting.push(resolve);
		if (text?.trim()) q.texts.push(text.trim());
		if (!q.running) void drain();
	});
	const write = (next?: Open) => { latest.current.writing = next; setWriting(next); };
	const update = (id: number, change: Partial<Pick<Open, "text" | "task">>) => { const current = latest.current.writing; if (current?.id === id) write({ ...current, ...change }); };
	const finish = (how: Finish, id: number): number | undefined => {
		const current = latest.current.writing;
		// A field that has already finished (one left as the next line opens) changes nothing.
		if (!current || current.id !== id) return undefined;
		if (how === "drop") { write(undefined); return undefined; }
		const lines = latest.current.lines, at = locate(lines, current.original, current.at);
		if (at === undefined) return undefined;
		if (current.kind === "add") {
			// A new line moves in and out before it is saved.
			if (how === "in" || how === "out") { write({ ...current, at, child: how === "in" }); return undefined; }
			const added = withAdded(lines, at, !!current.child, !!current.task, current.text);
			if (!added) { write(undefined); return undefined; }
			void apply(added.lines, current.text);
			write(how === "next" ? { id: ++writes, kind: "add", at: added.at, original: added.lines[added.at - 1]!, text: "", task: current.task } : undefined);
			return added.at;
		}
		const typed = current.text !== current.initial;
		let changed = typed ? withText(lines, at, current.text) : lines, now = at;
		if (how === "in" || how === "out") ({ lines: changed, at: now } = withShift(changed, at, how === "in"));
		if (changed.length !== lines.length || changed.some((text, index) => text !== lines[index])) void apply(changed, typed ? current.text : undefined);
		// Writing on, the field shows the line as saved: "[ ] " typed on a note became its checkbox.
		const item = parseItem(changed[now - 1]), shown = item && shownText(item.text)?.shown;
		write(how === "next" ? { id: ++writes, kind: "add", at: now, original: changed[now - 1]!, text: "", task: item?.task !== undefined }
			: how === "keep" ? undefined : { ...current, at: now, original: changed[now - 1]!, text: shown ?? current.text, initial: shown ?? current.text });
		return now;
	};
	const settle = (line: number) => {
		const current = latest.current.writing, before = latest.current.lines.length;
		const at = current ? finish("keep", current.id) : undefined, grew = latest.current.lines.length - before;
		return { at, line: grew && at !== undefined && at <= line ? line + grew : line };
	};
	const at = writing ? locate(lines, writing.original, writing.at) : undefined;
	// A new line with nothing in it whose place has gone (its line wasn't saved) just closes.
	const gone = !!writing && at === undefined && !writing.text.trim();
	useEffect(() => { if (gone) write(undefined); }, [gone]);
	const editing = useMemo<Editing | undefined>(() => change && version ? { lines, apply, open: writing, at, write, update, finish, settle,
		current: () => latest.current.lines, writing: () => latest.current.writing } : undefined, [lines, change, version, writing, at]);
	// Secondary agents follow the conversation that started them.
	const now = Date.now(), sameConversation = (a: HomeWork, b: HomeWork) => a.id === b.id && (a.computer ?? "") === (b.computer ?? "");
	// A conversation can run dozens of agents: the first few show, then a count that opens the conversation.
	// A closed conversation a watch will reopen is only on the timeline.
	const chips = work.filter(item => !item.parent && item.status !== "Closed").sort((a, b) => RANK[tone(a.status)] - RANK[tone(b.status)]).flatMap(top => {
		const agents = work.filter(item => item.parent && sameConversation(item, top));
		return [top, ...agents.length > AGENTS + 1 ? [...agents.slice(0, AGENTS), { ...top, title: (agents.length - AGENTS) + " more agents",
			status: "", detail: agents.slice(AGENTS).map(item => item.title + ": " + item.status).join("\n"), parent: top.title, view: undefined }] : agents];
	});
	// Home's own watches, which open its list of watches, apart from other conversations' next wakes.
	const homeWakes = watches.filter(watch => watch.at && watch.at > now - 60_000).sort((a, b) => a.at! - b.at!).slice(0, WAKES)
		.map(watch => ({ key: "home:" + watch.id, at: watch.at!, title: watchTitle(watch.title), hint: "Home's watch " + watch.id + ": " + watch.title, home: true, open: openWatches }));
	const agentWakes = work.filter(item => item.wakes && item.wakes > now - 60_000).sort((a, b) => a.wakes! - b.wakes!).slice(0, WAKES)
		.map(item => ({ key: (item.computer ?? "") + ":" + item.id, at: item.wakes!, title: item.title, hint: "A watch wakes " + item.title, home: false, open: () => open(item) }));
	const hasPage = !!lead.body.trim() || columns.length > 0;
	return <div className="home-canvas"><div className="home-page">
		{chips.length > 0 && <div className="home-live" aria-label="Conversations">{chips.map(item =>
			<button key={(item.computer ?? "") + ":" + item.id + ":" + (item.view ?? (item.parent ? "more" : ""))} className={"home-live-item " + tone(item.status) + (item.parent ? " child" : "")}
				title={[item.parent && "Secondary agent of " + item.parent, item.detail].filter(Boolean).join("\n") || undefined} onClick={() => open(item)}>
				<span className="home-live-dot" /><strong>{item.title}</strong>{item.status && <span>{item.status}</span>}</button>)}</div>}
		{(homeWakes.length > 0 || agentWakes.length > 0) && <div className="home-wake-rows">
			<Wakes title="Home's next wakes" items={homeWakes} /><Wakes title="Agents' next wakes" items={agentWakes} /></div>}
		{draft !== undefined ? <form className="home-edit" onSubmit={event => { event.preventDefault(); void apply(draft.split("\n")).then(saved => { if (saved) setDraft(undefined); }); }}>
			<textarea aria-label="Home's page" spellCheck={false} value={draft} disabled={!!pending} onChange={event => setDraft(event.target.value)} />
			<div className="home-edit-actions"><button type="submit" disabled={!!pending || draft === shown}>Save</button>
				<button type="button" className="quiet-action" disabled={!!pending} onClick={() => setDraft(undefined)}>Cancel</button></div>
		</form> : <EditContext.Provider value={editing}>
			{editing && <button type="button" className="quiet-action home-edit-page" onClick={() => { settle(1); setDraft(latest.current.lines.join("\n")); }}>Edit page</button>}
			{writing && at === undefined && !gone && <div className="home-notice" role="alert"><p>The line you were writing was changed meanwhile, so this wasn't saved:</p>
				<blockquote>{writing.text || "(nothing yet)"}</blockquote><button type="button" className="quiet-action" onClick={() => write(undefined)}>Dismiss</button></div>}
			{unsaved.length > 0 && <div className="home-notice" role="alert"><p>{unsaved.length === 1 ? "This wasn't" : "These weren't"} saved, because the page changed at the same moment or Desk couldn't be reached:</p>
				{unsaved.map((text, index) => <blockquote key={index}>{text}</blockquote>)}<button type="button" className="quiet-action" onClick={() => setUnsaved([])}>Dismiss</button></div>}
			{lead.body.trim() && <div className="home-lead"><Text line={lead.line}>{lead.body}</Text></div>}
			{columns.length ? <div className="home-columns">{columns.map((column, index) => {
				return <section key={index} className="home-column" style={{ "--weight": shares[index] } as CSSProperties}><h2>{column.title}</h2><Text line={column.line} column>{column.body}</Text>
					<AddTask heading={column.heading} /></section>;
			})}</div> : !hasPage && <p className="home-empty muted">No tasks yet.</p>}
		</EditContext.Provider>}
	</div></div>;
});
