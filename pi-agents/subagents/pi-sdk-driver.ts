import { join } from "node:path";
import { createStructuredToolExtension, createStructuredSearchExtension } from "../../pi-tools/index.ts";
import { isStructuredCodemode } from "../../pi-tools/mode.ts";
import { describeAgentTools, describeSessionTools } from "../../pi-ui/tool-descriptions.ts";
import {
	createAgentSession,
	createCodemodeExtension,
	createToolSearchExtension,
	createMcpExtension,
	DefaultResourceLoader,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { ensureWorkCoordination } from "../../pi-work-coordination/index.ts";
import { lazyMcpTransports } from "../lazy-mcp.ts";
import { currentProvider } from "../retired-providers.ts";
import { NativeQueueGuard } from "../../pi-work-coordination/native-queue.ts";
import { noticeBatch, noticeBatchContent } from "./notice-batcher.ts";
import { FollowupDelivery, type FollowupInput } from "./followup-delivery.ts";
import outputBudget from "../../pi-output-budget/extensions/index.ts";
import { contextLeft } from "../../pi-compaction-context/extensions/context-left.ts";
import requestTracing from "../../pi-codex-wire/extensions/request-trace.ts";
import nativeCompaction, { inheritCompactor, guardCheckpointContext } from "../../pi-codex-wire/extensions/native-compaction.ts";
import { PERSISTENT_TOOLS } from "../../pi-codex-wire/extensions/persistent.ts";
import { loadChildToolExtensions } from "./child-tool-extensions.ts";
import type { Provider } from "@earendil-works/pi-ai";
import type {
	ChildDriver,
	ChildDriverFactory,
	RunOutcome,
	RuntimeHost,
	ParentNotice,
} from "./subagent-runtime.ts";
import { undispatchedNotices } from "./subagent-runtime.ts";
import { reduceSessionUsage } from "../../pi-session-usage/index.ts";
import { ServiceUsage } from "../../pi-service-usage/index.ts";
import { trackServiceModels } from "../../pi-service-usage/models.ts";
import type { PresentationScope } from "../../pi-ui/index.ts";

type AgentMessage = AgentSession["messages"][number];

/** Summarizer requests may omit sessionId; never fall back to the root thread. */
const MCP_WAIT_MS = 15_000;
/** How long attend waits for a turn the child's own extensions start. */
const OWN_TURN_MS = 20_000;
const isMcpTool = (name: string) => name.startsWith("mcp__");

export function bindChildProvider(provider: Provider, sessionId: string): Provider {
	const bound: Provider = {
		...provider,
		getModels: provider.getModels.bind(provider),
		...(provider.refreshModels ? { refreshModels: provider.refreshModels.bind(provider) } : {}),
		...(provider.filterModels ? { filterModels: provider.filterModels.bind(provider) } : {}),
		...(provider.fetchDeferred ? { fetchDeferred: provider.fetchDeferred.bind(provider) } : {}),
		...(provider.cancelDeferred ? { cancelDeferred: provider.cancelDeferred.bind(provider) } : {}),
		stream: (model, context, options) => {
			guardCheckpointContext(context, model.provider, options?.sessionId ?? sessionId);
			return provider.stream(model, context, { ...options, sessionId: options?.sessionId ?? sessionId } as typeof options);
		},
		streamSimple: (model, context, options) => {
			guardCheckpointContext(context, model.provider, options?.sessionId ?? sessionId);
			return provider.streamSimple(model, context, { ...options, sessionId: options?.sessionId ?? sessionId });
		},
	};
	inheritCompactor(provider, bound);
	return bound;
}

const CHILD_CONTEXT = `You are a delegated subagent. Tools follow the parent's enabled selection and execute in your own session. Actual permissions, project trust and direct-human approval requirements still apply; you cannot grant yourself authority. Work independently in the shared working directory. Background children continue after you start them.`;
// Each message wakes the agent that started the helper, so a helper that sent every finding interrupted it a dozen times.
const MESSAGE_CONTEXT = `Your final answer reaches the agent that started you automatically: put your findings there. Message it with agent_send (its path is yours without the last part) only when it must act before you finish.`;

export function childSystemContext(mode: "continuable" | "one-shot", humanUi = false): string {
	const human = humanUi ? "Use ask_user for questions that need a human answer." : "Send questions requiring human input to your direct parent.";
	return `${CHILD_CONTEXT} ${human}${mode === "continuable" ? ` ${MESSAGE_CONTEXT}` : ""}`;
}

function assistantText(message: AgentMessage): string {
	if (message.role !== "assistant") return "";
	return message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function latestAssistant(messages: readonly AgentMessage[]): AgentMessage | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "assistant") return message;
	}
	return undefined;
}

