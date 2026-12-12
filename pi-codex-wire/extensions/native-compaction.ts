import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isContextOverflow, type AssistantMessage, type Context, type Provider } from "@earendil-works/pi-ai";
import { SettingsManager, convertToLlm, type AgentSession, type ExtensionAPI, type ExtensionContext, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { CHECKPOINT_CAPTION, assertCheckpointContext, carrier, checkpointMessages, checkpointUsage, compactionRange, projectCheckpoints, type Checkpoint } from "./checkpoint.ts";
import { CHECKPOINT, entryCheckpoint } from "./checkpoint-state.ts";
import { restorePrunedSession } from "../../pi-session-memory/extensions/session-memory.ts";
import { compactionHeld, compactionKey, recordCompactionFailure, retryCompaction } from "../../pi-context-window/compaction.ts";
import { sentMessages } from "../../pi-output-budget/extensions/sent-messages.ts";

type AgentMessage = AgentSession["messages"][number];
type Settings = Pick<SettingsManager, "getRetrySettings" | "getProviderRetrySettings" | "getHttpIdleTimeoutMs">;
export interface CompactOperation {
	ctx: ExtensionContext;
	context: Context;
	/** When the first message Pi keeps after the compaction was written: user messages from then on stay where they are. */
	keptFrom?: number;
	signal: AbortSignal;
	reason: "manual" | "threshold" | "overflow";
	thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
	timeoutMs: number;
}
type Compactor = (operation: CompactOperation) => Promise<Checkpoint>;
const stateKey = Symbol.for("pi.codex-wire.checkpoints.v2");
type State = { compactors: WeakMap<object, Compactor>; sources: Map<string, () => ProjectedSessionEntry[]> };
const shared = globalThis as typeof globalThis & { [stateKey]?: State };
// Pi loads extension entrypoints independently. Child and parent loaders must share ownership.
const { compactors, sources } = shared[stateKey] ??= { compactors: new WeakMap(), sources: new Map() };

export function registerCompactor(provider: object, compactor: Compactor): void { compactors.set(provider, compactor); }
export function inheritCompactor(source: object | undefined, target: object): void {
	const compactor = source && compactors.get(source);
	if (compactor) compactors.set(target, compactor);
}
export function guardCheckpointContext(context: Context, provider: string, sessionId: string): void {
	assertCheckpointContext(context, provider, sources.get(sessionId)?.());
}

/**
 * Compact messages in one request or, when they are too large for the model, compact the older half first and
 * carry its checkpoint into a request with the newer half. A conversation pushed past the model's input limit
 * can then still be compacted, rather than failing on every attempt and staying stuck.
 */
export async function compactFitting(compact: (messages: AgentMessage[]) => Promise<Checkpoint>, messages: AgentMessage[],
	signal: AbortSignal, depth = 0): Promise<Checkpoint> {
	try { return await compact(messages); }
	catch (error) {
		signal.throwIfAborted();
		const errorMessage = error instanceof Error ? error.message : String(error);
		if (depth >= 6 || !isContextOverflow({ stopReason: "error", errorMessage } as AssistantMessage)) throw error;
		const split = splitPoint(messages);
		if (split === undefined) throw error;
		const older = await compactFitting(compact, messages.slice(0, split), signal, depth + 1);
		return compactFitting(compact, [carrier(older, messages[split - 1]!.timestamp) as AgentMessage, ...messages.slice(split)], signal, depth + 1);
	}
}
/** The cut nearest half the size that keeps every tool call with its result: just before a user or assistant message. */
function splitPoint(messages: AgentMessage[]): number | undefined {
	const sizes = messages.map(message => JSON.stringify(message)?.length ?? 0), half = sizes.reduce((sum, size) => sum + size, 0) / 2;
	let best: number | undefined, distance = Infinity, before = sizes[0] ?? 0;
	for (let index = 1; index < messages.length; before += sizes[index++]!) {
		if (messages[index]!.role !== "user" && messages[index]!.role !== "assistant") continue;
		if (Math.abs(before - half) < distance) { best = index; distance = Math.abs(before - half); }
	}
	return best;
}

export { retryCompaction };

async function checkpointSummary(ctx: ExtensionContext, settings: Settings, signal: AbortSignal, instruction: string,
	thinking: CompactOperation["thinking"]): Promise<{ summary: string; usage: AssistantMessage["usage"] }> {
	const providerSettings = settings.getProviderRetrySettings(), timeout = providerSettings.timeoutMs ?? settings.getHttpIdleTimeoutMs();
	const context: Context = { systemPrompt: ctx.getSystemPrompt(),
		messages: [...convertToLlm(sentMessages(checkpointMessages(ctx.sessionManager.buildSessionProjection().entries), ctx.sessionManager.getBranch(), ctx.model)),
			{ role: "user", content: instruction, timestamp: Date.now() }] };
	const sessionId = randomUUID();
	const response = await retryCompaction(async () => {
		const result = await ctx.modelRegistry.complete(ctx.model!, context, {
			signal, sessionId, cacheRetention: "none", toolChoice: "none", timeoutMs: timeout === 0 ? 2_147_483_647 : timeout,
			...providerSettings, ...(thinking !== "off" ? { reasoningEffort: thinking } : {}),
		});
		signal.throwIfAborted();
		const toolCall = result.content.some(part => part.type === "toolCall");
		if (result.stopReason !== "stop" || toolCall) throw new Error(result.errorMessage
			?? `Context summary did not complete (stop reason: ${result.stopReason}${toolCall ? "; returned a tool call" : ""}).`);
		return result;
	}, settings.getRetrySettings(), signal,
		(attempt, maximum, ms) => ctx.ui.notify(`Retrying context summary ${attempt}/${maximum} in ${ms}ms.`, "warning"));
	const summary = response.content.filter(part => part.type === "text").map(part => part.text).join("");
	if (!summary.trim()) throw new Error("Codex returned an empty context summary.");
	return { summary, usage: response.usage };
}

/** Shared by the top-level extension and SDK children; it never edits the Pi runtime. */
export default function nativeCompaction(pi: ExtensionAPI, suppliedSettings?: Settings): void {
	const guards = new Map<string, { original: Provider; installed: Provider }>();
	let registeredSession: string | undefined;
	const guardSelected = (ctx: ExtensionContext) => {
		if (!ctx.model || ctx.model.provider === "openai-codex" || guards.has(ctx.model.provider)) return;
		if (!ctx.sessionManager.buildSessionProjection().entries.some(entry => entry.messages.length && entryCheckpoint(entry.sourceEntry) !== undefined)) return;
		const original = ctx.modelRegistry.getProvider(ctx.model.provider);
		if (!original) return;
		const installed: Provider = { ...original,
			stream: (model, context, options) => {
				guardCheckpointContext(context, model.provider, options?.sessionId ?? ctx.sessionManager.getSessionId());
				return original.stream(model, context, options);
			},
			streamSimple: (model, context, options) => {
				guardCheckpointContext(context, model.provider, options?.sessionId ?? ctx.sessionManager.getSessionId());
				return original.streamSimple(model, context, options);
			},
		};
		pi.registerProvider(installed);
		guards.set(original.id, { original, installed });
	};
	pi.on("session_start", (_event, ctx) => {
		registeredSession = ctx.sessionManager.getSessionId();
		sources.set(registeredSession, () => ctx.sessionManager.buildSessionProjection().entries);
		guardSelected(ctx);
	});
	pi.on("model_select", (_event, ctx) => { guardSelected(ctx); });
	// In context_with_system: a context handler that changes messages makes Pi fold every system message into the first,
	// which would rewrite the opening on each later tool or prompt change. The summary is replaced in place, and Pi
	// already opens a compacted window with the system message the compaction recorded.
	pi.on("context_with_system", (event, ctx) => ({ messages: projectCheckpoints(event.messages as AgentMessage[], ctx.sessionManager.getBranch()) as typeof event.messages }));
	pi.on("session_shutdown", (_event, ctx) => {
		hiddenTools.delete(ctx.sessionManager.getSessionId());
		if (registeredSession) sources.delete(registeredSession);
		for (const { original, installed } of guards.values()) {
			if (ctx.modelRegistry.getProvider(original.id) === installed) pi.registerProvider(original);
		}
		guards.clear();
	});
	const settingsFor = (ctx: ExtensionContext): Settings => {
		if (suppliedSettings) return suppliedSettings;
		const settings = SettingsManager.create(ctx.cwd,
			process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), { projectTrusted: ctx.isProjectTrusted() });
		if (settings.drainErrors().length) throw new Error("Cannot read the configured compaction retry and timeout settings.");
		return settings;
	};
	// The hidden declarations as of each session's last run: Pi tells extensions of them only when a run starts.
	const hiddenTools = new Map<string, Set<string>>();
	pi.on("before_agent_start", (event, ctx) => { hiddenTools.set(ctx.sessionManager.getSessionId(), new Set(event.systemPromptOptions?.hiddenTools)); });
	pi.on("session_before_compact", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		const key = compactionKey(ctx.model, event.preparation.settings, ctx.thinkingLevel ?? pi.getThinkingLevel());
		// Pi catches hook errors. Explicit cancellation prevents an unintended prose fallback; the recorded
		// failure gives the reason to the transcript and to whoever asked for the compaction.
		const fail = (message: string) => {
			recordCompactionFailure(sessionId, key, message);
			ctx.ui.notify(message, "error");
			return { cancel: true };
		};
		try {
			const model = ctx.model;
			const endpoint = model?.provider === "openai-codex" ? new URL(model.baseUrl) : undefined;
			const codex = model?.provider === "openai-codex" && endpoint?.protocol === "https:" && endpoint.hostname === "chatgpt.com";
			if (!codex && !ctx.sessionManager.buildSessionProjection().entries.some(entry => entry.messages.length && entryCheckpoint(entry.sourceEntry) !== undefined)) return;
			// A compaction that failed is not repeated automatically until something it depends on changes.
			if (event.reason !== "manual" && compactionHeld(sessionId, key)) return { cancel: true };
			if (!model || !codex) return fail("This checkpoint requires a Codex model for compaction.");
			const provider = ctx.modelRegistry.getRegisteredNativeProvider(model.provider);
			const compact = provider && compactors.get(provider);
			if (!compact) throw new Error("Native Codex compaction is unavailable in this session.");
			const settings = settingsFor(ctx);
			const { entries, kept } = compactionRange(event.branchEntries, event.preparation.firstKeptEntryId);
			// A recorded prompt or tool change carries no time of its own.
			const keptFrom = checkpointMessages(entries.slice(kept)).find(message => message.role !== "system")?.timestamp || undefined;
			const active = new Set(pi.getActiveTools());
			const custom = event.customInstructions ? `Compaction instructions:\n${event.customInstructions}` : "";
			const tools = pi.getAllTools().filter(tool => active.has(tool.name));
			const timeout = settings.getProviderRetrySettings().timeoutMs ?? settings.getHttpIdleTimeoutMs();
			// The conversation's own system messages declare its prompt and tools, as in its requests (compactInput).
			// Messages that begin without them (a conversation that recorded none, or the newer half of one compacted in
			// two parts) get the current prompt and tools.
			const context = (messages: AgentMessage[]): Context => {
				const converted = convertToLlm(sentMessages(messages, event.branchEntries, model));
				if (converted[0]?.role !== "system") return { systemPrompt: ctx.getSystemPrompt() + (custom ? `\n\n${custom}` : ""), messages: converted, tools };
				// Pi leaves the declarations a tool such as codemode hides out of every request, though the conversation
				// records them. A request that named them would differ from the conversation's own from its first item.
				const hidden = hiddenTools.get(sessionId);
				const declared = !hidden?.size ? converted : converted.map(message => {
					if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
					const { toolsAdded, toolsRemoved, ...rest } = message;
					const added = toolsAdded?.filter(tool => !hidden.has(tool.name)) ?? [], removed = toolsRemoved?.filter(tool => !hidden.has(tool.name)) ?? [];
					return { ...rest, ...(added.length ? { toolsAdded: added } : {}), ...(removed.length ? { toolsRemoved: removed } : {}) };
				});
				return { messages: custom ? [...declared, { role: "system", content: custom, timestamp: Date.now() }] : declared };
			};
			const once = (messages: AgentMessage[]) => retryCompaction(() => compact({ ctx, context: context(messages), keptFrom,
				signal: event.signal, reason: event.reason, thinking: ctx.thinkingLevel ?? pi.getThinkingLevel(), timeoutMs: timeout === 0 ? 2_147_483_647 : timeout }),
				settings.getRetrySettings(), event.signal,
				(attempt, maximum, ms) => ctx.ui.notify(`Retrying Codex compaction ${attempt}/${maximum} in ${ms}ms.`, "warning"));
			const checkpoint = await compactFitting(once, checkpointMessages(entries), event.signal);
			event.signal.throwIfAborted();
			return { compaction: { summary: `${CHECKPOINT_CAPTION}\nCheckpoint: ${randomUUID()}`, details: { [CHECKPOINT]: checkpoint }, usage: checkpointUsage(checkpoint, model),
				firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
		} catch (error) {
			if (event.signal.aborted) return { cancel: true };
			return fail(error instanceof Error ? error.message : "Codex compaction failed.");
		}
	});
	pi.on("session_before_tree", async (event, ctx) => {
		if (!event.preparation.userWantsSummary) return;
		try {
			restorePrunedSession(ctx.sessionManager);
			if (!event.preparation.entriesToSummarize.some(entry => entryCheckpoint(entry) !== undefined)) return;
			if (ctx.model?.provider !== "openai-codex") throw new Error("Select a Codex model to summarize a branch containing a Codex checkpoint.");
			const settings = settingsFor(ctx);
			const instruction = event.preparation.replaceInstructions && event.preparation.customInstructions
				? event.preparation.customInstructions
				: "Summarize the conversation branch being left for a return to another branch. Preserve the user's objective, constraints, completed work, open questions and concrete next steps."
					+ (event.preparation.customInstructions ? `\n\nAdditional focus:\n${event.preparation.customInstructions}` : "");
			return { summary: await checkpointSummary(ctx, settings, event.signal, instruction, ctx.thinkingLevel ?? pi.getThinkingLevel()) };
		} catch (error) {
			if (!event.signal.aborted) ctx.ui.notify(error instanceof Error ? error.message : "Branch summary failed.", "error");
			return { cancel: true };
		}
	});
}
