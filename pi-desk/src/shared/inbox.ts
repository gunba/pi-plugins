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
	error?: true;
	/** Its work goes on by itself soon: a command runs, helpers work, or it looks again within the hour. */
	back?: true;
}
const TEXT = 420, SENTENCE = 260, SHORT = 80;
/** Sentences of a long reply that may ask for something: this many from its beginning and its end. */
const FIRST = 6, LAST = 18;
/** Work that said it would go on soon and hasn't for this long is shown as finished. */
const SOON = 60 * 60_000;
/** An answer leaves the list by itself this long after it was read: one that only reports, and one that asks for something. */
const READ_STAYS = 24 * 60 * 60_000, UNANSWERED_STAYS = 3 * READ_STAYS;

export const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : text;
/** Markdown as plain text on one line (paragraphs). */
export const plainText = (markdown: string): string => paragraphs(markdown).join(" ");
/** Markdown as paragraphs of plain text: code blocks, tables, headings and marks left out, links as their words. */
function paragraphs(text: string): string[] {
	return text.replace(/^(`{3,}|~{3,}).*?^\1[^\n]*$/gms, "").split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s)/).map(part => part.split("\n")
		.filter(line => !/^\s*(?:#{1,6}\s|\||[-*_]{3,}\s*$)/.test(line)).join(" ")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\((?:<[^>]*>|[^)]*)\)/g, "$1").replace(/^\s*(?:[-*+]|\d+[.)]|>)\s+/, "")
		.replace(/<!--.*?-->/g, "").replace(/\*\*|__|`/g, "").replace(/(^|[\s(])\*(\S(?:[^*]*\S)?)\*(?=[\s).,:;!?]|$)/g, "$1$2").replace(/\\([$*_#~|<>[\]()])/g, "$1").replace(/\s+/g, " ").trim()).filter(Boolean);
}
const sentences = (text: string) => text.split(/(?<=[.!?…:]["'”’)\]]*)\s+(?=["'“‘([]*[\p{Lu}\d])/u).map(part => part.trim()).filter(part => /\p{L}.*\s/u.test(part));
const ASKS = /\b(?:let me know|tell me|say the word|your call|up to you|(?:do|would|which .{0,30}) you (?:want|like|prefer)|waiting (?:for|on) you|needs? you|you(?:['’]ll)? need to|needs? your|should i|shall i|please \w+|i need your|for you to (?:decide|do|check|try))\b/i;

const clipped = (parts: string[]) => [...new Set(parts.flatMap(sentences).map(part => clip(part, SENTENCE)))];
/** The sentences of a reply one of which may ask for something. */
export function sentencesOf(reply: string): string[] {
	const all = clipped(paragraphs(reply));
	return all.length > FIRST + LAST ? [...all.slice(0, FIRST), ...all.slice(-LAST)] : all;
}
/** Which of them asks, going by words: the last question near the reply's end, or else wording that asks; -1 for none. */
function asking(reply: string, all: readonly string[]): number {
	const parts = paragraphs(reply), late = clipped(parts.slice(-3)).filter(part => part.endsWith("?")), worded = clipped(parts.slice(-2)).filter(part => ASKS.test(part));
	return all.lastIndexOf(late.at(-1) ?? worded.at(-1) ?? "");
}
/** What a reply's row shows: its beginning, and the sentence that asks for something, if any. `chosen`: a classifier's choice among sentencesOf, instead of the words'. */
export function excerpt(reply: string, chosen?: number): Pick<News, "text" | "asks" | "before"> {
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

export type InboxPlace = "needs" | "finished" | "working" | "snoozed" | "waiting" | "done";
export interface InboxItem<View extends SessionView = SessionView> {
	session: View; place: InboxPlace;
	/** Since when: the question, the answer, or the work; 0 when a computer on an older Desk doesn't say. */
	at: number;
	/** He hasn't looked at it since. */
	unread: boolean;
	questions: InteractionSnapshot[];
}
/**
 * Where the inbox lists a conversation, if at all. Questions, errors and answers that ask for something come first, then
 * answers that only report, then those at work or waiting for a time or a watch. He takes one off by replying, by saying
 * he is done with it or by putting it off; a question stays until it is answered, and one put off comes back early for a
 * new question or error.
 */
export function inboxItem<View extends SessionView>(session: View, now = Date.now()): InboxItem<View> | undefined {
	// A computer on an older Desk tells only that a conversation finished.
	const questions = openQuestions(session), news: News | undefined = session.news ?? (session.finished ? { at: session.finished, text: "" } : undefined), removed = session.state === "closed" && !session.kept;
	if (session.home || session.moved || removed || !followed(session) && !questions.length) return;
	const unread = (session.seen ?? 0) < newsAt(session, now);
	const since = (at: number) => (session.done ?? 0) < at, stays = news?.asks || news?.error ? UNANSWERED_STAYS : READ_STAYS;
	const open = !!news && (session.written?.last ?? 0) <= news.at && since(news.at) && (unread || now - session.seen! < stays);
	const asked = questions.length ? Math.min(...questions.map(item => item.asked ?? 0)) : undefined;
	const item = (place: InboxPlace, at: number): InboxItem<View> => ({ session, place, at, unread, questions });
	// One whose process didn't start, or whose sign-in is refused, can do nothing until he has seen to it.
	const stopped = session.signIn && !working(session, now) ? session.signIn.at : session.state === "failed" ? news?.at ?? session.created : 0;
	const needs = asked ?? (since(stopped) ? stopped : open && (news.error || news.asks) ? news.at : undefined);
	const put = session.snoozed && session.snoozed.until > now ? session.snoozed : undefined;
	if (needs !== undefined) return item(put && needs <= put.at ? "snoozed" : "needs", needs);
	if (working(session, now)) return item("working", session.snapshot?.doing?.since ?? news?.at ?? now);
	if (open) return item(put ? "snoozed" : "finished", news.at);
	if (news && session.done && session.done >= news.at && new Date(session.done).toDateString() === new Date(now).toDateString()) return item("done", session.done);
	if (session.wakes || session.watching) return item("waiting", session.wakes ?? news?.at ?? session.created);
}
const ORDER: Record<InboxPlace, (a: InboxItem, b: InboxItem) => number> = {
	// An agent's question holds it up, or waits in the middle of its work; what a last answer asks holds nothing up.
	needs: (a, b) => Number(b.questions.length > 0) - Number(a.questions.length > 0) || b.at - a.at,
	finished: (a, b) => b.at - a.at,
	working: (a, b) => a.at - b.at,
	snoozed: (a, b) => a.session.snoozed!.until - b.session.snoozed!.until,
	waiting: (a, b) => (a.session.wakes ?? Infinity) - (b.session.wakes ?? Infinity) || b.at - a.at,
	done: (a, b) => b.at - a.at,
};
export function inbox<View extends SessionView>(sessions: readonly View[], now = Date.now()): Record<InboxPlace, InboxItem<View>[]> {
	const places: Record<InboxPlace, InboxItem<View>[]> = { needs: [], finished: [], working: [], snoozed: [], waiting: [], done: [] };
	for (const session of sessions) { const item = inboxItem(session, now); if (item) places[item.place].push(item); }
	for (const place of Object.keys(places) as InboxPlace[]) places[place].sort(ORDER[place]);
	return places;
}
/** How many wait for him: everything that needs an answer, and answers he hasn't read. */
export const waitingCount = (places: Record<InboxPlace, InboxItem[]>): number => places.needs.length + places.finished.filter(item => item.unread).length;
