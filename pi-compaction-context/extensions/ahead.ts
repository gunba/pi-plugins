import { DEFAULT_COMPACTION_SETTINGS, buildSessionProjection, calculateContextTokens, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionProjection } from "@earendil-works/pi-coding-agent";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { cacheBlocker, keptEntry, summarizeFromCache, summaryRequest, type SentRequest } from "./summary.ts";

/**
 * A summary takes about 100 seconds to write (150 at the 90th percentile), and the conversation waited for it at every
 * compaction. It is written instead while the conversation is still this many tokens short of compacting, from the
 * request just sent, whose cache is warm, and held until compaction is due. In two weeks of conversations 95% added
 * less than 36,000 tokens in 150 seconds.
 */
export const AHEAD_TOKENS = 40_000;

/**
 * The largest share of the compaction threshold that the messages after a held summary may take. They are kept as
 * they are, so a held summary followed by more than this is set aside, as the conversation would soon compact again.
 */
const KEPT_SHARE = 0.4;

type Summary = { summary: string; usage: Usage };
type Held = { model: string; upTo: string; tokens: number; controller: AbortController; result: Promise<Summary | undefined> };
type Thinking = ReturnType<ExtensionAPI["getThinkingLevel"]>;

/** The context size at which Pi compacts the conversation, as Pi works it out; undefined when it doesn't compact. */
export function compactionThreshold(pi: ExtensionAPI, model: Model<Api>): number | undefined {
  const compaction = pi.getSettings?.().compaction;
  if (compaction?.enabled === false || model.contextWindow <= 0) return undefined;
  const reserve = compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens ?? compaction?.reserveTokens
    ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens;
  return model.contextWindow - reserve;
}

/**
 * Summaries written ahead of compaction, one per conversation. A summary is started after a turn once the context is
 * within AHEAD_TOKENS of the threshold, only when the turn's own request can carry it (see cacheBlocker), and covers
 * the conversation up to the end of that turn. take() hands it to the compaction with where the messages after it start,
 * waiting for one still being written. It is dropped when the model changes or the conversation compacts or closes.
 */
export function summariesAhead(pi: ExtensionAPI, sent: ReadonlyMap<string, SentRequest>) {
  const held = new Map<string, Held>();
  const drop = (id: string) => { held.get(id)?.controller.abort(); held.delete(id); };
  const sessionOf = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId();

  pi.on("turn_end", (event, ctx) => {
    const id = sessionOf(ctx), model = ctx.model, request = sent.get(id), reply = event.message;
    if (held.has(id) || !model || model.provider === "openai-codex" || !request || reply.role !== "assistant" || reply.stopReason === "error") return;
    // The reply's own usage, as Pi measures the context for compaction; getContextUsage() ran low after a compaction.
    const threshold = compactionThreshold(pi, model), tokens = calculateContextTokens(reply.usage);
    // Above the threshold Pi compacts now, and its compaction writes the summary as before.
    if (threshold === undefined || !tokens || tokens < threshold - AHEAD_TOKENS || tokens > threshold) return;
    const branch = ctx.sessionManager.getBranch(), upTo = ctx.sessionManager.getLeafId();
    if (!upTo || cacheBlocker({ reason: "threshold", branchEntries: branch }, model, request)) return;
    const order = new Map(branch.map((entry, index) => [entry.id, index]));
    const leaf = order.get(request.leaf!)!;
    const after = buildSessionProjection(branch).entries.filter(entry => (order.get(entry.sourceEntry.id) ?? -1) > leaf).flatMap(entry => entry.messages);
    const controller = new AbortController(), thinking: Thinking = ctx.thinkingLevel ?? pi.getThinkingLevel();
    const result = summarizeFromCache(pi, ctx, model, request, after, summaryRequest(), thinking, controller.signal)
      .then(({ summary, usage }) => ({ summary, usage }), () => undefined);
    // A failed summary is not tried again here: the compaction writes its own.
    held.set(id, { model: `${model.provider}/${model.id}`, upTo, tokens, controller, result });
  });
  pi.on("model_select", (_event, ctx) => drop(sessionOf(ctx)));
  pi.on("session_compact", (_event, ctx) => drop(sessionOf(ctx)));
  pi.on("session_shutdown", (_event, ctx) => drop(sessionOf(ctx)));

  /**
   * The held summary for this compaction and the projected entry its kept messages start from, or undefined when there
   * is none it can use: the user gave instructions for this summary, the model changed, the summary's last entry is
   * no longer on the branch, or too much came after it.
   */
  async function take(ctx: ExtensionContext, model: Model<Api>, event: SessionBeforeCompactEvent, projection: SessionProjection) {
    const ahead = held.get(sessionOf(ctx)), threshold = compactionThreshold(pi, model);
    if (!ahead || event.customInstructions?.trim() || ahead.model !== `${model.provider}/${model.id}` || threshold === undefined) return undefined;
    const order = new Map(event.branchEntries.map((entry, index) => [entry.id, index]));
    const at = order.get(ahead.upTo);
    if (at === undefined || event.preparation.tokensBefore - ahead.tokens > KEPT_SHARE * threshold) return undefined;
    event.signal.throwIfAborted();
    const aborted = new Promise<undefined>(resolve => event.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    const done = await Promise.race([ahead.result, aborted]);
    event.signal.throwIfAborted();
    if (!done) return undefined;
    // The first entry after the summary's that a summary can precede: any but a tool result.
    const kept = projection.entries.findIndex(entry => (order.get(entry.sourceEntry.id) ?? -1) > at
      && entry.messages[0] !== undefined && entry.messages[0].role !== "toolResult");
    return { ...done, kept: kept >= 0 ? kept : keptEntry(projection) };
  }
  return { take };
}

export type SummariesAhead = ReturnType<typeof summariesAhead>;
