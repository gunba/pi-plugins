import { calculateContextTokens, estimateTokens, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compactionThreshold } from "./ahead.ts";
import { contextNote } from "./context-note.ts";

/**
 * No count is given once fewer than this are left before the summary, which is about when it starts being written
 * (AHEAD_TOKENS). Counted down to zero, models put work off until the summary: replayed 24 times each from the last step
 * before three turns that had left a release or a test unfinished with 1,000 or 2,000 tokens showing, Opus 5.6 saved
 * notes, set a timer or ended its turn in 67 of 72, and nothing brought it back when it ended. Without a count it went on
 * with the work in 71 of 72 (December 2026).
 */
const COUNTED_TO = 40_000;

const SUMMARISED = `Your tool results end with how many tokens are left before this conversation is summarised automatically, until about ${COUNTED_TO.toLocaleString("en-US")} are. Go by the newest number, not by your own sense of how full the context is; one kept from before a summary no longer holds. `
  + "The summary then comes by itself, between two of your steps, and you go straight on with the same plan, files and watches. "
  + "It needs nothing from you: never stop early, end your turn, hand work back, take smaller steps, or skip steps or checks because of the number.";
const UNSUMMARISED = "Your tool results end with how many tokens are left in this conversation's context. Go by that number, not by your own sense of how full the context is. "
  + "Automatic summaries are off here, so the work has to fit in what is left.";

/**
 * The context size once this result is added, as Pi works it out to decide when to compact: the provider's count for the
 * reply that made the call, and an estimate of what came after it. The estimate can be well under for a long result (9,000
 * tokens for 21,600); the next reply's count puts it right.
 */
function contextTokens(ctx: ExtensionContext, result: Parameters<typeof estimateTokens>[0]): number | undefined {
  const session = ctx.sessionManager;
  let added = estimateTokens(result);
  for (let entry = session.getLeafEntry(); entry; entry = entry.parentId ? session.getEntry(entry.parentId) : undefined) {
    if (entry.type === "compaction") return undefined;
    if (entry.type !== "message") continue;
    if (entry.message.role !== "assistant") { added += estimateTokens(entry.message); continue; }
    const tokens = calculateContextTokens(entry.message.usage);
    return tokens ? tokens + added : undefined;
  }
  return undefined;
}

/**
 * Tells the model how much context it has left after each step. Claude Opus 5.6 scored 95.4% instead of 78.6% on a long
 * coding benchmark when its harness showed this, and Sonnet 5.6 92.6% instead of 80.5% (their system card, section
 * 8.10.1, December 2026); models left to guess also stop work, saying they are out of context, with half of it free.
 * Anthropic's API tells only Sonnet 4.5 and Haiku 4.5.
 */
export function contextLeft(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event, ctx) => {
    if (!ctx.model || ctx.model.contextWindow <= 0) return;
    event.systemPromptOptions.sections.context_left = compactionThreshold(pi, ctx.model) === undefined ? UNSUMMARISED : SUMMARISED;
  });
  // Part of the new result, and never changed afterwards: Claude drops its reasoning after an earlier message that
  // changed, and the prompt cache ends there.
  pi.on("tool_result", (event, ctx) => {
    const model = ctx.model;
    // A call from a codemode program returns to the program, not to the model.
    if (event.parentToolCallId || !model || model.contextWindow <= 0) return;
    const tokens = contextTokens(ctx, { role: "toolResult", toolCallId: event.toolCallId, toolName: event.toolName, content: event.content, isError: event.isError, timestamp: 0 });
    if (tokens === undefined) return;
    const threshold = compactionThreshold(pi, model), left = (threshold ?? model.contextWindow) - tokens;
    if (threshold !== undefined && left < COUNTED_TO) return;
    return { content: [...event.content, { type: "text" as const, text: contextNote(left, threshold !== undefined) }],
      // Replacing the content alone would drop a result's structured form.
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}) };
  });
}
