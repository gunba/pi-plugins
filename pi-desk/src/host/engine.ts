import { realpathSync } from "node:fs";
import { createStructuredToolExtension, createStructuredSearchExtension } from "../../../pi-tools/index.ts";
import { PROGRAM_AGENT, RUN_PROGRAM, type ProgramAgent, type ProgramRun } from "../../../pi-tools/saved.ts";
import { PROGRAM_LIMIT_MS } from "../../../pi-watch/common.ts";
import { describeAgentTools, describeSessionTools } from "../../../pi-ui/tool-descriptions.ts";
import { operatorAvailability } from "./operator.ts";
import { randomUUID } from "node:crypto";
import { StaleGeneration } from "./worker-errors.ts";
import { compactionFailure, compactionHeld, compactionKey, measuredContextTokens } from "../../../pi-context-window/compaction-state.ts";
import { promptCacheState } from "../../../pi-context-window/prompt-cache.ts";
import { join } from "node:path";
import {
	createAgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createMcpExtension,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
	SessionManager,
	type SessionEntry,
	SettingsManager,
	type AgentSession,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type LoadExtensionsResult,
	type ProjectTrustContext,
	type ProjectTrustHandler,
} from "@earendil-works/pi-coding-agent";
import { DeskPresentation } from "./presentation.ts";
import { Transcript } from "./transcript.ts";
import { TranscriptFeed } from "./transcript-feed.ts";
import { recoverReference } from "./references.ts";
import type { ReferenceOrigin } from "../shared/references.ts";
import { installIntegrations } from "./integrations.ts";
import { Attachments, answerAttachments } from "./attachments.ts";
import { ArtifactStore } from "../../../pi-output-budget/extensions/artifacts.ts";
import { pageStateFile } from "../../../pi-show/extensions/page-state.ts";
import { readPageState, savePageState } from "./pages.ts";
import type { UiTranscriptSource, UiTranscriptHandle } from "../../../pi-ui/index.ts";
import { materializeSession } from "./session-storage.ts";
import { attachOwnership, releaseOwnership, SessionLease, sessionPath } from "../../../pi-session-ownership/lease.ts";
import { resumeLease } from "../../../pi-session-ownership/handoff.ts";
import type { SessionSnapshot, WorkerCommand, WorkerInit, WorkerMessage } from "../shared/protocol.ts";
import { asksInBackground, deskKeeps, workBlockers } from "../shared/attention.ts";
import { NOT_IDLE } from "../shared/controls.ts";
import { cacheMisses, reduceSessionUsage, SESSION_USAGE_CHANGED } from "../../../pi-session-usage/index.ts";
import { resourceSettings, runtimePin, stablePath } from "./runtime-resources.ts";
import { packageCopies } from "./package-updates.ts";
import { activateNewTools } from "./new-tools.ts";
import { sentMessageTexts } from "./sent-messages.ts";
import { openingMessage, sessionTitle } from "../shared/session-title.ts";
import { promptCommands } from "./prompt-commands.ts";
import { nativeBuiltins, nativeExecution, nativeModel, readNativeCommand, runNativeCommand } from "./native-commands.ts";
import { NativeContext } from "./context.ts";
import { toolInventory } from "./tool-inventory.ts";
import { resourceInventory } from "../../../pi-ui/resources.ts";
import { NativeQueueGuard } from "../../../pi-work-coordination/native-queue.ts";
import { sendQueuedNow, cancelQueued, queuedMessageIds, editQueued, combineSteering, sentWaiting } from "./native-queue-order.ts";
import { LearnMode } from "./learn.ts";
import { ServiceUsage } from "../../../pi-service-usage/index.ts";
import { trackServiceModels } from "../../../pi-service-usage/models.ts";
import { SessionArchive, withPayload } from "../../../pi-session-memory/extensions/archive.ts";
import { promptCommandName } from "../shared/prompt-commands.ts";
import { installHome } from "./home-extension.ts";
import { entryCheckpoint, readableContextStart } from "../../../pi-codex-wire/extensions/checkpoint-state.ts";
import { ANTIGRAVITY, OPENING_BYTES, REQUEST_ROOM, afterTurn, latestTurn, messageBytes, utf8Bytes } from "../../../pi-antigravity/opening.ts";
import { lazyMcpTransports } from "../../../pi-agents/lazy-mcp.ts";
import { currentProvider } from "../../../pi-agents/retired-providers.ts";
import { carryBudget, directUpgrade, modelRef, readPreferredModel, writePreferredModel } from "./model-upgrade.ts";
import { KEPT_MODEL_ENTRY, MODEL_UPGRADE_ENTRY, type ModelUpgrade } from "../shared/model-upgrades.ts";