export function outcomeFrom(
	messages: readonly AgentMessage[],
	streamed: string,
	additionalEntries: readonly unknown[] = [],
): RunOutcome {
	const terminal = latestAssistant(messages);
	let outputMessage: AgentMessage | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "assistant" && assistantText(message)) {
			outputMessage = message;
			break;
		}
	}
	const measured = reduceSessionUsage([
		...messages.map(message => ({ type: "message", message })),
		...additionalEntries,
	]);
	const usage = measured.usage ? { ...measured.usage, contextTokens: measured.contextTokens } : undefined;
	if (!terminal || terminal.role !== "assistant") {
		return { output: streamed, stopReason: "error", errorMessage: "child produced no assistant message", ...(usage ? { usage } : {}) };
	}
	const output = (outputMessage ? assistantText(outputMessage) : "") || streamed;
	const stopReason: RunOutcome["stopReason"] =
		terminal.stopReason === "stop"
			? "completed"
			: terminal.stopReason === "length"
				? "max-tokens"
				: terminal.stopReason === "aborted"
					? "aborted"
					: "error";
	const unsupportedReason = stopReason === "error" && terminal.stopReason !== "error"
		? `child stopped with non-final reason ${terminal.stopReason}`
		: undefined;
	return {
		output,
		stopReason,
		...(terminal.errorMessage || unsupportedReason
			? { errorMessage: terminal.errorMessage ?? unsupportedReason }
			: {}),
		usage,
	};
}

class PiSdkChildDriver implements ChildDriver {
	subscribeTranscript(listener: Parameters<NonNullable<ChildDriver["subscribeTranscript"]>>[0]): () => void {
		return this.session.subscribe(listener);
	}
	private readonly session: AgentSession;
	private readonly extensionErrors: string[];
	private currentActivity = "idle";
	private runAbort?: AbortController;
	private disposal?: Promise<void>;
	private readonly noticeIds = new Set<string>();
	private readonly presentation?: PresentationScope;
	private readonly followups: FollowupDelivery;
	private readonly serviceUsage: ServiceUsage;
	private readonly settleServices: () => Promise<void>;
	/** The entries the session had when it opened, before its extensions could start a turn (attend). */
	private readonly openedWith: Set<string>;

	constructor(session: AgentSession, extensionErrors: string[], followups: FollowupDelivery, agentDir: string, presentation?: PresentationScope) {
		this.session = session;
		this.openedWith = new Set(session.sessionManager.getEntries().map(entry => entry.id));
		this.serviceUsage = new ServiceUsage(agentDir);
		this.settleServices = trackServiceModels(session.modelRuntime, this.serviceUsage, text => console.error(text));
		this.followups = followups;
		this.extensionErrors = extensionErrors;
		this.presentation = presentation;
		// Install before bindExtensions emits session_start, including deferred custom context.
		// Installs itself on the session (prompt admission while held for an update); nothing here reads it.
		new NativeQueueGuard(session, () => !!this.presentation?.suspended);
	}

	get sessionFile(): string | undefined {
		return this.session.sessionFile;
	}

	get isRunning(): boolean {
		return this.runAbort !== undefined || this.session.isStreaming;
	}

	get activity(): string {
		return this.currentActivity;
	}

	subscribeActivity(listener: () => void): () => void {
		return this.session.subscribe((event) => {
			const previous = this.currentActivity;
			if (event.type === "tool_execution_start")
				this.currentActivity = `tool: ${event.toolName}`;
			else if (event.type === "message_update") this.currentActivity = "responding";
			else if (event.type === "auto_retry_start") this.currentActivity = "retrying";
			else if (event.type === "compaction_start") this.currentActivity = "compacting";
			else if (event.type === "agent_start") this.currentActivity = "working";
			else if (event.type === "agent_settled") this.currentActivity = "idle";
			if (this.currentActivity !== previous) listener();
		});
	}

	enqueueFollowup(input: FollowupInput): void { this.followups.enqueue(input); }

