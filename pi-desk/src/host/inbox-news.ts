import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { WatchSpec } from "../../../pi-watch/common.ts";
import { limitWait } from "../../../pi-codex-wire/extensions/limit-wait.ts";
import { workBlockers } from "../shared/attention.ts";
import { clip, excerpt, needed, sentencesOf, withoutOffers, type News } from "../shared/inbox.ts";
import type { SessionView } from "../shared/protocol.ts";
import { lastReply } from "./phone-notices.ts";
import { failedSignIn } from "./sign-ins.ts";

/** A wake this near belongs to the work at hand, and so does a check that runs this often (seconds). */
const NEAR = 60 * 60_000, OFTEN = 10 * 60;
/**
 * Whether one of its watches will bring the agent back to what it was doing: a command it waits for, a frequent check,
 * or a time within the hour. Others stand for weeks beside finished work: a daily wake, a check kept on for good.
 */
const backSoon = (watches: readonly WatchSpec[], now: number) => watches.some(watch => watch.mode === "time" ? watch.at! - now < NEAR
	: !watch.keep && (watch.mode !== "change" || watch.every! < OFTEN));

/**
 * On 312 of Jordan's agents' last answers (2 January 2027), sorted by Claude Opus 5.6, Jev above 0.7 found 99 of the 112
 * that asked him for something, and took 10 of 168 that only reported for one; the words (excerpt) found 64 and took 5.
 * It chose Claude's sentence for 85 of the 112, and mostly another request in the same answer for the others.
 */
const ASKS_ABOVE = 0.7, BEGINNING = 300, END = 1300;
const question = (reply: string, sentences: readonly string[]): ClassifierContext => ({
	state: { message: reply.length > BEGINNING + END ? `${reply.slice(0, BEGINNING)}\n[…]\n${reply.slice(-END)}` : reply },
	questions: { waits: { type: "bool", instructions: "An AI agent wrote this final message to its user and stopped. Does the agent now need something from him: an answer to a question, a decision, an approval, or an action that only he can take?",
		criteria: { true: "It asks him a question, leaves a decision or approval to him, or needs him to do something (restart, sign in, test, send, plug in, press, tell it when) before its work is finished or can go on",
			false: "It only reports a result, an answer or a state, or only offers something more that he may ignore" } },
		...(sentences.length > 1 ? { which: { type: "choice" as const, instructions: "These are sentences of the message, in order. Which one most directly asks the user for something: an answer, a decision, an approval or an action of his?",
			criteria: Object.fromEntries(sentences.map((sentence, index) => [`s${index}`, sentence])) } } : {}) },
});
/**
 * Whether a classifier may read the agents' answers on this computer: {"classifier": true} in Desk's data folder, in
 * inbox.json. It sends them to its provider, so it is off unless chosen.
 */
function mayClassify(directory: string): boolean {
	const file = join(directory, "inbox.json");
	try { return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).classifier === true; } catch { return false; }
}

/** Answers older than this, from before Desk kept them, are left where they are. */
const RECENT = 7 * 24 * 60 * 60_000;
interface Around { directory: string; /** When the turn ended; absent for one that ended before Desk kept this. */ at?: number; watches: readonly WatchSpec[]; classify(context: ClassifierContext): Promise<ClassifierResult | undefined> }
/**
 * What the agent said as its turn ended, when that is for the user: it answers a message of his or goes on with what he
 * asked for, asks him for something, failed, or has nothing left to wake it.
 */
export async function newsOf(view: SessionView, around: Around): Promise<News | undefined> {
	const reply = await lastReply(view.snapshot?.file ?? view.file).catch(() => undefined), said = (reply?.error ?? reply?.text ?? "").trim();
	// A refused sign-in has a mark of its own (SessionView.signIn), and after a usage limit the agent goes on by itself.
	if (!reply || !said || reply.aborted || reply.error && (failedSignIn(reply.error, reply.provider) || limitWait(reply.error, []))) return;
	const now = Date.now(), at = around.at ?? reply.at ?? 0;
	if (now - at > RECENT) return;
	const back = workBlockers(view.snapshot?.queue, view.ui?.views ?? []).length > 0 || backSoon(around.watches, now);
	let shown: ReturnType<typeof excerpt> = reply.error ? { text: clip(said.replace(/\s+/g, " "), 420) } : excerpt(said);
	// One that lists what it needs from him under "Needs you" has said it itself.
	if (!reply.error && !needed(said) && mayClassify(around.directory)) {
		const sentences = sentencesOf(said), { waits, which } = (await around.classify(question(withoutOffers(said).trim(), sentences)).catch(() => undefined))?.answers ?? {};
		if (waits?.type === "bool") shown = excerpt(said, waits.probability <= ASKS_ABOVE ? -1 : which?.type === "choice" ? Number(which.choice.slice(1)) : sentences.length - 1);
	}
	const before = view.news, answers = (view.written?.last ?? 0) > (before?.at ?? 0), stands = !back && (view.watching || view.wakes || around.watches.length > 0);
	// What another agent or a standing watch woke it for isn't, unless it goes on from work it had said was unfinished, or from an error.
	if (!answers && !before?.back && !before?.error && !shown.asks && !reply.error && (back || stands)) return;
	return { at, ...shown, ...(reply.error ? { error: true as const } : {}), ...(back ? { back: true as const } : {}) };
}
