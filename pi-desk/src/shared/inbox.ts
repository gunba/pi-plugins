import { openQuestions, workBlockers } from "./attention.ts";
import type { InteractionSnapshot, SessionView } from "./protocol.ts";

/**
 * What a conversation's agent last said that is for the user: its answer to a message of his, or whatever asks him
 * something, failed or ended its work. What an agent says when a standing watch or another agent woke it isn't.
 */
export interface News {
	/** When its turn ended. */
	at: number;
	/** The beginning of what it said, without formatting; or the error that stopped it. */
	text: string;
	/** The sentence that asks him for something: an answer, a decision, or something only he can do. */
	asks?: string;
	/** The sentence before that one, when that one is too short to be understood alone. */
	before?: string;
	/** How many more things it asks for, when it lists them under "Needs you". */
	more?: number;
	error?: true;
	/** Its work goes on by itself soon: a command runs, helpers work, or it looks again within the hour. */
	back?: true;
}
const TEXT = 420, SENTENCE = 260, SHORT = 80;
/** Sentences of a long reply that may ask for something: this many from its beginning and its end. */
const FIRST = 6, LAST = 18;
/** Work that said it would go on soon and hasn't for this long is shown as finished. */
const SOON = 60 * 60_000;

export const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : text;
/** Markdown as plain text on one line (paragraphs). */
export const plainText = (markdown: string): string => paragraphs(markdown).join(" ");
/** Markdown as paragraphs of plain text: code blocks, tables, headings (also those only in bold) and marks left out, links as their words. */
function paragraphs(text: string): string[] {
	return text.replace(/^(`{3,}|~{3,}).*?^\1[^\n]*$/gms, "").split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/).map(part => part.split("\n")
		.filter(line => !/^\s*(?:#{1,6}\s|\||[-*_]{3,}\s*$|\*\*[^*]*[^*.?!]\*\*:?\s*$)/.test(line)).join(" ")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\((?:<[^>]*>|[^)]*)\)/g, "$1").replace(/^\s*(?:[-*+]|\d+[.)]|>)\s+/, "")
		.replace(/<!--.*?-->/g, "").replace(/\*\*|__|`/g, "").replace(/(^|[\s(])\*(\S(?:[^*]*\S)?)\*(?=[\s).,:;!?]|$)/g, "$1$2").replace(/\\([$*_#~|<>[\]()])/g, "$1").replace(/\s+/g, " ").trim()).filter(Boolean);
}
const sentences = (text: string) => text.split(/(?<=[.!?…:]["'”’)\]]*)\s+(?=["'“‘([]*[\p{Lu}\d])/u).map(part => part.trim()).filter(part => /\p{L}.*\s/u.test(part));
const ASKS = /\b(?:let me know|tell me|say the word|your call|up to you|(?:do|would|which .{0,30}) you (?:want|like|prefer)|waiting (?:for|on) you|needs? you|you(?:['’]ll)? need to|needs? your|should i|shall i|please \w+|i need your|for you to (?:decide|do|check|try))\b/i;

/** "Nothing needs your attention" has such words and asks nothing. */
const NOTHING = /\b(?:nothing|no (?:action|decision|answer|input|reply))\b(?:\s+[\w'’]+){0,3}?\s+(?:needs?|needed|waiting|waits|requires?|required|for you)\b[^,;:]*/gi;
const wordsAsk = (sentence: string) => ASKS.test(sentence.replace(NOTHING, ""));

const clipped = (parts: string[]) => [...new Set(parts.flatMap(sentences).map(part => clip(part, SENTENCE)))];

/**
 * Parts of the form for an agent's last message (pi-system-context messages.ts), by their fixed names, in bold or as a
 * heading. All that the user has to do stands under "Needs you"; "Next", the last, only offers something.
 */
const NEEDS = /^[ \t]*(?:#{1,6}[ \t]+Needs you\b:?(.*)|(?:#{1,6}[ \t]+)?\*\*Needs you\b:?([^*\n]*)\*\*:?)/im;
const NEXT = /^[ \t]*(?:#{1,6}[ \t]+(?:\*\*)?Next:?(?:\*\*)?[ \t]*$|\*\*Next:?\*\*)/im;
/** Where the part that follows begins: a heading, a line in bold, or a name before its first words. */
const PART = /^[ \t]*(?:#{1,6}[ \t]|\*\*(?!\d)[^*\n]+\*\*:?[ \t]*$|\*\*(?:Good to know|Next)\b)/im;
/** The first thing under "Needs you", and how many more there are; undefined in a message without that part. */
export function needed(reply: string): Pick<News, "asks" | "more"> | undefined {
	const found = NEEDS.exec(reply);
	if (!found) return;
	const rest = reply.slice(found.index + found[0].length), end = rest.search(PART), part = end < 0 ? rest : rest.slice(0, end);
	const points = [...part.matchAll(/^(?:\*\*)?(?:\d+[.)]|[-*+])[ \t]/gm)].map(point => point.index), about = (found[1] ?? found[2] ?? "").trim();
	const said = plainText((about && `${about}. `) + part.slice(points[0] ?? 0, points[1]).trim()).replace(/^./u, letter => letter.toUpperCase()), [first = said, second] = sentences(said);
	if (!said || /^(?:nothing|none)\b/i.test(said)) return {};
	return { asks: clip(first.length < SHORT && second ? `${first} ${second}` : first, SENTENCE), ...(points.length > 1 ? { more: points.length - 1 } : {}) };
}
/** A reply without what it only offers. */
export const withoutOffers = (reply: string): string => { const at = reply.search(NEXT); return at < 0 ? reply : reply.slice(0, at); };

/** The sentences of a reply one of which may ask for something. */
export function sentencesOf(reply: string): string[] {
	const all = clipped(paragraphs(withoutOffers(reply)));
	return all.length > FIRST + LAST ? [...all.slice(0, FIRST), ...all.slice(-LAST)] : all;
}
/** Which of them asks, going by words: the last question near the reply's end, or else wording that asks; -1 for none. */
function asking(reply: string, all: readonly string[]): number {
	const parts = paragraphs(withoutOffers(reply)), late = clipped(parts.slice(-3)).filter(part => part.endsWith("?")), worded = clipped(parts.slice(-2)).filter(wordsAsk);
	return all.lastIndexOf(late.at(-1) ?? worded.at(-1) ?? "");
}
/** What a reply's row shows: its beginning, and what it asks for, if anything: what it lists under "Needs you", else the sentence that asks. `chosen`: a classifier's choice among sentencesOf, instead of the words'. */
export function excerpt(reply: string, chosen?: number): Pick<News, "text" | "asks" | "before" | "more"> {
	const needs = needed(reply);
	if (needs) return { text: clip(plainText(reply), TEXT), ...needs };
	const all = sentencesOf(reply), at = chosen ?? asking(reply, all), asks = all[at], before = all[at - 1];
	return { text: clip(plainText(reply), TEXT), ...(asks ? { asks, ...(before && asks.length < SHORT ? { before } : {}) } : {}) };
}

/** Conversations the user doesn't follow: Home has its own page, and one that an agent started reports to that agent until he writes in it. */
const followed = (view: SessionView) => !view.home && !view.moved && (!view.createdBy || (view.written?.messages ?? 0) > 1);
/** It is at work, or will be again soon by itself. */
function working(view: SessionView, now: number): boolean {
	if (view.state === "starting" || view.updating) return true;
	if (view.state !== "ready") return false;
	return view.snapshot?.activity === "running" || !!view.snapshot?.compacting || workBlockers(view.snapshot?.queue, view.ui?.views ?? []).length > 0
		|| !!view.news?.back && now - view.news.at < SOON && !!(view.watching || view.wakes);
}

/**
 * When a conversation last had something new to read: what its agent said or that it finished, or its return after the
 * user put it off. He has read it once he looked at it after that (SessionView.seen).
 */
export const newsAt = (view: SessionView, now = Date.now()): number =>
	Math.max(view.news?.at ?? 0, view.finished ?? 0, view.snoozed && view.snoozed.until <= now ? view.snoozed.until : 0);

export type InboxPlace = "needs" | "finished" | "working" | "snoozed" | "waiting";
export interface InboxItem<View extends SessionView = SessionView> {
	session: View; place: InboxPlace;
	/** Since when: the question, the answer, or the work; 0 when a computer on an older Desk doesn't say. */
	at: number;
	/** Those he hasn't ticked off. */
	questions: InteractionSnapshot[];
}
/**
 * Where the inbox lists a conversation, if at all. Questions, errors and answers that ask for something come first, then
 * answers that only report, then those at work or waiting for a time or a watch. An answer leaves once he has looked at
 * it, replied, ticked it off or put it off; a question leaves once it is answered, ticked off or put off. One put off
 * comes back early for a new question or error.
 */
export function inboxItem<View extends SessionView>(session: View, now = Date.now()): InboxItem<View> | undefined {
	// A computer on an older Desk tells only that a conversation finished.
	const news: News | undefined = session.news ?? (session.finished ? { at: session.finished, text: "" } : undefined), removed = session.state === "closed" && !session.kept;
	const ticked = (at: number) => !!session.done && session.done >= at, put = session.snoozed && session.snoozed.until > now ? session.snoozed : undefined;
	const questions = openQuestions(session).filter(question => !ticked(question.asked ?? 0));
	if (session.home || session.moved || removed || !followed(session) && !questions.length) return;
	const open = !!news && (session.written?.last ?? 0) <= news.at && !ticked(news.at) && (!!put || (session.seen ?? 0) < newsAt(session, now));
	const item = (place: InboxPlace, at: number): InboxItem<View> => ({ session, place, at, questions });
	// One whose process didn't start, or whose sign-in is refused, can do nothing until he has seen to it.
	const stopped = session.signIn && !working(session, now) ? session.signIn.at : session.state === "failed" ? news?.at ?? session.created : undefined;
	const needs = questions.length ? Math.min(...questions.map(question => question.asked ?? 0))
		: stopped !== undefined && !ticked(stopped) ? stopped : open && (news.error || news.asks) ? news.at : undefined;
	if (needs !== undefined) return item(put && needs <= put.at ? "snoozed" : "needs", needs);
	if (working(session, now)) return item("working", session.snapshot?.doing?.since ?? news?.at ?? now);
	if (open) return item(put ? "snoozed" : "finished", news.at);
	if (session.wakes || session.watching) return item("waiting", session.wakes ?? news?.at ?? session.created);
}
const ORDER: Record<InboxPlace, (a: InboxItem, b: InboxItem) => number> = {
	// An agent's question holds it up, or waits in the middle of its work; what a last answer asks holds nothing up.
	needs: (a, b) => Number(b.questions.length > 0) - Number(a.questions.length > 0) || b.at - a.at,
	finished: (a, b) => b.at - a.at,
	working: (a, b) => a.at - b.at,
	snoozed: (a, b) => a.session.snoozed!.until - b.session.snoozed!.until,
	waiting: (a, b) => (a.session.wakes ?? Infinity) - (b.session.wakes ?? Infinity) || b.at - a.at,
};
export function inbox<View extends SessionView>(sessions: readonly View[], now = Date.now()): Record<InboxPlace, InboxItem<View>[]> {
	const places: Record<InboxPlace, InboxItem<View>[]> = { needs: [], finished: [], working: [], snoozed: [], waiting: [] };
	for (const session of sessions) { const item = inboxItem(session, now); if (item) places[item.place].push(item); }
	for (const place of Object.keys(places) as InboxPlace[]) places[place].sort(ORDER[place]);
	return places;
}
/** A place's list with one more item, where it belongs. */
export const withItem = <View extends SessionView>(items: readonly InboxItem<View>[], item: InboxItem<View>): InboxItem<View>[] => [...items, item].sort(ORDER[item.place]);
/** How many wait for him. */
export const waitingCount = (places: Record<InboxPlace, InboxItem[]>): number => places.needs.length + places.finished.length;