	receiveNotice(notice: ParentNotice): void {
		this.receiveNotices([notice]);
	}

	receiveNotices(notices: ParentNotice[]): void {
		notices = notices.filter((notice) => !this.noticeIds.has(notice.messageId));
		if (!notices.length) return;
		for (const notice of notices) this.noticeIds.add(notice.messageId);
		void this.session.sendCustomMessage({
			customType: "pi-subagents/notice",
			content: noticeBatchContent(notices),
			display: true,
			details: noticeBatch(notices),
		}, { deliverAs: "steer", triggerTurn: false }).catch(() => {
			for (const notice of notices) this.noticeIds.delete(notice.messageId);
			// The individual durable receipts remain replayable; never emit an
			// unhandled rejection from the SDK's asynchronous append API.
			this.currentActivity = "notice delivery failed; durable receipt retained";
		});
	}

	async prompt(message: string): Promise<RunOutcome> {
		if (this.extensionErrors.length) throw new Error(`Child extension lifecycle failed: ${this.extensionErrors.join("; ")}`);
		const abort = this.runAbort = new AbortController();
		const finalized: AgentMessage[] = [];
		const priorEntries = new Set(this.session.sessionManager.getEntries().map((entry) => entry.id));
		let streamed = "";
		const collectOutcome = () => outcomeFrom(finalized, streamed,
			this.session.sessionManager.getEntries().filter(entry => !priorEntries.has(entry.id) && entry.type !== "message"));
		const unsubscribe = this.session.subscribe((event) => {
			if (event.type === "message_end" && (event.message.role === "assistant" || event.message.role === "toolResult"))
				finalized.push(event.message);
			if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta"
			)
				streamed += event.assistantMessageEvent.delta;
		});
		let outcome: RunOutcome | undefined;
		try {
			// The child may be in a turn this queue didn't start, such as one its own watch woke; prompting then would fail
			// with "Agent is already processing", and the message would be reported as the child settling with an error.
			if (!this.session.isIdle) await Promise.race([this.session.waitForIdle(), new Promise(resolve => abort.signal.addEventListener("abort", resolve, { once: true }))]);
			if (abort.signal.aborted) throw new Error("Interrupted before the message was delivered.");
			await this.session.prompt(message, { expandPromptTemplates: false, source: "extension" });
			outcome = collectOutcome();
			if (this.extensionErrors.length) {
				outcome.stopReason = "error";
				outcome.errorMessage = `Child extension lifecycle failed: ${this.extensionErrors.join("; ")}`;
			}
			if (abort.signal.aborted) { outcome.stopReason = "aborted"; delete outcome.errorMessage; }
			return outcome;
		} catch (error) {
			outcome = { ...collectOutcome(), stopReason: abort.signal.aborted ? "aborted" : "error",
				errorMessage: abort.signal.aborted ? undefined : error instanceof Error ? error.message : String(error) };
			return outcome;
		} finally {
			const consumed = this.followups.finish();
			if (outcome && consumed.length) outcome.consumedFollowups = consumed;
			this.runAbort = undefined;
			unsubscribe();
		}
	}

	async attend(onStart: () => void): Promise<RunOutcome | undefined> {
		const abort = this.runAbort = new AbortController();
		const since = () => this.session.sessionManager.getEntries().filter(entry => !this.openedWith.has(entry.id));
		// The watch puts its news in as the session starts, while the driver is still being opened, so its turn may have
		// started, or even ended, by now; with input waiting, the watch tries again a few seconds later.
		const replied = () => since().some(entry => entry.type === "message" && entry.message.role === "assistant");
		try {
			for (const end = Date.now() + OWN_TURN_MS; this.session.isIdle && !replied() && Date.now() < end && !abort.signal.aborted;)
				await new Promise(resolve => setTimeout(resolve, 250));
			if (this.session.isIdle && !replied()) return undefined;
			onStart();
			if (!this.session.isIdle) await Promise.race([this.session.waitForIdle(), new Promise(resolve => abort.signal.addEventListener("abort", resolve, { once: true }))]);
			const entries = since();
			const messages = entries.flatMap(entry => entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult") ? [entry.message] : []);
			const outcome = outcomeFrom(messages, "", entries.filter(entry => entry.type !== "message"));
			if (abort.signal.aborted) { outcome.stopReason = "aborted"; delete outcome.errorMessage; }
			return outcome;
		} finally {
			this.runAbort = undefined;
		}
	}

	interrupt(): void {
		this.runAbort?.abort();
		this.presentation?.cancelInteractions();
		void this.session.abort();
	}

	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.runAbort?.abort();
		this.disposal = (async () => {
			const priorErrors = this.extensionErrors.length;
			try {
				await this.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
				const failures = this.extensionErrors.slice(priorErrors);
				if (failures.length) throw new Error(`Child shutdown failed: ${failures.join("; ")}`);
			}
			finally {
				this.presentation?.close(); this.session.dispose();
				await this.session.modelRuntime.dispose();
				await this.settleServices(); this.serviceUsage.close();
			}
		})();
		return this.disposal;
	}
}

