import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons.tsx";
import "./comments.css";

/** A comment on words of a reply. It waits beside the draft, on this device, and goes with the user's next message. */
export interface ReplyComment {
	id: string; text: string;
	/** The words it is about, and the sentence they stand in when they are few, which names them better. */
	words: string; sentence?: string;
	/** Where they are: the reply, and from which character of its text to which. */
	reply: string; from: number; to: number;
}
type Words = Omit<ReplyComment, "id" | "text">;

/** What a reply says. Its tool calls are no part of that. */
const SAYS = "[data-reply] > .message-body";
const elementOf = (node: Node) => node instanceof Element ? node : node.parentElement;
const replyAt = (node: Node) => { const element = elementOf(node); return element?.closest(".tool-card") ? undefined : element?.closest<HTMLElement>(SAYS) ?? undefined; };

/** How many characters of an element's text come before a place in it. */
function charactersBefore(element: Element, node: Node, offset: number): number {
	const range = document.createRange();
	range.selectNodeContents(element); range.setEnd(node, offset);
	return range.toString().length;
}
/** An element's text from one character to another. */
function rangeIn(element: Element, from: number, to: number): Range | undefined {
	const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT), range = document.createRange();
	let at = 0, started = false;
	for (let node = nodes.nextNode() as Text | null; node; node = nodes.nextNode() as Text | null) {
		if (!started && from < at + node.length) { range.setStart(node, from - at); started = true; }
		if (started && to <= at + node.length) { range.setEnd(node, to - at); return range; }
		at += node.length;
	}
}

/** A few words alone can stand in several places, or say nothing ("it"), so their sentence goes along with them in bold. */
const FEW = 6, SENTENCE = 300;
function sentenceOf(range: Range, words: string): string | undefined {
	const block = elementOf(range.startContainer)?.closest("p, li, td, th, dt, dd, h1, h2, h3, h4, h5, h6, pre");
	if (!block?.contains(range.endContainer) || words.includes("\n") || words.split(/\s+/).length > FEW) return;
	const text = block.textContent ?? "", start = charactersBefore(block, range.startContainer, range.startOffset), end = start + range.toString().length;
	if (block instanceof HTMLTableCellElement) {
		const row = [...block.parentElement!.children].map(cell => cell === block ? `${text.slice(0, start)}**${text.slice(start, end)}**${text.slice(end)}` : cell.textContent).join(" | ");
		return row.length <= SENTENCE ? row : undefined;
	}
	let from = 0, to = text.length;
	for (const { segment, index } of new Intl.Segmenter("en", { granularity: "sentence" }).segment(text)) {
		if (index <= start) from = index;
		if (index + segment.length >= end) { to = index + segment.length; break; }
	}
	const before = text.slice(from, start).trimStart(), after = text.slice(end, to).trimEnd();
	return before.length + after.length && to - from <= SENTENCE ? `${before}**${text.slice(start, end)}**${after}`.replace(/\s+/g, " ") : undefined;
}

/** What is selected in a reply, or nothing. A selection that runs on past the reply ends with it. */
function selectedIn(scope: Element | null): { words: Words; range: Range } | undefined {
	const selection = getSelection();
	if (!scope || !selection?.rangeCount || selection.isCollapsed) return;
	const range = selection.getRangeAt(0).cloneRange(), start = replyAt(range.startContainer), end = replyAt(range.endContainer), reply = start ?? end;
	if (!reply || !scope.contains(reply)) return;
	if (start !== reply) range.setStart(reply, 0);
	if (end !== reply) range.setEnd(reply, reply.childNodes.length);
	const text = range.toString(), lead = text.length - text.trimStart().length;
	if (!text.trim()) return;
	const from = charactersBefore(reply, range.startContainer, range.startOffset) + lead, to = from + text.trim().length, exact = rangeIn(reply, from, to) ?? range;
	// The selection's own text has the line breaks between blocks, which the range's hasn't.
	const shown = selection.toString(), same = shown.replace(/\s+/g, "") === text.replace(/\s+/g, "");
	const words = (same ? shown : text).replace(/\t+/g, " ").replace(/\s*\n\s*/g, "\n").trim(), sentence = sentenceOf(exact, words);
	return { range: exact, words: { reply: reply.parentElement!.dataset.reply!, from, to, words, ...(sentence ? { sentence } : {}) } };
}
/** Where a comment's words are now: a reply is drawn anew when it scrolls back into view, and gets another name once it is complete. */
function findWords(scope: Element, { reply, from, to, words }: Words): Range | undefined {
	const plain = (text: string) => text.replace(/\s+/g, ""), wanted = plain(words);
	let found: Range | undefined;
	for (const element of scope.querySelectorAll<HTMLElement>(SAYS)) {
		const range = rangeIn(element, from, to);
		if (!range || plain(range.toString()) !== wanted) continue;
		if (element.parentElement!.dataset.reply === reply) return range;
		found = range;
	}
	return found;
}