/** The list of attached files Desk appends to a message (attachments.ts), and a file it names. */
const ATTACHED = "\n\nAttached files on the host:\n";
const ATTACHMENT_LINE = /^- ("(?:[^"\\]|\\.)*") \(\d+ bytes\): ("(?:[^"\\]|\\.)*")$/gm;
const ATTACHMENT_PATH = /[\\/]desk[\\/]attachments[\\/][a-f0-9]{64}[\\/][a-f0-9]{64}[\\/]attachment\.[a-z0-9]+$/i;
/** A waiting message as shown: its text without the file list, cut at 300 characters. */
export const queuePreview = (message: string) => {
	const at = message.lastIndexOf(ATTACHED), text = at < 0 ? message : message.slice(0, at);
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};
/** The files a waiting message's list names, which the app shows as thumbnails. */
export function queueAttachments(message: string): { name: string; path: string }[] {
	const at = message.lastIndexOf(ATTACHED);
	if (at < 0) return [];
	return [...message.slice(at + ATTACHED.length).matchAll(ATTACHMENT_LINE)].flatMap(match => {
		try {
			const name: unknown = JSON.parse(match[1]!), path: unknown = JSON.parse(match[2]!);
			return typeof name === "string" && typeof path === "string" && ATTACHMENT_PATH.test(path) ? [{ name, path }] : [];
		} catch { return []; }
	});
}
const modelContextCache = new WeakMap<SessionManager, { leaf: string | null; constraint: SessionSnapshot["modelSwitchConstraint"] }>();
function modelSwitchConstraint(session: AgentSession, fresh = false): SessionSnapshot["modelSwitchConstraint"] {
	const manager = session.sessionManager, leaf = manager.getLeafId(), cached = modelContextCache.get(manager);
	if (!fresh && cached?.leaf === leaf) return cached.constraint;
	const constraint = manager.buildSessionProjection().entries.some(entry => entry.messages.length && entryCheckpoint(entry.sourceEntry) !== undefined)
		? { provider: "openai-codex", reason: "This branch contains an encrypted Codex checkpoint. Use a Codex model, or open History to branch before the checkpoint." } : undefined;
	modelContextCache.set(manager, { leaf, constraint });
	return constraint;
}

/** What a model taking over from Codex reads in place of the encrypted checkpoint it can't. */
const handoffNote = (session: string) => "This conversation continues on a new model. Its earlier part was compacted by Codex into an encrypted "
	+ "checkpoint that other models can't read, so it isn't included; the messages after it follow. When you need something from "
	+ `before them, recall it with conversation_search (session "${session}") and conversation_read.`;

/**
 * Whether what Antigravity would be sent next fits in the one message its provider sends (pi-antigravity/opening.ts):
 * the messages after its session's latest turn, or for a new session the instructions and every message in context.
 */
function fitsAntigravity(session: AgentSession): boolean {
	const messages = session.messages, turn = latestTurn(session.sessionId), active = session.getActiveToolNames();
	// A session that had other tools is replaced by a new one on the next turn.
	const sameTools = !!turn && turn.context.tools?.length === active.length && turn.context.tools.every(tool => active.includes(tool.name));
	const after = turn && sameTools ? afterTurn(messages, turn) : undefined;
	const pending = (after === undefined ? utf8Bytes(session.systemPrompt) : 0)
		+ messages.slice(after ?? 0).reduce((sum, message) => sum + messageBytes(message), 0);
	return pending + REQUEST_ROOM <= OPENING_BYTES;
}

async function checkModelChange(runtime: AgentSessionRuntime, model: { provider: string; id: string }): Promise<void> {
	const constraint = modelSwitchConstraint(runtime.session, true);
	if (constraint && constraint.provider !== model.provider) throw new Error(constraint.reason);
	// Resolve credentials before interrupting healthy work.
	if (!(await runtime.services.modelRuntime.checkAuth(model.provider))) throw new Error(`No usable credential for ${model.provider}/${model.id}. Sign in under Settings → Model accounts.`);
}

/** The only app module that owns Pi engine/session lifecycle. */
/**
 * When the current context's prompt cache was last used, and how long the provider keeps it: a model reply or one
 * of Pi's cache-warming refreshes for the current model, after the latest compaction. The lifetime comes from the
 * model's catalog for the retention in use (Desk asks for long retention: one hour on Claude); a model without one,
 * such as Codex's, has no timer.
 */
export function promptCache(session: AgentSession): SessionSnapshot["cache"] {
	return promptCacheState(session.model, session.sessionManager.getBranch() as Parameters<typeof promptCacheState>[1]);
}

/** How long a prompt cache is taken to last after a reply from a model that declares no lifetime, such as Codex's. */
const UNDECLARED_CACHE_MS = 60 * 60_000;
/** When the context's prompt cache is gone, so that the next request writes all of it again whatever the model; 0 when nothing is cached. */
function cacheGoneAt(session: AgentSession): number {
	const cache = promptCache(session), branch = session.sessionManager.getBranch();
	if (cache) return cache.usedAt + cache.ttlMs;
	if (session.model?.promptCache) return 0;
	for (let at = branch.length - 1; at >= 0 && branch[at]!.type !== "compaction"; at--) {
		const entry = branch[at]!;
		if (entry.type === "message" && entry.message.role === "assistant") return entry.message.timestamp + UNDECLARED_CACHE_MS;
	}
	return 0;
}
/** A provider's answer that it won't serve this request on this model, rather than that it is busy, over a limit or signed out. */
const MODEL_REFUSED = /\b4(?!01|08|29)\d\d\b|not[_ ]found|not supported|not available|permission|access/i;

/** The conversation ends with your messages followed by a reply that was stopped or failed before answering them. */
export function unansweredMessages(branch: readonly SessionEntry[]): boolean {
	const messages = branch.flatMap(entry => entry.type === "message" ? [entry.message] : []);
	const last = messages.at(-1), before = messages.at(-2);
	return last?.role === "assistant" && (last.stopReason === "aborted" || last.stopReason === "error") && before?.role === "user";
}

export class DeskEngine {
	readonly presentation: DeskPresentation;
	private runtime?: AgentSessionRuntime;
	private unsubscribe?: () => void;
	private running = false;
	private failed = false;
	private doing?: SessionSnapshot["doing"];
	private snapshotTimer?: ReturnType<typeof setTimeout>;
	private snapshotAt = -Infinity;
	private closed = false;
	private startJob?: Promise<SessionSnapshot>;
	private closeJob?: Promise<void>;
	private replacing = false;
	private readonly send: (message: WorkerMessage) => void;
	private transcript = new Transcript();
	private feed?: TranscriptFeed;
	private sources = new Map<string, TranscriptFeed>();
	private managers = new Set<SessionManager>();
	private reserved?: SessionLease;
	private starting = new AbortController();
	private transition = false;
	private transitionJob?: Promise<unknown>;
	private attachmentScope?: string;
	private usageRevision = 0;
	private serviceUsage?: ServiceUsage;
	private serviceDrain?: () => Promise<void>;
	/** The conversation's extension event bus, for requests to its plugins such as briefs. */
	private events?: { emit(name: string, data: unknown): void };
	private contexts = new WeakMap<AgentSession, NativeContext>();
	private queueGuards = new WeakMap<AgentSession, NativeQueueGuard>();
	private opening?: { manager: SessionManager; text?: string };
	private usageCache?: { manager: SessionManager; leaf: string | null; revision: number; value: SessionSnapshot["usage"] };
	private branch?: { manager: SessionManager; read: () => ReturnType<SessionManager["getBranch"]> };
	/** Entries with payloads pi-session-memory released, read back from the manager's session file. */
	private full?: { manager: SessionManager; entry: (entry: SessionEntry) => SessionEntry };
	private compacting?: SessionSnapshot["compacting"];
	private contextCache?: { manager: SessionManager; leaf: string | null; value?: number };
	private learning?: LearnMode;
	private briefCache?: { manager: SessionManager; leaf: string | null; value?: string };
	private measured?: { manager: SessionManager; leaf: string | null; revision: number; value?: number };
	/** Why Desk itself started the current compaction; Pi reports those as manual. */
	private automaticCompaction?: "threshold" | "cache" | "antigravity";
	/** Set by a change whose interrupted work must not be continued when it ends. */
	private holdResume = false;
	/** Desk's data folder; undefined for a process that runs no conversation, whose model stays as given. */
	private upgradeDirectory?: string;
	private upgradeTimer?: ReturnType<typeof setTimeout>;

	constructor(send: (message: WorkerMessage) => void) {
		this.send = send;
		this.presentation = new DeskPresentation(
			snapshot => { send({ type: "ui", snapshot }); this.scheduleSnapshot(); },
			(view, section) => send({ type: "open_view", view, section }),
			undefined,
			source => this.registerTranscript(source),
			async (name, args) => {
				const session = this.runtime?.session;
				if (/\s/.test(name) || !session?.extensionRunner?.getCommand(name)) throw new Error("Extension command is unavailable.");
				// This registered native command is already inside its owned setting action.
				await session.prompt(`/${name}${args ? ` ${args}` : ""}`, { source: "interactive" });
			},
		);
	}

	private registerTranscript(source: UiTranscriptSource): UiTranscriptHandle {
		const id = randomUUID();
		const feed = new TranscriptFeed(this.transcript, () => source.branch(), () => this.presentation.generation, this.send, () => source.cwd(), id);
		const unsubscribe = source.subscribe(event => feed.event(event));
		this.sources.set(id, feed);
		return { id, close: () => {
			feed.close(); unsubscribe(); this.sources.delete(id);
		} };
	}

	private reference<T>(id: string, origin: ReferenceOrigin, read: () => T | Promise<T>): Promise<T> {
		return recoverReference(read, () => {
			const feed = origin.source === undefined ? this.feed : this.sources.get(origin.source);
			if (!feed) throw new Error("This transcript is no longer available.");
			this.transcript.recover(id, () => feed.restore(origin.message));
		});
	}

	async start(options: WorkerInit): Promise<SessionSnapshot> {
		if (this.closed || this.startJob) throw new Error("Session engine is already started or closing.");
		this.startJob = this.initialize(options);
		return this.startJob;
	}

	private async initialize(options: WorkerInit): Promise<SessionSnapshot> {
		this.attachmentScope = options.attachmentScope;
		// Extensions read this to leave a background process out of what conversations do (pi-agents doesn't register it).
		if (options.background) process.env.PI_DESK_BACKGROUND = options.background;
		if (options.agentDir) process.env.PI_CODING_AGENT_DIR = realpathSync(options.agentDir);
		const agentDir = getAgentDir();
		const operatorDirectory = options.deskDirectory ?? join(agentDir, "desk");
		if (!options.ephemeral && !options.background) this.upgradeDirectory = operatorDirectory;
		this.presentation.setOperatorAvailability(() => operatorAvailability(operatorDirectory).mode === "present");
		const pin = runtimePin(options.runtimeDirectory);
		this.transcript = new Transcript(new ArtifactStore(join(agentDir, "tool-output")));
		this.serviceUsage = new ServiceUsage(agentDir);
		const cwd = realpathSync(options.cwd);
		const settings = SettingsManager.create(cwd, agentDir);
		let desktop = false;
		if (options.sessionFile) {
			const acquired = await resumeLease(options.sessionFile, { takeover: options.takeover, signal: this.starting.signal });
			this.reserved = acquired.lease; desktop = acquired.desktop;
		}
		const sessionDir = options.sessionDir ?? process.env.PI_CODING_AGENT_SESSION_DIR ?? settings.getSessionDir();
		let manager: SessionManager;
		try {
			this.starting.signal.throwIfAborted();
			manager = options.sessionFile ? SessionManager.open(realpathSync(options.sessionFile), sessionDir)
				: options.ephemeral ? SessionManager.inMemory(cwd)
				: SessionManager.create(cwd, sessionDir);
			this.claim(manager);
			// Desktop may have advanced or changed branches since Desk last saw
			// this file. Its newly flushed native head wins after a handoff.
			if (!desktop && options.leaf === null) manager.resetLeaf();
			else if (!desktop && options.leaf) {
				if (!manager.getEntry(options.leaf)) throw new Error("Saved branch position no longer exists.");
				manager.branch(options.leaf);
			}
		} catch (error) { this.reserved?.close(); this.reserved = undefined; this.releaseManagers(); throw error; }
		// Native Pi has loaded and selected the branch. Browsing it need not wait
		// for resource discovery, project trust or extension startup.
		this.openTranscript(manager);
		const create: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			await this.serviceDrain?.();
			this.claim(sessionManager);
			const settingsManager = SettingsManager.create(cwd, agentDir);
			let context: NativeContext | undefined;
			// Pi's own model runtime and logins (auth.json).
			const services = await createAgentSessionServices({
				cwd, agentDir, settingsManager: resourceSettings(settingsManager, cwd, agentDir, pin, packageCopies(join(operatorDirectory, "packages"))),
				resourceLoaderOptions: {
					extensionFactories: [
						{ name: "codemode", builtin: true, replaceable: true, factory: createStructuredToolExtension() },
						{ name: "tool-search", builtin: true, replaceable: true, factory: createStructuredSearchExtension() },
						{ name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension({ createTransport: await lazyMcpTransports() }) },
						{ name: "pi-desk", factory: pi => {
						this.presentation.install(pi, () => context ? resourceInventory(context.resources, pin ? [pin.root] : []) : []);
						installIntegrations(pi);
						if (options.homeDirectory) installHome(pi, options.homeDirectory);
						this.events = pi.events;
						const releaseUsage = pi.events.on(SESSION_USAGE_CHANGED, () => { this.usageRevision++; this.scheduleSnapshot(); });
						pi.on("session_shutdown", releaseUsage);
						pi.on("before_agent_start", event => {
							context?.apply();
							// Skill locations through runtime/current (runtime-resources.ts), the same in every Desk version.
							const options = event.systemPromptOptions;
							if (pin && options?.skills) options.skills = options.skills.map(skill => ({ ...skill, filePath: stablePath(pin, skill.filePath), baseDir: stablePath(pin, skill.baseDir) }));
						});
						pi.on("session_tree", () => {
							context?.apply();
							this.feed?.reset();
							this.presentation.advance();
						});
					} }],
				},
				resourceLoaderReloadOptions: {
					resolveProjectTrust: ({ extensionsResult }) => this.resolveTrust(cwd, agentDir, settingsManager, extensionsResult),
				},
			});
			// Only native resource discovery keeps the read projection. Session
			// settings and extension controls retain the original file-backed API.
			services.settingsManager = settingsManager;
			this.serviceDrain = trackServiceModels(services.modelRuntime, this.serviceUsage!, text => this.presentation.notify(text, "warning"));
			context = new NativeContext(sessionManager, services.resourceLoader, pin ? [pin.root] : []);
			services.resourceLoader = context.resources;
			const saved = sessionManager.buildSessionProjection();
			// One saved on a retired provider resumes on the copy that runs its model now, not on the default.
			const model = saved.model && services.modelRuntime.getModel(currentProvider(saved.model.provider), saved.model.modelId);
			const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent,
				...(model && services.modelRuntime.hasConfiguredAuth(model.provider) ? { model } : {}),
				...(sessionManager.getBranch().some(entry => entry.type === "thinking_level_change") ? { thinkingLevel: saved.thinkingLevel as AgentSession["thinkingLevel"] } : {}),
			});
			// Batch Desk steering at the native boundary without rewriting terminal preferences.
			result.session.agent.steeringMode = "all";
			// Every tool call carries a one-line description for the user (pi-ui tool-descriptions.ts).
			describeAgentTools(result.session.agent.state as never); describeSessionTools(result.session);
			context.attach(result.session); this.contexts.set(result.session, context);
			activateNewTools(result.session, context.toolChoices());
			this.queueGuards.set(result.session, new NativeQueueGuard(result.session, () => false));
			const loaded = services.resourceLoader.getExtensions();
			return { ...result, services, diagnostics: [
				...services.diagnostics,
				...loaded.errors.map(({ path, error }) => ({ type: "error" as const, message: `Extension "${path}" error: ${error}` })),
				...(loaded.warnings ?? []).map(({ path, warning }) => ({ type: "warning" as const, message: `Extension "${path}" warning: ${warning}` })),
			] };
		};
		try {
			this.runtime = await createAgentSessionRuntime(create, { cwd: manager.getCwd(), agentDir, sessionManager: manager,
				sessionStartEvent: { type: "session_start", reason: options.sessionFile ? "resume" : "startup" } });
		} catch (error) { this.releaseManagers(); throw error; }
		if (this.closed) {
			throw new Error("Session startup was cancelled.");
		}
		this.runtime.setRebindSession(session => this.bind(session));
		this.runtime.setBeforeSessionInvalidate(() => {
			this.replacing = true;
			this.unsubscribe?.();
			this.feed?.close();
			this.presentation.reset();
		});
		await this.bind(this.runtime.session);
		if (this.closed) throw new Error("Session startup was cancelled.");
		for (const diagnostic of this.runtime.diagnostics) this.presentation.notify(diagnostic.message, diagnostic.type);
		// Pi's own words when the conversation's model couldn't be used, such as a provider no longer signed in.
		if (this.runtime.modelFallbackMessage) this.presentation.notify(this.runtime.modelFallbackMessage, "warning");
		await this.upgradeModel(true);
		// Pi refreshes model catalogs at startup only in its terminal mode; Desk does it here, in the background.
		void this.refreshModels().then(() => this.upgradeModel()).catch(() => {});
		return this.snapshot();
	}

	/**
	 * Moves the conversation to its model's direct upgrade (model-upgrade.ts) when that costs nothing: nothing is running, and
	 * the prompt cache has gone. Until then it waits; the end of each turn starts the wait again. `opening`: no message can
	 * have come yet.
	 */
	private async upgradeModel(opening = false): Promise<void> {
		clearTimeout(this.upgradeTimer);
		const session = this.runtime?.session;
		if (!session?.model || !this.upgradeDirectory || this.closed || this.replacing || !session.isIdle) return;
		const wait = cacheGoneAt(session) - Date.now();
		if (wait > 0) {
			// The catalog is read again first: a conversation that stays open would hear of no newer model otherwise.
			this.upgradeTimer = setTimeout(() => void this.refreshModels().catch(() => {}).then(() => this.upgradeModel()), wait + 1000);
			this.upgradeTimer.unref?.();
			return;
		}
		if (!this.upgradeFor(session)) return;
		try { await (opening ? this.takeUpgrade(session) : this.change(() => this.takeUpgrade(session))); }
		catch (error) { console.error(`The conversation stays on ${session.model.name}: ${error instanceof Error ? error.message : String(error)}`); }
	}

	/** The direct upgrade to move to; none for a model picked over it, in this conversation or as this computer's default. */
	private upgradeFor(session: AgentSession): AgentSession["model"] {
		const model = session.model!, ref = modelRef(model), branch = session.sessionManager.getBranch();
		if (readPreferredModel(this.upgradeDirectory!) === ref) return;
		for (let at = branch.length - 1; at >= 0; at--) {
			const entry = branch[at]!;
			if (entry.type !== "custom" || entry.customType !== KEPT_MODEL_ENTRY) continue;
			if ((entry.data as { model?: unknown } | undefined)?.model === ref) return;
			break;
		}
		return directUpgrade(model, this.runtime!.services.modelRuntime.getAvailableSnapshot(), { level: session.thinkingLevel, tokens: this.measuredContext(session) });
	}

	private async takeUpgrade(session: AgentSession): Promise<void> {
		const from = session.model!, level = session.thinkingLevel, runtime = this.runtime!.services.modelRuntime, settings = session.settingsManager;
		let to = this.upgradeFor(session);
		if (!to) return;
		if (await carryBudget(from, to)) {
			await settings.reload();
			await runtime.refresh({ providers: [to.provider], allowNetwork: false });
			to = runtime.getModel(to.provider, to.id) ?? to;
		}
		await session.setModel(to, { persist: false });
		// Pi gives a newly set model the default reasoning level.
		session.setThinkingLevel(level);
		const defaults = settings.getGlobalSettings();
		if (defaults.defaultProvider === from.provider && defaults.defaultModel === from.id) {
			settings.setDefaultModelAndProvider(to.provider, to.id);
			await settings.flush();
		}
		// In a new conversation there is nothing that ran on the older model.
		if (!session.messages.length) return;
		const name = (model: typeof from) => ({ provider: model.provider, id: model.id, name: model.name });
		this.appendShown(session, MODEL_UPGRADE_ENTRY, { from: name(from), to: name(to) } satisfies ModelUpgrade);
	}

	/**
	 * When the provider refuses the first request after an upgrade, as it may before an account has the new model, goes back
	 * to the older model, keeps the conversation on it and carries on with the work.
	 */
	private async undoRefusedUpgrade(session: AgentSession): Promise<void> {
		if (this.closed || this.replacing || this.runtime?.session !== session || !session.isIdle) return;
		const branch = session.sessionManager.getBranch();
		let refusal: string | undefined, at = branch.length - 1;
		for (; at >= 0; at--) {
			const entry = branch[at]!;
			if (entry.type === "custom" && entry.customType === MODEL_UPGRADE_ENTRY) break;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			if (entry.message.stopReason !== "error") return;
			refusal ??= entry.message.errorMessage ?? "";
		}
		if (refusal === undefined || !MODEL_REFUSED.test(refusal)) return;
		const { from, to } = (branch[at] as { data?: unknown } | undefined)?.data as ModelUpgrade ?? {};
		const model = from && this.runtime!.services.modelRuntime.getModel(from.provider, from.id);
		if (!model || session.model?.id !== to?.id) return;
		const level = session.thinkingLevel;
		await this.change(async () => {
			await session.setModel(model, { persist: false });
			session.setThinkingLevel(level);
			session.sessionManager.appendCustomEntry(KEPT_MODEL_ENTRY, { model: modelRef(model) });
		});
		await session.sendCustomMessage({ customType: "pi-desk/moved", display: true,
			content: `Desk had moved this conversation to ${to!.name}, which refused its first request, and has moved it back to ${from.name}. Carry on with what was interrupted.` }, { triggerTurn: true });
	}

	/** A model picked although its direct upgrade is there is kept (upgradeFor). */
	private keepPicked(session: AgentSession): void {
		if (this.upgradeDirectory && session.model && directUpgrade(session.model, this.runtime!.services.modelRuntime.getAvailableSnapshot()))
			session.sessionManager.appendCustomEntry(KEPT_MODEL_ENTRY, { model: modelRef(session.model) });
	}

	/** Adds a custom entry that the transcript shows (transcript.ts). */
	private appendShown(session: AgentSession, type: string, data: unknown): void {
		const manager = session.sessionManager, entry = manager.getEntry(manager.appendCustomEntry(type, data));
		if (entry) this.feed?.event({ type: "entry_appended", entry });
	}

	/**
	 * Refreshes the model catalogs over the network, within each provider's freshness limits, and reports the new list.
	 * Desk does this at startup and when the model picker opens, where Pi's terminal mode does.
	 */
	private async refreshModels(): Promise<void> {
		if (!this.runtime || this.closed) return;
		await this.runtime.services.modelRuntime.refresh({ allowNetwork: true });
		if (!this.closed) this.scheduleSnapshot();
	}

	private claim(manager: SessionManager): void {
		if (this.managers.has(manager)) return;
		const file = manager.getSessionFile();
		if (!file) return;
		const lease = this.reserved?.file === sessionPath(file) ? this.reserved : new SessionLease(file);
		if (lease === this.reserved) this.reserved = undefined;
		try { materializeSession(manager); }
		catch (error) { lease.close(); throw error; }
		attachOwnership(manager, lease, true);
		this.managers.add(manager);
	}

	private releaseManagers(except?: SessionManager): void {
		for (const manager of this.managers) if (manager !== except) {
			releaseOwnership(manager);
			this.managers.delete(manager);
		}
	}

	private async switchSession(...args: Parameters<AgentSessionRuntime["switchSession"]>) {
		const current = this.runtime!.session.sessionFile;
		if (current && sessionPath(args[0]) === sessionPath(current)) return { cancelled: true };
		this.reserved = new SessionLease(args[0]);
		try { return await this.runtime!.switchSession(...args); }
		finally { this.reserved?.close(); this.reserved = undefined; }
	}

	private async resolveTrust(cwd: string, agentDir: string, settings: SettingsManager, loaded: LoadExtensionsResult): Promise<boolean> {
		if (this.closed) return false;
		if (!hasTrustRequiringProjectResources(cwd)) return true;
		const store = new ProjectTrustStore(agentDir);
		const context: ProjectTrustContext = {
			cwd, mode: "rpc", hasUI: true,
			ui: {
				select: async (title, options, opts) => {
					const answer = await this.presentation.request({
						kind: "question", title, options: options.map(title => ({ title })),
						allowMultiple: false, allowFreeform: false, allowComment: false,
					}, opts);
					return answer?.kind === "selection" ? answer.selections[0] : undefined;
				},
				input: async (title, placeholder, opts) => {
					const answer = await this.presentation.request({ kind: "input", title, placeholder }, opts);
					return answer?.kind === "freeform" ? answer.text : undefined;
				},
				confirm: async (title, message, opts) => {
					const answer = await this.presentation.request({ kind: "confirm", title, message }, opts);
					return answer?.kind === "confirm" && answer.confirmed;
				},
				notify: (message, type) => this.presentation.notify(message, type),
			},
		};
		for (const extension of loaded.extensions) {
			for (const handler of extension.handlers.get("project_trust") ?? []) {
				const result = await (handler as ProjectTrustHandler)({ type: "project_trust", cwd }, context);
				if (this.closed) return false;
				if (!result || result.trusted === "undecided") continue;
				const trusted = result.trusted === "yes";
				if (result.remember) store.set(cwd, trusted);
				return trusted;
			}
		}
		const saved = store.get(cwd);
		if (saved !== null) return saved;
		const policy = settings.getGlobalSettings().defaultProjectTrust ?? "ask";
		if (policy !== "ask") return policy === "always";
		const answer = await this.presentation.request({
			kind: "question", title: "Trust this project?",
			context: `${cwd}\n\nProject extensions run with your account's permissions.`,
			options: [{ title: "Trust and remember" }, { title: "Trust once" }, { title: "Skip project resources" }],
			allowMultiple: false, allowFreeform: false, allowComment: false,
		});
		const choice = answer?.kind === "selection" ? answer.selections[0] : undefined;
		if (choice === "Trust and remember") store.set(cwd, true);
		return choice === "Trust and remember" || choice === "Trust once";
	}

	private openTranscript(manager: SessionManager): TranscriptFeed {
		this.feed?.close();
		let leaf: string | null | undefined;
		let branch: ReturnType<SessionManager["getBranch"]> = [];
		const current = () => {
			const next = manager.getLeafId();
			if (next !== leaf) { branch = manager.getBranch(); leaf = next; }
			return branch;
		};
		this.branch = { manager, read: current };
		const file = manager.getSessionFile(), archive = file ? new SessionArchive(file) : undefined;
		this.full = { manager, entry: entry => withPayload(entry, archive) };
		const feed = this.feed = new TranscriptFeed(this.transcript, current, () => this.presentation.generation, this.send, () => manager.getCwd(),
			undefined, this.full.entry);
		this.send({ type: "ui", snapshot: this.presentation.snapshot() });
		this.send({ type: "history_ready", generation: this.presentation.generation });
		return feed;
	}

	private async bind(session: AgentSession): Promise<void> {
		this.releaseManagers(session.sessionManager);
		this.replacing = false;
		this.unsubscribe?.();
		await this.learning?.close();
		this.running = false;
		this.failed = false;
		this.compacting = undefined;
		const feed = this.openTranscript(session.sessionManager);
		this.learning = this.learnMode(session, feed);
		this.unsubscribe = session.subscribe(event => {
			feed.event(event);
			if (event.type === "turn_end" || event.type === "agent_settled") queueMicrotask(() => {
				if (!this.closed && !this.transition && this.runtime?.session === session) this.learning?.progress();
			});
			if (event.type === "compaction_start") this.compacting = { reason: this.automaticCompaction ?? event.reason, started: Date.now() };
			if (event.type === "agent_settled") setImmediate(() => void this.compactMeasuredContext(session)
				.then(() => this.undoRefusedUpgrade(session)).then(() => this.upgradeModel())
				.catch(error => this.presentation.notify(error instanceof Error ? error.message : String(error), "error")));
			if (event.type === "compaction_end") {
				this.compacting = undefined;
				// A manual compaction reports its failure to the caller.
				if (event.errorMessage && !event.aborted && event.reason !== "manual") this.presentation.notify(`Context compaction failed: ${event.errorMessage}`, "error");
			}
			// A compaction run by a change, such as summarising for Antigravity after a model switch, shows while the
			// change holds snapshots back.
			if ((event.type === "compaction_start" || event.type === "compaction_end") && this.transition && !this.closed && !this.replacing)
				this.send({ type: "snapshot", snapshot: this.snapshot() });
			if (event.type === "message_end" || event.type === "agent_settled") this.usageRevision++;
			// An extension's error marks the conversation until its next run: an earlier failure no longer describes it.
			if (event.type === "agent_start") { this.running = true; this.failed = false; this.doing ??= { since: Date.now() }; }
			if (event.type === "agent_settled") { this.running = false; this.doing = undefined; }
			// Not a program's own calls: the program says what they are for.
			if (event.type === "tool_execution_start" && this.doing && !(event as { parentToolCallId?: string }).parentToolCallId) {
				const said = (event.args as { description?: unknown } | undefined)?.description;
				if (typeof said === "string" && said.trim()) this.doing = { ...this.doing, text: said.replace(/\s+/g, " ").trim().slice(0, 160) };
			}
			if (event.type === "message_update" || event.type === "message_start" || event.type === "message_end") {
				// The shared feed projects native messages and sends only token deltas.
			} else if (event.type === "tool_execution_start" || event.type === "tool_execution_end"
				|| event.type === "turn_end" || event.type === "agent_end") {
				this.send({ type: "event", event: { type: event.type } });
			} else if (event.type === "tool_execution_update") {
				// The feed sends coalesced, bounded previews rather than raw partial results.
			} else {
				// Native custom records and compaction/provider state are not browser DTOs.
				this.send({ type: "event", event: { type: event.type } });
			}
			if (event.type !== "message_update" && event.type !== "tool_execution_update") this.scheduleSnapshot();
		});
		await session.bindExtensions({
			mode: "rpc",
			uiContext: this.presentation.createUi(session.extensionRunner!.createContext().ui.theme),
			abortHandler: () => { void session.abort(); },
			shutdownHandler: () => { void this.close(); },
			onError: error => { this.failed = true; this.presentation.notify(`${error.extensionPath}: ${error.error}`, "error"); },
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: options => this.change(() => this.runtime!.newSession(options)),
				switchSession: (path, options) => this.change(() => this.switchSession(path, options)),
				fork: (entryId, options) => this.change(() => this.runtime!.fork(entryId, options)),
				navigateTree: (targetId, options) => this.change(() => session.navigateTree(targetId, options)),
				reload: () => this.reload(),
			},
		});
		this.scheduleSnapshot();
	}

	private scheduleSnapshot(): void {
		if (this.closed || this.replacing || this.transition || this.snapshotTimer || !this.runtime) return;
		// The first change goes at once; the rest of a burst goes together.
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = undefined; this.snapshotAt = performance.now();
			if (!this.closed && !this.replacing && this.runtime) this.send({ type: "snapshot", snapshot: this.snapshot() });
		}, Math.max(0, this.snapshotAt + 80 - performance.now()));
	}

	snapshot(): SessionSnapshot {
		if (!this.runtime || this.replacing) throw new Error("Session is still starting.");
		const session = this.runtime.session;
		const loaded = this.runtime.services.resourceLoader.getExtensions();
		const inventory = toolInventory(session, this.contexts.get(session)?.toolChoices());
		const ui = this.presentation.snapshot();
		const usage = session.getContextUsage(), measured = usage?.tokens == null ? undefined : this.measuredContext(session);
		const context = usage && (usage.tokens == null ? usage : measured === undefined ? usage.tokens > 0 ? { ...usage, estimated: true } : usage
			: { ...usage, tokens: measured, percent: measured / usage.contextWindow * 100 });
		const cache = promptCache(session);
		const defaults = session.settingsManager.getGlobalSettings();
		const queued = (messages: readonly string[], queue: "steering" | "followUp") => {
			const files = messages.map(message => queueAttachments(message).flatMap(file => {
				const reference = this.transcript.files.observePath(file.path, session.sessionManager.getCwd(), file.name);
				return reference ? [reference] : [];
			}));
			const sent = sentWaiting(session, queue);
			return { count: messages.length, previews: messages.map(queuePreview), ids: queuedMessageIds(session, queue),
				...(files.some(list => list.length) ? { files } : {}), ...(sent !== messages.length ? { sent } : {}) };
		};
		const manager = session.sessionManager, leaf = manager.getLeafId();
		if (this.opening?.manager !== manager || !this.opening.text)
			this.opening = { manager, text: openingMessage(manager.getEntries(), this.fullEntry(manager)) };
		if (!this.usageCache || this.usageCache.manager !== manager || this.usageCache.leaf !== leaf || this.usageCache.revision !== this.usageRevision) {
			const entries = manager.getEntries(), { usage } = reduceSessionUsage(entries);
			const modelRuntime = this.runtime.services.modelRuntime;
			const misses = usage ? cacheMisses(entries, (provider, id) => modelRuntime.getModel(provider, id)?.cost.cacheRead) : [];
			this.usageCache = { manager, leaf, revision: this.usageRevision, value: usage ? {
				input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, cost: usage.cost.total,
				costs: { input: usage.cost.input, output: usage.cost.output, cacheRead: usage.cost.cacheRead, cacheWrite: usage.cost.cacheWrite },
				missed: { tokens: misses.reduce((sum, miss) => sum + miss.missedTokens, 0), cost: misses.reduce((sum, miss) => sum + miss.missedCost, 0), count: misses.length },
			} : undefined };
		}
		return {
			id: session.sessionId, file: session.sessionFile, cwd: this.runtime.cwd, name: session.sessionName,
			title: sessionTitle(session.sessionName, this.opening.text),
			leaf: session.sessionManager.getLeafId(),
			empty: !session.sessionManager.getEntries().some(entry => entry.type === "message"),
			model: session.model ? { id: session.model.id, provider: session.model.provider, name: session.model.name, images: session.model.input.includes("image") } : undefined,
			defaultModel: defaults.defaultProvider && defaults.defaultModel ? { provider: defaults.defaultProvider, id: defaults.defaultModel } : undefined,
			thinking: session.thinkingLevel, thinkingLevels: session.getAvailableThinkingLevels(),
			modelSwitchConstraint: modelSwitchConstraint(session) ? { ...modelSwitchConstraint(session)!, portable: true } : null,
			activity: ui.interactions.some(item => !item.settings && !asksInBackground(item.form)) ? "waiting" : this.running || this.transition || session.isCompacting ? "running" : this.failed || loaded.errors.length ? "error" : "idle",
			...(this.doing ? { doing: this.doing } : {}),
			...inventory,
			extensions: [
				...loaded.extensions.map(extension => ({ path: extension.path })),
				...loaded.errors.map(error => ({ path: error.path, error: error.error })),
			],
			commands: promptCommands(session, this.runtime.services.resourceLoader),
			models: this.runtime.services.modelRuntime.getAvailableSnapshot().map(model => ({ id: model.id, provider: model.provider, name: model.name })),
			queue: { steering: queued(session.getSteeringMessages(), "steering"), followUp: queued(session.getFollowUpMessages(), "followUp") },
			...(cache ? { cache } : {}),
			context: context ? { tokens: context.tokens, contextWindow: context.contextWindow, percent: context.percent,
				...("estimated" in context ? { estimated: true } : {}) } : undefined,
			usage: this.usageCache.value,
			contextFrom: this.contextFrom(manager, leaf),
			brief: this.briefFor(manager, leaf),
			learn: this.learning?.snapshot(),
			compacting: this.compacting,
			ui,
		};
	}

	private learnMode(session: AgentSession, feed: TranscriptFeed): LearnMode {
		return new LearnMode(session, this.fullEntry(session.sessionManager), entry => {
			if (entry) feed.event({ type: "entry_appended", entry });
			this.usageRevision++; this.scheduleSnapshot();
		});
	}

	private fullEntry(manager: SessionManager): (entry: SessionEntry) => SessionEntry {
		if (this.full?.manager === manager) return this.full.entry;
		const file = manager.getSessionFile(), archive = file ? new SessionArchive(file) : undefined;
		return entry => withPayload(entry, archive);
	}

	/** The latest reply, when pi-compaction-context saved a brief on it ("pi-brief" entries, which can also cover earlier turns) after the last user message. */
	private briefFor(manager: SessionManager, leaf: string | null): string | undefined {
		if (this.briefCache?.manager === manager && this.briefCache.leaf === leaf) return this.briefCache.value;
		const branch = this.branch?.manager === manager ? this.branch.read() : manager.getBranch();
		const briefed = new Set<unknown>();
		let value: string | undefined;
		for (let at = branch.length - 1; at >= 0; at--) {
			const entry = branch[at]!;
			if (entry.type === "message" && entry.message.role === "user") break;
			if (entry.type === "custom" && entry.customType === "pi-brief") briefed.add((entry.data as { reply?: unknown } | undefined)?.reply);
			// The latest assistant message with text, as pi-compaction-context picks the reply to brief.
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.content.some(part => part.type === "text" && part.text.trim())) {
				if (briefed.has(entry.id)) value = entry.id;
				break;
			}
		}
		this.briefCache = { manager, leaf, value };
		return value;
	}

	/** Messages before the latest compaction's kept range reach the model only through its summary. */
	private contextFrom(manager: SessionManager, leaf: string | null): number | undefined {
		if (this.contextCache?.manager === manager && this.contextCache.leaf === leaf) return this.contextCache.value;
		const branch = this.branch?.manager === manager ? this.branch.read() : manager.getBranch();
		let at = branch.length - 1;
		while (at >= 0 && branch[at]!.type !== "compaction") at--;
		const compaction = branch[at];
		const kept = compaction?.type === "compaction" && compaction.firstKeptEntryId
			? branch.findIndex(entry => entry.id === compaction.firstKeptEntryId) : -1;
		const value = at < 0 ? undefined : kept >= 0 && kept < at ? kept : at;
		this.contextCache = { manager, leaf, value };
		return value;
	}

	private programs = 0;
	private programsRunning = 0;
	/**
	 * Runs a watch's program for Desk (program-runner.ts) as pi-tools runs codemode, with this session's tools and
	 * outside any turn; its result as text. Nested calls name the assistant message that issued them, which a session
	 * that never ran a turn lacks, so one is put in its memory only. Its agent operations act for `agent`, the watch's
	 * conversation (PROGRAM_AGENT).
	 */
	private runProgram(session: AgentSession, code: string, agent?: string): Promise<string> {
		const runner = session.extensionRunner;
		if (!runner || !this.events) throw new Error("This process can't run programs.");
		if (!session.agent.state.messages.some(message => message.role === "assistant")) {
			const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
			session.agent.state.messages = [...session.agent.state.messages, { role: "assistant", content: [{ type: "text", text: "Running a watch's program." }],
				api: session.model?.api ?? "openai-responses", provider: session.model?.provider ?? "pi-desk", model: session.model?.id ?? "watch-program",
				usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } }, stopReason: "stop", timestamp: Date.now() } as never];
		}
		const controller = new AbortController(), timer = setTimeout(() => controller.abort(), PROGRAM_LIMIT_MS);
		const ctx = runner.createToolContext(`watch-program-${++this.programs}`, controller.signal);
		// The program runner sends one program at a time; should two overlap, neither may act for a conversation.
		const events = this.events;
		events.emit(PROGRAM_AGENT, { agent: this.programsRunning++ === 0 ? agent : undefined } satisfies ProgramAgent);
		return new Promise<string>(resolve => {
			let claimed = false, answered = false;
			const done = (text: string) => {
				if (answered) return;
				answered = true; clearTimeout(timer);
				if (--this.programsRunning === 0) events.emit(PROGRAM_AGENT, {} satisfies ProgramAgent);
				resolve(controller.signal.aborted ? `${text}\n(stopped after ${PROGRAM_LIMIT_MS / 1000} s)`.trim() : text);
			};
			events.emit(RUN_PROGRAM, { ctx, code, signal: controller.signal, claim: () => { claimed = true; }, done } satisfies ProgramRun);
			if (!claimed) done("(could not run: programs need pi-tools)");
		});
	}

	/**
	 * An answer from the app names its attached files by upload ID; the agent gets them as files saved on this computer.
	 * Files are taken only from those IDs, never from paths the app sends.
	 */
	private withFiles(answer: unknown): unknown {
		if (!answer || typeof answer !== "object") return answer;
		const ids = answerAttachments(answer);
		const { attachments: _ids, files: _files, ...rest } = answer as Record<string, unknown>;
		const session = this.runtime?.session;
		if (!ids.length) return rest;
		if (!session) throw new Error("Session is unavailable.");
		return { ...rest, files: new Attachments(getAgentDir(), this.attachmentScope ?? session.sessionId).describe(ids) };
	}

	async command(generation: string, command: WorkerCommand): Promise<unknown> {
		if (generation !== this.presentation.generation) throw new StaleGeneration();
		if (command.kind === "answer") { this.presentation.answer(command.id, this.withFiles(command.answer)); return; }
		if (this.closed || this.replacing) throw new Error("Session is unavailable.");
		// These reads depend on the owned native branch, not a running agent.
		switch (command.kind) {
			case "history": {
				const feed = command.source === undefined ? this.feed : this.sources.get(command.source);
				if (!feed) throw new Error("This transcript is no longer available.");
				return feed.history(command);
			}
			case "asset": return this.reference(command.id, command.origin, () => this.transcript.getAsset(command.id));
			case "artifact": return { ...await this.reference(command.id, command.origin,
				() => this.transcript.artifactPage(command.id, command.offset, command.query)), generation };
			case "file": return this.reference(command.id, command.origin, () => {
				if (command.operation !== "state" && command.operation !== "save") return this.transcript.files.command(command);
				if (!this.runtime) throw new Error("Session is unavailable.");
				const page = this.transcript.files.path(command.id), file = pageStateFile(getAgentDir(), this.runtime.session.sessionManager.getSessionId(), page);
				return command.operation === "state" ? readPageState(file) : savePageState(file, page, command.changes, command.sent);
			});
		}
		if (!this.runtime) throw new Error("Session is unavailable.");
		const session = this.runtime.session;
		if (this.transition && !["snapshot", "history", "asset", "artifact", "file", "abort", "queue_now", "queue_cancel", "native_read", "brief", "context_inspect", "context_read"].includes(command.kind)) throw new Error("A session transition is in progress.");
		if (command.kind === "prompt" || command.kind === "compact" || command.kind === "navigate" && command.summarize) {
			const errors = this.runtime.services.resourceLoader.getExtensions().errors;
			if (errors.length) throw new Error(`Fix extension load errors before prompting: ${errors.map(error => error.path).join(", ")}`);
		}
		switch (command.kind) {
			case "snapshot": return this.snapshot();
			case "program": return { text: await this.runProgram(session, command.code, command.agent) };
			case "models": await this.refreshModels(); return this.snapshot();
			case "native_read": return readNativeCommand(session, command.name, command.args);
			case "learn": this.learning?.setEnabled(command.enabled); this.scheduleSnapshot(); return;
			case "brief": {
				// Written by pi-compaction-context from the conversation's own cached request; never part of the conversation.
				const probe: { session: string; reply?: string; refresh?: boolean; result?: Promise<unknown> } = { session: session.sessionId, reply: command.reply, refresh: command.refresh };
				this.events?.emit("pi:brief", probe);
				if (!probe.result) throw Error("Briefs need the pi-compaction-context plugin, which this conversation has not loaded.");
				const brief = await probe.result;
				this.usageRevision++; this.scheduleSnapshot();
				return brief;
			}
			case "native": {
				if (nativeExecution(command.name) !== "control") throw Error(`/${command.name} has no native action adapter.`);
				const execute = () => runNativeCommand(session, this.runtime!, command.name, command.args);
				if (command.name === "model") {
					const target = nativeModel(session, command.args).model!, from = session.model?.provider;
					await checkModelChange(this.runtime, target);
					return this.change(async () => { const result = await execute(); this.keepPicked(session); await this.summariseForAntigravity(session, target, from); return result; }, true);
				}
				return command.name === "export" ? execute() : this.change(execute);
			}
			case "context_inspect": return this.contexts.get(session)!.inspect();
			case "context_read": return this.contexts.get(session)!.read(command.path);
			case "context_update": case "context_save": return this.change(async () => {
				const context = this.contexts.get(session)!;
				return command.kind === "context_update" ? context.update(command) : context.save(command.path, command.version, command.text);
			}, true);
			case "navigate": return this.change(async () => {
				const result = await session.navigateTree(command.entry, { summarize: command.summarize });
				if (!result.cancelled) {
					if (result.editorText) session.extensionRunner!.createContext().ui.setEditorText(result.editorText);
					this.scheduleSnapshot();
				}
				return result;
			});
			case "switch": return this.change(() => this.switchSession(command.file));
			case "fork": return this.change(async () => {
				const result = await this.runtime!.fork(command.entry, { position: command.position });
				if (result.selectedText) this.runtime!.session.extensionRunner!.createContext().ui.setEditorText(result.selectedText);
				return result;
			});
			case "compact": {
				const compacted = await this.change(async () => {
					const started = Date.now();
					this.automaticCompaction = command.reason;
					const result = await session.compact(command.instructions).finally(() => { this.automaticCompaction = undefined; }).catch(error => {
						// An extension that refuses a compaction can only cancel it; report its reason instead.
						throw new Error(compactionFailure(session.sessionId, started) ?? (error instanceof Error ? error.message : String(error)));
					});
					this.presentation.advance();
					this.scheduleSnapshot();
					return { tokensBefore: result.tokensBefore };
				});
				// The summary leaves nothing cached.
				void this.upgradeModel();
				return compacted;
			}
			case "model": {
				const model = this.runtime.services.modelRuntime.getModel(command.provider, command.id);
				if (!model) throw new Error("Model is unavailable.");
				if (command.context) {
					return this.change(async () => {
						const manager = session.sessionManager, constraint = modelSwitchConstraint(session, true);
						if (manager.getLeafId() !== command.context!.leaf) throw Error("The conversation changed. Review the model switch again.");
						if (!constraint || constraint.provider === model.provider || session.model?.provider !== constraint.provider)
							throw Error("This model switch does not need a Codex context handoff.");
						const guard = () => {
							if (!session.isIdle || session.agent.hasQueuedMessages() || session.pendingMessageCount || this.queueGuards.get(session)?.pending)
								throw Error("Finish current work and queued messages before switching providers.");
						};
						guard();
						if (!(await this.runtime!.services.modelRuntime.checkAuth(model.provider))) throw Error("Sign in to the destination model's provider first, under Settings → Model accounts.");
						guard();
						if (manager.getLeafId() !== command.context!.leaf) throw Error("The conversation changed. Review the model switch again.");
						// Codex's checkpoint is encrypted for Codex alone. Rather than wait for a Codex turn to summarise it, the new
						// model reads the messages after it, with a note on recalling the rest from history.
						manager.appendCompaction(handoffNote(session.sessionId), readableContextStart(manager.buildSessionProjection().entries),
							session.getContextUsage()?.tokens ?? 0, { modelHandoff: { from: command.context!.leaf, provider: model.provider, model: model.id } }, true);
						session.refreshContext(); this.usageRevision++; this.presentation.advance();
						if (modelSwitchConstraint(session, true)) throw Error("Context is still tied to Codex. The selected model has not changed.");
						await session.setModel(model, { persist: false });
						this.keepPicked(session);
						await this.summariseForAntigravity(session, model, constraint.provider);
						this.scheduleSnapshot();
					});
				}
				if (command.makeDefault) {
					session.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
					await session.settingsManager.flush();
					if (this.upgradeDirectory) writePreferredModel(this.upgradeDirectory, directUpgrade(model, this.runtime.services.modelRuntime.getAvailableSnapshot()) && modelRef(model));
				} else {
					await checkModelChange(this.runtime, model);
					const from = session.model?.provider;
					await this.change(async () => {
						await session.setModel(model, { persist: false });
						this.keepPicked(session);
						await this.summariseForAntigravity(session, model, from);
					}, true);
				}
				this.scheduleSnapshot();
				return;
			}
			case "thinking": {
				const level = session.getAvailableThinkingLevels().find(level => level === command.level);
				if (!level) throw new Error("Reasoning level is unavailable for this model.");
				await this.change(async () => { session.setThinkingLevel(level); }, true);
				return;
			}
			case "queue_read": return { text: editQueued(session, command.queue, command.id) };
			case "queue_edit": {
				const text = editQueued(session, command.queue, command.id, command);
				this.scheduleSnapshot();
				return { text };
			}
			case "queue_cancel": {
				const text = cancelQueued(session, command.queue, command.id);
				this.scheduleSnapshot();
				return { text };
			}
			case "queue_now": sendQueuedNow(session, command.queue, command.id);
			// falls through: interrupt the turn so steering, including the promoted message, is delivered now.
			case "abort": {
				const sendingNow = command.kind === "queue_now";
				this.presentation.cancelInteractions(); session.abortCompaction(); session.abortBranchSummary();
				await session.abort();
				// A tool that finishes as the turn stops lets Pi take the waiting messages into that turn, whose next
				// request then fails as aborted: the queue is empty, but nothing answered them.
				if (!this.closed && !this.replacing && !this.transition && this.runtime?.session === session && session.isIdle
					&& (session.getSteeringMessages().length || sendingNow && unansweredMessages(session.sessionManager.getBranch()))) {
					// Trigger through AgentSession so native retry, settlement, queues and images remain intact.
					void session.sendCustomMessage({ customType: "desk-steering-resume", content: "Process the pending steering messages.", display: false },
						{ triggerTurn: true }).catch(error => this.presentation.notify(error instanceof Error ? error.message : String(error), "error"));
					this.scheduleSnapshot();
				}
				return;
			}
			case "action": return this.presentation.act(command.view, command.revision, command.action, command.value,
				operation => this.change(operation, true));
			case "name": session.setSessionName(command.name); this.scheduleSnapshot(); return;
			case "sent_messages": return sentMessageTexts(session.sessionManager.getBranch(), 50, this.fullEntry(session.sessionManager));
			case "note":
				await session.sendCustomMessage({ customType: "pi-desk/closed", content: command.text, display: true }, { triggerTurn: false });
				this.scheduleSnapshot(); return;
			case "continue":
				void session.sendCustomMessage({ customType: "pi-desk/moved", content: command.text, display: true }, { triggerTurn: true })
					.catch(error => this.presentation.notify(error instanceof Error ? error.message : String(error), "error"));
				this.scheduleSnapshot(); return;
			case "reload": await this.reload(); return this.snapshot();
			case "prompt": {
				if (this.presentation.snapshot().interactions.some(item => item.settings)) throw Error("Finish or cancel the pending Settings form before sending a message.");
				if (!command.text.trim() && !command.attachments?.length) throw new Error("Enter a message or attach a file.");
				const slash = promptCommandName(command.text);
				if (slash && nativeBuiltins.some(command => command.name === slash)) throw Error(`/${slash} is a Pi command, not a message. Use its Desk command action.`);
				const registered = slash ? session.extensionRunner?.getCommand(slash) : undefined;
				const resourceCommand = slash && (session.promptTemplates.some(template => template.name === slash) || slash.startsWith("skill:"));
				if ((registered || resourceCommand) && command.attachments?.length) throw new Error("Send attachments in a message, not a slash command.");
				const attached = new Attachments(getAgentDir(), this.attachmentScope ?? session.sessionId).prepare(command.attachments ?? [], session.model?.input.includes("image") ?? false);
				if (command.behavior === "now") {
					this.presentation.cancelInteractions(); session.abortCompaction(); session.abortBranchSummary();
					await session.abort();
					if (this.closed || this.replacing || this.runtime?.session !== session) throw new Error("Session is unavailable.");
					if (generation !== this.presentation.generation) throw new StaleGeneration();
					if (this.transition) throw new Error("A session transition is in progress.");
				}
				// Preflight reports admission without holding an HTTP request through inference.
				return new Promise<{ accepted: true }>((resolve, reject) => {
					let admitted = false;
					const accept = () => { admitted = true; resolve({ accepted: true }); };
					void session.prompt(command.text + attached.text, {
						images: attached.images.length ? attached.images : undefined,
						source: "interactive", streamingBehavior: command.behavior === "now" ? undefined : command.behavior,
						preflightResult: disposition => {
							if (!disposition) return;
							// Steering sent while the agent works joins the steering already waiting, as one message.
							if (disposition === "queued" && command.behavior === "steer") combineSteering(session);
							accept();
						},
					}).then(() => { if (!admitted) accept(); }).catch(error => {
						if (!admitted) reject(error);
						else this.presentation.notify(error instanceof Error ? error.message : String(error), "error");
					});
					// Registered commands execute before model preflight and can wait for UI.
					// Acknowledge dispatch, not completion of the user's interaction.
					if (registered) accept();
				});
			}
		}
	}

	private measuredContext(session: AgentSession): number | undefined {
		const manager = session.sessionManager, leaf = manager.getLeafId();
		if (this.measured?.manager !== manager || this.measured.leaf !== leaf || this.measured.revision !== this.usageRevision)
			this.measured = { manager, leaf, revision: this.usageRevision, value: measuredContextTokens(manager.buildSessionProjection(), manager.getBranch()) };
		return this.measured.value;
	}

	/**
	 * Once a failed reply is omitted, Pi decides whether to compact from a character estimate that can fall far
	 * short (615,034 for a 920,000-token conversation), so the next request goes out uncompacted and fails.
	 * Compact when the measured context has passed the checkpoint and Pi's estimate has not, unless a failed
	 * compaction holds it back.
	 */
	private async compactMeasuredContext(session: AgentSession): Promise<void> {
		const model = session.model, settings = model && session.settingsManager.getCompactionSettings(model);
		if (!model || !settings?.enabled || this.closed || this.transition || this.runtime?.session !== session || !session.isIdle) return;
		const checkpoint = model.contextWindow - settings.reserveTokens, estimate = session.getContextUsage()?.tokens, measured = this.measuredContext(session);
		if (measured === undefined || measured <= checkpoint || estimate == null || estimate > checkpoint) return;
		if (compactionHeld(session.sessionId, compactionKey(model, settings, session.thinkingLevel))) return;
		this.automaticCompaction = "threshold";
		try { await session.compact(); } catch {} // The failure is recorded in the conversation.
		finally { this.automaticCompaction = undefined; }
		this.presentation.advance();
		this.scheduleSnapshot();
	}

	/**
	 * Antigravity would see only the newest part of a conversation longer than one message, so a conversation switched to
	 * it from another provider is summarised there first (pi-compaction-context antigravity.ts). The model has changed
	 * already when the summary fails.
	 */
	private async summariseForAntigravity(session: AgentSession, model: { provider: string; name: string }, from: string | undefined): Promise<void> {
		if (model.provider !== ANTIGRAVITY || from === ANTIGRAVITY || fitsAntigravity(session)) return;
		const started = Date.now();
		this.automaticCompaction = "antigravity";
		await session.compact().finally(() => { this.automaticCompaction = undefined; }).catch(error => {
			// Work interrupted by the switch doesn't go on with the newest part alone.
			this.holdResume = true;
			const reason = compactionFailure(session.sessionId, started) ?? (error instanceof Error ? error.message : String(error));
			throw new Error(`Switched to ${model.name}, but Antigravity could not summarise the conversation, so it will see only the newest part of it. ${reason}`);
		});
		this.presentation.advance();
	}

	private async change<T>(operation: () => Promise<T>, interrupt = false): Promise<T> {
		if (this.closed) throw new Error("This session is closing.");
		const session = this.runtime!.session;
		if (this.transition || session.isCompacting || this.presentation.snapshot().interactions.some(item => !asksInBackground(item.form))
			|| !interrupt && (this.running || !session.isIdle)) throw new Error("Finish the pending control or interaction before changing this session.");
		const resume = interrupt && (this.running || !session.isIdle);
		this.transition = true;
		this.send({ type: "snapshot", snapshot: this.snapshot() });
		const job = Promise.resolve().then(async () => {
			const learning = this.learning?.close();
			if (resume) await session.abort();
			await learning;
			if (this.closed || this.runtime?.session !== session) throw new Error("This session is closing or changed.");
			if (interrupt && !session.isIdle) throw new Error("Pi started another turn. Retry the setting change.");
			return operation();
		});
		this.transitionJob = job;
		try { return await job; }
		catch (error) {
			if (this.replacing && !this.closed) this.send({ type: "fatal", error: `Session replacement failed: ${String(error)}. Resume saved history to recover.` });
			throw error;
		}
		finally {
			this.transitionJob = undefined; this.transition = false;
			if (!this.closed && !this.replacing && this.runtime?.session === session && this.feed)
				this.learning = this.learnMode(session, this.feed);
			this.scheduleSnapshot();
			// Keep native queues, including image/custom content. Never auto-start idle work
			// or add a second turn if an extension has already started one.
			const hold = this.holdResume;
			this.holdResume = false;
			if (resume && !hold && !this.closed && !this.replacing && this.runtime?.session === session && session.isIdle)
				void session.prompt("Continue", { source: "interactive" }).catch(error =>
					this.presentation.notify(error instanceof Error ? error.message : String(error), "error"));
		}
	}

	private async reload(): Promise<void> {
		return this.change(async () => {
			const session = this.runtime!.session;
			const theme = session.extensionRunner!.createContext().ui.theme;
			this.feed?.reset();
			this.presentation.reset();
			this.failed = false;
			try {
				await session.reload({ beforeSessionStart: async () => {
					session.agent.steeringMode = "all";
					session.extensionRunner!.setUIContext(this.presentation.createUi(theme), "rpc");
				} });
			} catch (error) { this.failed = true; throw error; }
		});
	}

	/** keep: the conversation stays listed and sleeps (sleep.ts), which extensions read as Presentation.closing. */
	close(keep = false, idleGeneration?: string): Promise<void> {
		if (this.closeJob) return this.closeJob;
		// The host saw an earlier snapshot. Check again here without yielding before marking the worker closed.
		if (idleGeneration !== undefined) {
			const session = this.runtime?.session, ui = this.presentation.snapshot();
			if (idleGeneration !== ui.generation || !session?.isIdle || this.running || this.transition || this.replacing
				|| session.agent.hasQueuedMessages() || session.pendingMessageCount || this.queueGuards.get(session)?.pending
				|| ui.interactions.some(item => keep ? !item.settings && !deskKeeps(item) : !asksInBackground(item.form))
				|| workBlockers(undefined, ui.views).length)
				return Promise.reject(new Error(NOT_IDLE));
		}
		this.closed = true;
		this.presentation.closing = keep ? "sleep" : "end";
		this.starting.abort();
		this.closeJob = Promise.resolve().then(async () => {
			clearTimeout(this.snapshotTimer); clearTimeout(this.upgradeTimer);
			this.unsubscribe?.();
			const learning = this.learning?.close();
			this.feed?.close();
			this.presentation.close();
			// Discovery/binding can still own a writer before the runtime is assigned.
			await this.startJob?.catch(() => {});
			try {
				const session = this.runtime?.session;
				if (session) {
					session.abortCompaction(); session.abortBranchSummary();
				}
				const aborting = session?.abort() ?? Promise.resolve();
				void aborting.catch(() => {});
				// Reload/replacement may still be creating the next runtime and owning its writer.
				await this.transitionJob?.catch(() => {});
				await learning;
				// Native shutdown hooks can release tools whose abort is still settling.
				try { await this.runtime?.dispose(); } finally { await aborting; }
			}
			catch (error) {
				this.send({ type: "fatal", error: `Session shutdown failed: ${error instanceof Error ? error.message : String(error)}. Check saved history before resuming.` });
				throw error;
			}
			finally {
				this.unsubscribe?.(); this.feed?.close();
				this.releaseManagers();
				this.reserved?.close(); this.reserved = undefined;
				await this.serviceDrain?.(); this.serviceUsage?.close();
			}
		});
		return this.closeJob;
	}
}