/** Runtime queues own tasks; this in-process driver owns explicit event waits. */
export class PiSdkDriverFactory implements ChildDriverFactory {
	private readonly host: RuntimeHost;

	constructor(host: RuntimeHost) {
		this.host = host;
	}

	private createModelRuntime(signal: AbortSignal): Promise<ModelRuntime> {
		return ModelRuntime.create({
			signal,
			authPath: join(this.host.agentDir, "auth.json"),
			modelsPath: join(this.host.agentDir, "models.json"),
		});
	}

	async open(input: Parameters<ChildDriverFactory["open"]>[0]): Promise<ChildDriver> {
		input.signal.throwIfAborted();
		const ref = { ...input.descriptor.model, provider: currentProvider(input.descriptor.model.provider) };
		const model = this.host.resolveModel(ref);
		if (!model)
			throw new Error(`cannot restore child model ${ref.provider}/${ref.id}`);
		// Each activation gets current credential and provider state. Sharing one
		// ModelRuntime across durable children leaves OAuth state stale after the
		// parent refreshes or replaces credentials.
		const modelRuntime = await this.createModelRuntime(input.signal);
		// The driver disposes it with the child. Dispose waits for a sign-in renewal under way: exiting before its new
		// refresh token is stored would lose the sign-in.
		try { return await this.openWith(input, ref, model, modelRuntime); }
		catch (error) { await modelRuntime.dispose(); throw error; }
	}