/** Longer quotations keep their beginning and end: the agent has the whole reply. */
const QUOTED = 600;
const quoted = ({ words, sentence }: ReplyComment) => (sentence ?? (words.length > QUOTED ? `${words.slice(0, 350).trimEnd()} […] ${words.slice(-200).trimStart()}` : words))
	.split("\n").map(line => `> ${line}`).join("\n");
/** The message that carries the comments, each under the words it is about, and then what the user wrote besides. */
export function withComments(comments: readonly ReplyComment[], text: string): string {
	const about = comments.map(comment => `${quoted(comment)}\n\n${comment.text}`).join("\n\n");
	return about && text.trim() ? `${about}\n\n---\n\n${text}` : about || text;
}

const commentsKey = (draft: string) => `pi-desk:comments:${draft}`;
function readComments(draft: string): ReplyComment[] {
	try { const list = JSON.parse(localStorage.getItem(commentsKey(draft)) ?? "[]"); return Array.isArray(list) ? list : []; } catch { return []; }
}
export type Comments = ReturnType<typeof useComments>;
/** The comments waiting in a conversation, named as its draft is. */
export function useComments(draft: string) {
	const [kept, setKept] = useState(() => ({ draft, list: readComments(draft) }));
	const current = kept.draft === draft ? kept : { draft, list: readComments(draft) };
	if (current !== kept) setKept(current);
	const save = (list: ReplyComment[]) => {
		setKept({ draft, list });
		try { if (list.length) localStorage.setItem(commentsKey(draft), JSON.stringify(list)); else localStorage.removeItem(commentsKey(draft)); } catch { /* Kept until the page closes. */ }
	};
	const { list } = current;
	return { draft, list, clear: () => save([]),
		add: (words: Words, text: string) => save([...list, { id: crypto.randomUUID(), ...words, text }]),
		/** Without text, the comment goes. */
		change: (id: string, text: string) => save(text ? list.map(comment => comment.id === id ? { ...comment, text } : comment) : list.filter(comment => comment.id !== id)) };
}

/** Where a comment is written. Enter and a press elsewhere keep it, Escape leaves it as it was. */
function CommentField({ text: initial = "", label, close }: { text?: string; label: string; /** With the text to keep, or without when it was left. */ close: (text?: string) => void }) {
	const [text, setText] = useState(initial), box = useRef<HTMLDivElement>(null), field = useRef<HTMLTextAreaElement>(null);
	const latest = useRef({ text, close }); latest.current = { text, close };
	const keep = () => latest.current.close(latest.current.text.trim());
	useEffect(() => {
		field.current?.focus({ preventScroll: true }); field.current?.setSelectionRange(initial.length, initial.length);
		const press = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) keep(); };
		addEventListener("pointerdown", press, true);
		return () => removeEventListener("pointerdown", press, true);
	}, []);
	return <div className="comment-field" ref={box}>
		<textarea ref={field} aria-label={label} placeholder="Your comment…" rows={1} value={text} onChange={event => setText(event.target.value)} onKeyDown={event => {
			if (event.nativeEvent.isComposing) return;
			if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
			// On a phone Enter starts a new line, as in the message box.
			else if (event.key === "Enter" && !event.shiftKey && matchMedia("(pointer:fine)").matches) { event.preventDefault(); keep(); }
		}} />
		<button type="button" className="icon-button" aria-label="Leave it" title="Leave it (Esc)" onClick={() => close()}><Icon name="close" /></button>
		<button type="button" className="icon-button keep" aria-label="Keep the comment" title="Keep it (Enter)" onClick={keep}><Icon name="check" /></button>
	</div>;
}

/** The comments waiting, above the message box: each opens to be changed. */
export function CommentLabels({ comments }: { comments: Comments }) {
	const [open, setOpen] = useState("");
	return comments.list.length ? <div className="comment-labels" role="group" aria-label="Your comments">{comments.list.map(comment => open === comment.id
		? <CommentField key={comment.id} text={comment.text} label={`Your comment on “${comment.words}”`} close={text => { setOpen(""); if (text !== undefined) comments.change(comment.id, text); }} />
		: <div className="comment-label" key={comment.id}>
			<button type="button" title={`${comment.words}\n\n${comment.text}`} onClick={() => setOpen(comment.id)}><q>{comment.words}</q><span>{comment.text}</span></button>
			<button type="button" aria-label={`Remove your comment on “${comment.words}”`} title="Remove" onClick={() => comments.change(comment.id, "")}><Icon name="close" /></button>
		</div>)}</div> : null;
}

