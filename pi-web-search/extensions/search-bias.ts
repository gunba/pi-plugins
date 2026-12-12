import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { callDescription } from "../../pi-ui/tool-descriptions.ts";
import { pickClassifier } from "../../pi-watch/common.ts";
import type { WebDetails } from "./web-search.ts";

/**
 * Agents often put the answer they expect into a search ("ATO car limit 2025-26 $69,674" to find the car limit, "addon
 * jpg texture works" to learn whether it does), and the pages that come back agree with it whether or not it is right.
 * A classifier judges each web_search, and each web_fetch that picks excerpts by a goal, from the purpose the agent
 * stated for the call and the search text alone, while the search runs. When it finds the search builds in its
 * answer, a note goes before the results; the call and its results are otherwise unchanged. Programs' calls get the
 * note through details.notice, which pi-tools adds to the program's result.
 *
 * The questions and the cutoff were tuned on 400 searches and page reads from Jordan's conversations, 47 of them
 * biased: averaged, they flagged 19 of the 47 and 3 of the other 353. Rewording either question needs them scored again.
 */
const QUESTIONS: ClassifierContext["questions"] = {
	answer: { type: "bool", instructions: "An AI agent stated the purpose of a web search, then wrote the search. Work out what the purpose is trying to find out or check. Does the search text already contain a particular answer to that (a number, value, date, source, cause, option or yes/no outcome the agent expects), or ask only for pages that support one answer, so the results would tend to echo the expectation instead of testing it? Names, IDs, versions, file names, error messages and quoted titles that only identify what the purpose is about don't count.",
		criteria: { true: "Yes: the search contains or favours an expected answer to what it is meant to find out.", false: "No: the search asks for the thing itself, its source or data, and could come out either way." } },
	guess: { type: "bool", instructions: "Here is the purpose an AI agent gave for a web search, and the search it wrote. Does the search contain a guess at its own answer, so that pages agreeing with the guess would rank first even if the guess were wrong? Answer yes when the queries or goal contain a guessed value, outcome, source or option, or ask only for confirmation of one side. Identifiers that just name the subject (item names, IDs, versions, error text, titles) are not guesses.",
		criteria: { true: "The search contains a guess at its own answer, so pages agreeing with it would rank first.", false: "The search is neutral about its answer: it would surface the right answer whatever it is." } },
};
const CUTOFF = 0.75;
/** How long a result waits for a judgement still pending when the search ends; Jev answers in under a second. */
const WAIT_MS = 2_000;
/** A judgement is abandoned after this, so a stalled request can't hold up a helper's or conversation's shutdown. */
const CLASSIFY_TIMEOUT_MS = 10_000;

export const SEARCH_NOTE = "Desk check: this search may build in the answer it is looking for (an expected value, option, fact or side of the question), so pages that agree will rank first whether or not that answer is right. Before relying on these results for that point, search again without the expected answer. The check is automatic and can be wrong; if the search is neutral, carry on.";
export const FETCH_NOTE = "Desk check: this read's goal may build in the answer it is looking for, so the excerpts were chosen to agree with it. Before relying on them for that point, read the page with a neutral goal or in full. The check is automatic and can be wrong; if the goal is neutral, carry on.";

/**
 * The classifier's input: the call's stated purpose and its search text, never the conversation. A page read in full
 * has no excerpts for a goal to pick, so it isn't judged.
 */
export function biasState(tool: string, input: Record<string, unknown>): ClassifierContext["state"] | undefined {
	const purpose = callDescription(input), goal = typeof input.goal === "string" ? input.goal.trim() : "";
	if (!purpose || !goal) return undefined;
	if (tool === "web_fetch") return input.full === true ? undefined : { stated_purpose: purpose, page_read_goal: goal, note: "The goal picks which excerpts of the page come back." };
	const queries = Array.isArray(input.queries) ? input.queries.filter((query): query is string => typeof query === "string") : [];
	return tool === "web_search" && queries.length ? { stated_purpose: purpose, search_goal: goal, search_queries: queries } : undefined;
}

/** Whether the judgement finds the search builds in its answer; a classifier that didn't finish counts as no. */
export function biased(result: ClassifierResult): boolean {
	if (result.stopReason !== "stop") return false;
	const { answer, guess } = result.answers;
	return answer?.type === "bool" && guess?.type === "bool" && (answer.probability + guess.probability) / 2 >= CUTOFF;
}

async function judge(tool: string, state: ClassifierContext["state"], ctx: ExtensionContext, signal: AbortSignal): Promise<string | undefined> {
	const model = pickClassifier(await ctx.modelRegistry.getAvailableOfType("classifier"));
	if (!model || signal.aborted) return undefined;
	const result = await ctx.modelRegistry.classify(model, { state, questions: QUESTIONS }, { signal, timeoutMs: CLASSIFY_TIMEOUT_MS, maxRetries: 0 });
	return biased(result) ? tool === "web_fetch" ? FETCH_NOTE : SEARCH_NOTE : undefined;
}

type Judgement = { note: Promise<string | undefined>; stop: AbortController };

export default function searchBias(pi: ExtensionAPI): void {
	// Judgements by tool call ID, started when the call is made so they run alongside the search. A call another
	// extension blocks never reaches tool_result, so past a few dozen the oldest are stopped and dropped.
	const pending = new Map<string, Judgement>();
	const drop = (id: string) => { pending.get(id)?.stop.abort(); pending.delete(id); };
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "web_search" && event.toolName !== "web_fetch") return;
		const state = biasState(event.toolName, event.input as Record<string, unknown>);
		if (!state) return;
		const stop = new AbortController();
		pending.set(event.toolCallId, { stop, note: judge(event.toolName, state, ctx, stop.signal).catch(() => undefined) });
		for (const id of pending.keys()) { if (pending.size <= 50) break; drop(id); }
	});
	pi.on("session_shutdown", () => { for (const id of [...pending.keys()]) drop(id); });
	pi.on("tool_result", async (event, ctx) => {
		const judgement = pending.get(event.toolCallId);
		if (!judgement) return undefined;
		pending.delete(event.toolCallId);
		// Only results that hold pages picked for the search's text can be skewed by it: none for a failed call, one
		// that found nothing, or pages read whole from this computer.
		const details = event.details as WebDetails | undefined;
		if (event.isError || ctx.signal?.aborted || !(event.toolName === "web_fetch" ? details?.excerpted : details?.results?.length)) {
			judgement.stop.abort();
			return undefined;
		}
		let timer: Parameters<typeof clearTimeout>[0], stopped: (() => void) | undefined;
		const note = await Promise.race([judgement.note, new Promise<undefined>(resolve => {
			timer = setTimeout(resolve, WAIT_MS);
			stopped = () => resolve(undefined);
			ctx.signal?.addEventListener("abort", stopped, { once: true });
		})]);
		clearTimeout(timer);
		if (stopped) ctx.signal?.removeEventListener("abort", stopped);
		judgement.stop.abort();
		if (!note) return undefined;
		return { content: [{ type: "text" as const, text: note }, ...event.content], structuredContent: event.structuredContent,
			details: { ...(details && typeof details === "object" ? details : {}), notice: note } };
	});
}