	private async openWith(input: Parameters<ChildDriverFactory["open"]>[0], ref: { provider: string; id: string },
		model: NonNullable<ReturnType<RuntimeHost["resolveModel"]>>, modelRuntime: ModelRuntime): Promise<ChildDriver> {
		await this.host.prepareModelRuntime?.(ref, modelRuntime, input.signal);
		const provider = modelRuntime.getProvider(ref.provider);
		const boundProvider = provider && bindChildProvider(provider, input.descriptor.childSessionId);
		if (boundProvider) {
			inheritCompactor(modelRuntime.getRegisteredNativeProvider(ref.provider), boundProvider);
			modelRuntime.registerNativeProvider(boundProvider);
		}
		input.signal.throwIfAborted();
		const projectTrusted = input.descriptor.projectTrusted && this.host.isProjectTrusted();
		const settingsManager = SettingsManager.create(
			input.descriptor.cwd,
			this.host.agentDir,
			{ projectTrusted },
		);
		const customTools = [...input.customTools];
		const customToolNames = customTools.map((tool) => tool.name);
		// A tool its host registers inline, such as Desk's Home tools, belongs to that conversation: no source file can
		// rebuild it in a child, so the child gets the parent's other tools and its own versions of the agent tools.
		const parentTools = this.host.getToolInfo?.();
		const parentOnly = new Set((parentTools ?? []).filter(tool => tool.sourceInfo?.source !== "builtin"
			&& tool.sourceInfo?.path.startsWith("<inline:") && !customToolNames.includes(tool.name)).map(tool => tool.name));
		// Persistent mode is the conversation's own, as in Codex (root_capabilities_restricted): helpers get none of its tools.
		for (const name of PERSISTENT_TOOLS) parentOnly.add(name);
		const toolInfo = parentTools?.filter(tool => !parentOnly.has(tool.name));
		// Absence from getAllTools can mean an explicit SDK exclusion, not a
		// child-only capability. Only the caller may declare intrinsic tools.
		const childOnlyTools = (input.intrinsicToolNames ?? (!toolInfo ? customToolNames : []))
			.filter((name) => customToolNames.includes(name));
		const enabledTools = () => [...new Set([
			...(this.host.getActiveToolNames?.() ?? input.descriptor.toolNames).filter(name => !parentOnly.has(name)),
			...childOnlyTools,
		])];
		const inheritedExtensions = await loadChildToolExtensions({
			tools: toolInfo ?? [],
			policies: this.host.getChildPolicySources?.(),
			handledToolNames: customToolNames,
			signal: input.signal,
			projectTrusted,
			getFlag: this.host.getFlag ? (name) => this.host.getFlag!(name) : undefined,
		});
		const localDenied = new Set<string>();
		const extensionErrors: string[] = [];
		let factoryFailure: unknown;
		const checkProvider = () => {
			if (ref.provider === "openai-codex" && modelRuntime.getRegisteredNativeProvider(ref.provider) !== boundProvider) {
				throw new Error("A child tool extension replaced the required Codex Wire provider.");
			}
		};
		const presentation = this.host.createPresentation?.(input.descriptor);
		const structured = toolInfo?.some(isStructuredCodemode);
		const followups = new FollowupDelivery(input.sessionManager, input.onFollowupDelivered);
		const loader = new DefaultResourceLoader({
			cwd: input.descriptor.cwd,
			agentDir: this.host.agentDir,
			settingsManager,
			noExtensions: true,
			additionalExtensionPaths: [...new Set((toolInfo ?? [])
				.map(tool => tool.sourceInfo?.path)
				.filter((path): path is string => !!path && ["builtin:codemode", "builtin:tool-search", "builtin:mcp"].includes(path)))],
			extensionFactories: [
				{ name: "codemode", builtin: true, replaceable: true, factory: structured ? createStructuredToolExtension() : createCodemodeExtension() },
				{ name: "tool-search", builtin: true, replaceable: true, factory: structured ? createStructuredSearchExtension() : createToolSearchExtension() },
				{ name: "mcp", builtin: true, replaceable: true, factory: createMcpExtension({ createTransport: await lazyMcpTransports() }) },
				...(presentation ? [{ name: "child-presentation", factory: (pi: ExtensionAPI) => presentation.install(pi) }] : []),
				{ name: "work-coordination", factory: (pi) => ensureWorkCoordination(pi, { child: true }) },
				{ name: "followup-delivery", factory: (pi) => followups.install(pi) },
				...inheritedExtensions.map((extension) => ({ name: extension.name, factory: async (pi: ExtensionAPI) => {
					const factory = typeof extension === "function" ? extension : extension.factory;
					const setActiveTools: ExtensionAPI["setActiveTools"] = (names) => {
						const selected = new Set(names);
						for (const name of pi.getActiveTools()) if (!selected.has(name)) localDenied.add(name);
						for (const name of selected) localDenied.delete(name);
						pi.setActiveTools(names.filter((name) => enabledTools().includes(name)));
					};
					try {
						await factory(new Proxy(pi, { get(target, property, receiver) {
							return property === "setActiveTools" ? setActiveTools : Reflect.get(target, property, receiver);
						} }));
					} catch (error) {
						// Keep registered shutdown hooks until the child runner can
						// release partial initialization with a real child context.
						factoryFailure = error;
					}
				} })),
				...(!toolInfo ? [{ name: "output-budget", factory: outputBudget }] : []),
				// After every factory that adds to a tool result, so its count covers what they added.
				{ name: "context-left", factory: contextLeft },
				{ name: "request-tracing", factory: requestTracing },
				{ name: "native-compaction", factory: (pi) => nativeCompaction(pi, settingsManager) },
				{ name: "parent-tool-selection", factory: (pi) => {
					const syncTools = () => {
						checkProvider();
						const available = new Set(pi.getAllTools().map((tool) => tool.name));
						pi.setActiveTools(extensionErrors.length ? [] : enabledTools().filter((name) => available.has(name) && !localDenied.has(name)));
					};
					pi.on("session_start", syncTools);
					pi.on("before_agent_start", syncTools);
					pi.on("context", syncTools);
					pi.on("before_provider_headers", checkProvider);
					pi.on("tool_call", (event) => {
						checkProvider();
						if (extensionErrors.length) return { block: true, reason: `Child extension lifecycle failed: ${extensionErrors.join("; ")}` };
						const callable = event.parentToolCallId && this.host.getToolInfo?.().some(tool =>
							tool.name === event.toolName && ["codemode", "deferred"].includes(tool.exposure ?? ""));
						if (!enabledTools().includes(event.toolName) && !callable) {
							return { block: true, reason: `Tool "${event.toolName}" is not enabled in the parent session.` };
						}
						if (localDenied.has(event.toolName)) {
							return { block: true, reason: `Tool "${event.toolName}" is disabled by a child extension policy.` };
						}
					});
				} },
			],
			noThemes: true,
			appendSystemPromptOverride: (base) => [
				...base,
				childSystemContext(input.descriptor.mode, !!presentation),
				`Your agent: ${input.taskPath ?? input.descriptor.childSessionId}. Parent: ${input.parentTaskPath ?? input.descriptor.parentSessionId}.`,
			],
		});
		const cleanupUnbound = async () => {
			const loaded = loader.getExtensions();
			const runner = new ExtensionRunner(loaded.extensions, loaded.runtime,
				input.descriptor.cwd, input.sessionManager, new ModelRegistry(modelRuntime));
			runner.setUIContext(undefined, "json");
			try { await runner.emit({ type: "session_shutdown", reason: "quit" }); }
			finally { runner.invalidate(); }
		};
		let session: AgentSession;
		try {
			await loader.reload();
			input.signal.throwIfAborted();
			if (factoryFailure) throw factoryFailure;
			const loadErrors = loader.getExtensions().errors;
			if (loadErrors.length) throw new Error(`Cannot load child tool extensions: ${loadErrors.map((error) => `${error.path}: ${error.error}`).join("; ")}`);
			({ session } = await createAgentSession({
			cwd: input.descriptor.cwd,
			agentDir: this.host.agentDir,
			model,
			thinkingLevel: input.descriptor.thinkingLevel,
			modelRuntime,
			settingsManager,
			resourceLoader: loader,
			sessionManager: input.sessionManager,
			customTools,
			// `tools` is an immutable SDK allowlist, not merely initial selection.
			// Keep the registry available and enforce the live parent selection
			// through the session's public active-tool API and tool-call gate.
			noTools: "builtin",
			}));
		} catch (error) {
			try { await cleanupUnbound(); } finally { presentation?.close(); }
			throw error;
		}
		// Child calls carry a one-line description for the user, like the parent's.
		describeAgentTools(session.agent.state as never); describeSessionTools(session);
		const driver = new PiSdkChildDriver(session, extensionErrors, followups, this.host.agentDir, presentation);
		try {
			session.setActiveToolsByName(enabledTools());
			await session.bindExtensions({ mode: presentation ? "rpc" : "json",
				...(presentation ? { uiContext: presentation.ui } : {}),
				onError: (error) => {
				if (extensionErrors.length < 16) extensionErrors.push(`${error.extensionPath}: ${error.error}`);
			} });
			checkProvider();
			if (extensionErrors.length) throw new Error(`Child extension lifecycle failed: ${extensionErrors.join("; ")}`);
			const missingTools = () => {
				const available = new Set(session.getAllTools().map((tool) => tool.name));
				return enabledTools().filter((name) => !available.has(name));
			};
			// MCP servers connect in the background once the child starts, and register their tools only then.
			// Wait for them; one that never connects leaves its tools out, still loadable later through tool_search.
			let missing = missingTools();
			if (missing.some(isMcpTool)) {
				for (const deadline = Date.now() + MCP_WAIT_MS; missing.some(isMcpTool) && Date.now() < deadline;) {
					await new Promise((resolve) => setTimeout(resolve, 200));
					input.signal.throwIfAborted();
					missing = missingTools();
				}
				session.setActiveToolsByName(enabledTools().filter((name) => !missing.includes(name)));
			}
			const unavailable = missing.filter((name) => !isMcpTool(name));
			if (unavailable.length) throw new Error(`Parent tools could not be recreated in the child: ${unavailable.join(", ")}`);
		} catch (error) {
			await driver.dispose();
			throw error;
		}
		if (input.signal.aborted) {
			await driver.dispose();
			input.signal.throwIfAborted();
		}
		const recovered = undispatchedNotices(input.sessionManager.getBranch());
		if (recovered.length) driver.receiveNotices(recovered);
		return driver;
	}
}