/** What each place that takes comments has marked: a highlight's name is the whole page's, and two such places can be on show. */
const marked = new Map<string, { words: Range[]; current?: Range }>();
function mark(scope: string, ranges?: { words: Range[]; current?: Range }): void {
	if (ranges) marked.set(scope, ranges); else marked.delete(scope);
	const all = [...marked.values()];
	CSS.highlights.set("reply-comments", new Highlight(...all.flatMap(item => item.words)));
	CSS.highlights.set("reply-comment-current", new Highlight(...all.flatMap(item => item.current ?? [])));
}
/** Marks the commented words in the replies, and those being commented on. */
function useMarkedWords(scope: string, list: readonly ReplyComment[], current: Range | undefined): void {
	useEffect(() => {
		const root = document.querySelector(scope);
		if (typeof Highlight === "undefined" || !root || !list.length && !current) return;
		const paint = () => mark(scope, { words: list.flatMap(comment => findWords(root, comment) ?? []), current });
		let frame = 0; paint();
		const drawn = new MutationObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(paint); });
		drawn.observe(root, { childList: true, characterData: true, subtree: true });
		return () => { drawn.disconnect(); cancelAnimationFrame(frame); mark(scope); };
	}, [scope, list, current]);
}

/** Chosen words, and where the pointer that chose them was, from the top left of what they cover. */
type Chosen = { words: Words; range: Range; x: number; y: number };
/**
 * A button beside words selected in a reply, and the field in which to comment on them. Both stand at the words; on a
 * phone, whose own menu and handles are there and whose keyboard covers half of it, they stand where this is placed.
 */
export function CommentTool({ scope, comments, phone, added }: {
	/** Selects the element that holds the replies and stays as they are drawn anew. */ scope: string;
	comments: Comments; phone: boolean; /** One was written. */ added: () => void;
}) {
	const [chosen, setChosen] = useState<Chosen>(), [writing, setWriting] = useState<Chosen>(), floating = useRef<HTMLDivElement>(null);
	useMarkedWords(scope, comments.list, writing?.range);
	useEffect(() => { setChosen(undefined); setWriting(undefined); }, [comments.draft]);
	useEffect(() => {
		let pressed = false, pointer: { x: number; y: number } | undefined, later: ReturnType<typeof setTimeout> | undefined;
		const look = () => {
			clearTimeout(later);
			const found = selectedIn(document.querySelector(scope));
			if (found) { const box = found.range.getBoundingClientRect(); setChosen({ ...found, x: (pointer?.x ?? box.right) - box.left, y: (pointer?.y ?? box.bottom) - box.top }); }
			// A touch on the button ends the selection before it presses the button.
			else later = setTimeout(() => setChosen(undefined), 400);
		};
		const press = (event: PointerEvent) => { pressed = event.pointerType === "mouse"; if (pressed && !floating.current?.contains(event.target as Node)) setChosen(undefined); };
		// Pressing on a selection ends it only after the button is released.
		const release = (event: PointerEvent) => { if (!pressed) return; pressed = false; pointer = { x: event.clientX, y: event.clientY }; setTimeout(look); };
		const select = () => { if (!pressed) { pointer = undefined; look(); } };
		addEventListener("pointerdown", press, true); addEventListener("pointerup", release, true); document.addEventListener("selectionchange", select);
		return () => { clearTimeout(later); removeEventListener("pointerdown", press, true); removeEventListener("pointerup", release, true); document.removeEventListener("selectionchange", select); };
	}, [scope]);
	const shown = writing ?? chosen;
	useLayoutEffect(() => {
		const element = floating.current;
		if (phone || !shown || !element) return;
		const place = () => {
			const area = elementOf(shown.range.startContainer)?.closest(".transcript-scroll, .home-log")?.getBoundingClientRect(), words = shown.range.getBoundingClientRect();
			// The words' reply was drawn anew: this stays where it was.
			if (!area || !words.height) return;
			const { width, height } = element.getBoundingClientRect(), gap = 7, pointer = words.top + shown.y;
			const [below, above] = writing ? [words.bottom + gap, words.top - height - gap] : [pointer + 14, pointer - height - 14];
			element.style.left = `${Math.max(area.left + gap, Math.min(words.left + shown.x - (writing ? 24 : 0), area.right - width - gap))}px`;
			element.style.top = `${Math.max(area.top + gap, Math.min(below + height <= area.bottom - gap ? below : above, area.bottom - height - gap))}px`;
			// The button goes with its words. The field stays in view: hidden, it would lose what is being typed.
			element.style.visibility = !writing && (words.bottom < area.top || words.top > area.bottom) ? "hidden" : "";
		};
		place(); addEventListener("scroll", place, true); addEventListener("resize", place);
		return () => { removeEventListener("scroll", place, true); removeEventListener("resize", place); };
	}, [shown, writing, phone]);
	if (!shown) return null;
	const tool = <div className={`comment-tool${phone ? "" : " floating"}`} ref={floating}>{writing
		? <>{phone && <blockquote>{writing.words.words}</blockquote>}<CommentField label={`Comment on “${writing.words.words}”`} close={text => { setWriting(undefined); if (text) { comments.add(writing.words, text); added(); } }} /></>
		// Pressing it must not end the selection.
		: <button type="button" className="comment-offer" onMouseDown={event => event.preventDefault()} onClick={() => { setWriting(shown); setChosen(undefined); getSelection()?.removeAllRanges(); }}>
			<Icon name="chat" />Comment</button>}</div>;
	return phone ? tool : createPortal(tool, document.body);
}
