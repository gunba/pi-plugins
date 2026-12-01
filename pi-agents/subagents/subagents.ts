import { randomUUID } from "node:crypto";
import { SESSION_USAGE_CHANGED } from "../../pi-session-usage/index.ts";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ModelRuntime,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type {
	ApiKeyAuth,
	AuthResult,
	ModelAuth,
	Provider,
} from "@earendil-works/pi-ai";
import { PiSdkDriverFactory } from "./pi-sdk-driver.ts";
import { childPolicySources } from "./child-policies.ts";
import {
	SubagentDashboard,
	type DashboardAction,
	type DashboardSnapshot,
} from "./subagent-dashboard.ts";
import {
	LAUNCH_ENTRY,
	BACKGROUND_USAGE_ENTRY,
	NOTICE_ENTRY,
	undispatchedNotices,
	SubagentRuntime,
	type ModelRef,
	type ParentNotice,
	type ParentInvocation,
	type RuntimeHost,
} from "./subagent-runtime.ts";
import { createSubagentToolDefinitions } from "./subagent-tools.ts";
import { readSessionTranscript } from "./session-transcript.ts";
import { ConversationModelPermissions } from "./model-permissions.ts";
import { requireCodexWire } from "../../pi-codex-wire/extensions/required.ts";
import { inheritCompactor } from "../../pi-codex-wire/extensions/native-compaction.ts";
import { ensureWorkCoordination } from "../../pi-work-coordination/index.ts";
import { nativePromptPreparing } from "../../pi-work-coordination/native-queue.ts";
import { NoticeBatcher, noticeBatch, noticeBatchContent } from "./notice-batcher.ts";
import { ensureWorkUi, type WorkUiSource } from "../../pi-work-ui/index.ts";
import { subagentWorkSection } from "../../pi-work-ui/sections.ts";
import { getPresentation } from "../../pi-ui/index.ts";
import { SubagentPresentation } from "./presentation.ts";
import { ACTIVE_LIMIT_ENTRY, parseActiveLimit, savedActiveLimit } from "./limits.ts";
import { effortSetting } from "../../pi-effort/src/shared.ts";
import { WATCH_NEWS } from "../../pi-watch/tool.ts";


function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function activeLaunchIds(ctx: ExtensionContext): Set<string> {
	const parentSessionId = ctx.sessionManager.getSessionId();
	const ids = new Set<string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (
			entry.type !== "custom" ||
			entry.customType !== LAUNCH_ENTRY ||
			!isRecord(entry.data)
		)
			continue;
		if (
			entry.data.parentSessionId === parentSessionId &&
			typeof entry.data.childId === "string"
		)
			ids.add(entry.data.childId);
	}
	return ids;
}

function noticeLabel(notice: ParentNotice): string {
	return `${notice.kind} · ${notice.childId.slice(0, 8)}`;
}

export type CachedProviderAuth = {
	apiKey?: string;
	headers: Record<string, string | null>;
};

const AUTH_HEADER_NAMES = new Set([
	"authorization",
	"api-key",
	"x-api-key",
	"x-goog-api-key",
	"cf-aig-authorization",
	"chatgpt-account-id",
]);

/** Keep only request authentication material, in memory, for immediate child inheritance. */
export function captureProviderAuth(
	headers: Record<string, string | null>,
	apiKey?: string,
): CachedProviderAuth | undefined {
	const captured: Record<string, string | null> = {};
	let capturedApiKey = apiKey;
	for (const [name, value] of Object.entries(headers)) {
		const normalized = name.toLowerCase();
		if (!AUTH_HEADER_NAMES.has(normalized) || value === null) continue;
		captured[normalized] = value;
		if (!capturedApiKey && normalized === "authorization") {
			const match = /^Bearer\s+(.+)$/i.exec(value.trim());
			if (match?.[1]) capturedApiKey = match[1];
		}
	}
	if (!capturedApiKey && Object.keys(captured).length === 0) return undefined;
	return {
		...(capturedApiKey ? { apiKey: capturedApiKey } : {}),
		headers: captured,
	};
}

function providerWithRequestAuth(
	provider: Provider,
	requestAuth: ModelAuth,
	env: AuthResult["env"],
): Provider {
	const original = provider.auth.apiKey;
	const apiKey: ApiKeyAuth = {
		name: original?.name ?? `${provider.name} parent-session authentication`,
		...(original?.login ? { login: original.login.bind(original) } : {}),
		async check() {
			return { type: "api_key", source: "parent session" };
		},
		async resolve() {
			return {
				auth: requestAuth,
				...(env && Object.keys(env).length > 0 ? { env } : {}),
				source: "parent session",
			};
		},
	};
	return {
		id: provider.id,
		name: provider.name,
		baseUrl: provider.baseUrl,
		headers: provider.headers,
		auth: { ...provider.auth, apiKey },
		getModels: () => provider.getModels(),
		...(provider.refreshModels
			? { refreshModels: provider.refreshModels.bind(provider) }
			: {}),
		...(provider.filterModels
			? { filterModels: provider.filterModels.bind(provider) }
			: {}),
		stream: provider.stream.bind(provider),
		streamSimple: provider.streamSimple.bind(provider),
		...(provider.fetchDeferred
			? { fetchDeferred: provider.fetchDeferred.bind(provider) }
			: {}),
		...(provider.cancelDeferred
			? { cancelDeferred: provider.cancelDeferred.bind(provider) }
			: {}),
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function inheritProviderRuntime(
	ctx: Pick<ExtensionContext, "modelRegistry">,
	ref: ModelRef,
	modelRuntime: ModelRuntime,
	fallback?: CachedProviderAuth,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	const provider = ctx.modelRegistry.getProvider(ref.provider);
	if (!model || !provider)
		throw new Error(`cannot resolve parent provider ${ref.provider}/${ref.id}`);

	// Preserve native OAuth refresh. API-key inheritance below must instead
	// use the parent's effective credential, even when the child store resolves.
	inheritCompactor(ctx.modelRegistry.getRegisteredNativeProvider(ref.provider), provider);
	modelRuntime.registerNativeProvider(provider);
	const childModel = modelRuntime.getModel(ref.provider, ref.id);
	if (!childModel)
		throw new Error(`cannot restore child model ${ref.provider}/${ref.id}`);
	const modelAuth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	let providerAuth: Awaited<ReturnType<typeof ctx.modelRegistry.getProviderAuth>>;
	let providerAuthError: string | undefined;
	try {
		providerAuth = await ctx.modelRegistry.getProviderAuth(ref.provider);
	} catch (error) {
		providerAuthError = errorMessage(error);
	}
	if (providerAuth?.source === "OAuth") {
		const childAuth = await modelRuntime.getAuth(childModel, { signal });
		if (childAuth?.source !== "OAuth" || childAuth.auth.apiKey !== providerAuth.auth.apiKey)
			throw new Error(`cannot inherit OAuth for ${ref.provider}: parent and child must resolve the same OAuth credential store`);
		return;
	}
	const apiKey =
		(modelAuth.ok ? modelAuth.apiKey : undefined) ??
		providerAuth?.auth.apiKey ??
		fallback?.apiKey;
	const headers = {
		...fallback?.headers,
		...provider.headers,
		...providerAuth?.auth.headers,
		...(modelAuth.ok ? modelAuth.headers : undefined),
	};
	const env = {
		...providerAuth?.env,
		...(modelAuth.ok ? modelAuth.env : undefined),
	};
	const baseUrl =
		(modelAuth.ok ? modelAuth.baseUrl : undefined) ??
		providerAuth?.auth.baseUrl ??
		provider.baseUrl;
	const requestAuth: ModelAuth = {
		...(apiKey ? { apiKey } : {}),
		...(Object.keys(headers).length > 0 ? { headers } : {}),
		...(baseUrl ? { baseUrl } : {}),
	};
	if (!apiKey) {
		const reason =
			providerAuthError ??
			(modelAuth.ok
				? `no request credential is available for ${ref.provider}`
				: modelAuth.error);
		throw new Error(`cannot inherit authentication for ${ref.provider}: ${reason}`);
	}

	// Runtime API keys and effective request configuration take precedence over
	// shared stored keys. This override is in memory and rebuilt on activation.
	const authenticated = providerWithRequestAuth(provider, requestAuth, env);
	inheritCompactor(provider, authenticated);
	modelRuntime.registerNativeProvider(authenticated);
	await modelRuntime.setRuntimeApiKey(ref.provider, apiKey, { signal });
	const inheritedModel = modelRuntime.getModel(ref.provider, ref.id);
	if (!inheritedModel || !(await modelRuntime.getAuth(inheritedModel, { signal })))
		throw new Error(`cannot inherit authentication for ${ref.provider}`);
}

function deliveredRootNoticeIds(ctx: ExtensionContext): Set<string> {
	const ids = new Set<string>();
	for (const entry of ctx.sessionManager.getBranch()) {
		if (
			entry.type === "custom" &&
			entry.customType === NOTICE_ENTRY &&
			isRecord(entry.data) &&
			typeof entry.data.messageId === "string"
		) ids.add(entry.data.messageId);
	}
	return ids;
}

/** DSH-style SDK subagents. */
/** The prompt-free nudge that starts a turn for reports the conversation hasn't read. */
export const REPORTS_WAKE = "pi-subagents/reports-wake";

/** True when reports were appended after the conversation's last reply, so it has not read them. */
export function unreadReports(branch: readonly SessionEntry[]): boolean {
	for (let at = branch.length - 1; at >= 0; at--) {
		const entry = branch[at]!;
		if (entry.type === "custom_message" && entry.customType === "pi-subagents/notice") return true;
		if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "user")) return false;
	}
	return false;
}

export default function subagents(pi: ExtensionAPI): void {
	ensureWorkCoordination(pi);
	const workUi = ensureWorkUi(pi);
	let activityUi: WorkUiSource | undefined;
	let closeDashboard: (() => void) | undefined;
	let runtime: SubagentRuntime | undefined;
	let presentation: SubagentPresentation | undefined;
	let notices: NoticeBatcher | undefined;
	let unsubscribeRuntime: (() => void) | undefined;
	let modelPermissions: ConversationModelPermissions | undefined;
	const feed: string[] = [];
	const providerAuth = new Map<string, CachedProviderAuth>();

	const requireRuntime = (): SubagentRuntime => {
		if (!runtime) throw new Error("subagent runtime is not initialized");
		return runtime;
	};

	const updateActivity = (source: WorkUiSource, active: SubagentRuntime): void => {
		if (runtime !== active) return;
		presentation?.refresh();
		const section = subagentWorkSection(active.snapshot());
		source.set(section ? { ...section, manage: { label: "Manage", run: ctx => handleSubagents("", ctx) } } : undefined);
	};

	const dashboardSnapshot = (selectedId?: string): DashboardSnapshot => {
		const active = requireRuntime();
		const transcript = readSessionTranscript(
			selectedId ? active.getSessionFile(selectedId) : undefined,
		);
		return {
			rootSessionId: active.host.rootSessionId,
			agents: active.snapshot(),
			feed: feed.slice(-8),
			transcript: transcript.lines,
			...(transcript.error ? { transcriptError: transcript.error } : {}),
		};
	};

	const stopRuntime = async (): Promise<void> => {
		presentation?.close();
		presentation = undefined;
		const active = runtime;
		runtime = undefined;
		const close = closeDashboard;
		closeDashboard = undefined;
		try { close?.(); } catch (error) { console.warn("Subagent dashboard close failed:", error); }
		activityUi?.dispose();
		activityUi = undefined;
		notices?.close();
		notices = undefined;
		modelPermissions?.dispose();
		modelPermissions = undefined;
		unsubscribeRuntime?.();
		unsubscribeRuntime = undefined;
		await active?.shutdown();
	};

	const startRuntime = async (ctx: ExtensionContext): Promise<void> => {
		await stopRuntime();
		const activity = activityUi = workUi.source("subagents");
		const permissions = modelPermissions = new ConversationModelPermissions(getAgentDir(), ctx.sessionManager.getSessionId(), {
			available: ctx.mode === "tui" || ctx.mode === "rpc",
			confirm: (title, message, options) => ctx.ui.confirm(title, message, options),
		});
		const launches = activeLaunchIds(ctx);
		const rootNotices = deliveredRootNoticeIds(ctx);
		const billed = new Set(ctx.sessionManager.getEntries().flatMap((entry) =>
			entry.type === "custom" && entry.customType === BACKGROUND_USAGE_ENTRY && isRecord(entry.data)
				? [`${entry.data.childId}:${entry.data.messageId}`] : []));
		const recoveredNotices = undispatchedNotices(ctx.sessionManager.getBranch());
		const remote = getPresentation(pi);
		notices = new NoticeBatcher((batch) => {
			// A working conversation reads reports at its next model call; an idle one is woken by them, unless Jordan's
			// prompt is being prepared, which then reads them.
			const idle = ctx.isIdle() && !ctx.hasPendingMessages() && !nativePromptPreparing(ctx.sessionManager)
				&& !created?.holdsReports(ctx.sessionManager.getSessionId(), batch);
			pi.sendMessage({
				customType: "pi-subagents/notice",
				content: noticeBatchContent(batch),
				display: true,
				details: noticeBatch(batch),
			}, { deliverAs: "steer", triggerTurn: idle });
		}, (error) => ctx.ui.notify(`Subagent notice delivery failed; receipts remain recoverable: ${error instanceof Error ? error.message : String(error)}`, "error"));
		notices.setPaused(!!remote?.suspended);
		const host: RuntimeHost = {
			rootSessionId: ctx.sessionManager.getSessionId(),
			rootSessionFile: ctx.sessionManager.getSessionFile(),
			cwd: ctx.cwd,
			agentDir: getAgentDir(),
			activeRootLaunchIds: launches,
			isProjectTrusted: () => ctx.isProjectTrusted(),
			getRootStatus: () => ctx.isIdle() ? "idle" : "running",
			isSuspended: () => !!remote?.suspended,
			getActiveToolNames: () => pi.getActiveTools(),
			getToolInfo: () => pi.getAllTools(),
			getChildPolicySources: () => childPolicySources(pi),
			getFlag: (name) => pi.getFlag(name),
			...(getPresentation(pi)?.createScope ? {
				createPresentation: descriptor => getPresentation(pi)!.createScope!(descriptor.childSessionId, descriptor.label),
			} : {}),
			recordActiveLimit(maxActive) { pi.appendEntry(ACTIVE_LIMIT_ENTRY, { maxActive }); },
			recordRootLaunch(childId: string) {
				launches.add(childId);
				pi.appendEntry(LAUNCH_ENTRY, {
					parentSessionId: ctx.sessionManager.getSessionId(),
					childId,
					createdAt: Date.now(),
				});
			},
			deliverRootNotice(notice: ParentNotice) {
				if (rootNotices.has(notice.messageId)) return true;
				// appendEntry is synchronous: a failed durable append must leave the
				// sender's outbox pending. Never ACK from message_end (pre-persistence).
				pi.appendEntry(NOTICE_ENTRY, notice);
				rootNotices.add(notice.messageId);
				notices!.add(notice);
				feed.push(`${new Date().toISOString()} ${noticeLabel(notice)}`);
				if (feed.length > 100) feed.splice(0, feed.length - 100);
				updateActivity(activity, created);
				return true;
			},
			recordBackgroundUsage(childId, messageId, usage) {
				const id = `${childId}:${messageId}`;
				if (billed.has(id)) return;
				pi.appendEntry(BACKGROUND_USAGE_ENTRY, { childId, messageId, usage });
				billed.add(id);
				pi.events.emit(SESSION_USAGE_CHANGED, undefined);
			},
			resolveModel(ref: ModelRef) {
				return ctx.modelRegistry.find(ref.provider, ref.id);
			},
			authorizeModelOverrides: (selection, signal) => permissions.authorize(selection, signal),
			async prepareModelRuntime(ref, modelRuntime, signal) {
				if (ref.provider === "openai-codex") requireCodexWire(ctx.sessionManager.getSessionId());
				await inheritProviderRuntime(
					ctx,
					ref,
					modelRuntime,
					providerAuth.get(ref.provider),
					signal,
				);
			},
		};
		let created!: SubagentRuntime;
		const driverFactory = new PiSdkDriverFactory(host);
		created = new SubagentRuntime(
			host,
			driverFactory,
			(childRuntime, authority, mode) =>
				createSubagentToolDefinitions(
					childRuntime,
					{
						getAuthority: () => authority,
						getToolNames: () => childRuntime.toolNamesFor(authority),
					},
					mode,
				),
			{ maxActive: savedActiveLimit(ctx.sessionManager.getEntries()) },
		);
		runtime = created;
		if (remote?.capabilities.includes("details")) {
			presentation = new SubagentPresentation(remote, created, () => ({
				authority: created.rootAuthority, sessionManager: ctx.sessionManager as ParentInvocation["sessionManager"],
				model: ctx.model, thinkingLevel: effortSetting(ctx.sessionManager.getSessionId(), ctx.thinkingLevel) as typeof ctx.thinkingLevel, toolNames: pi.getActiveTools(),
				toolCallId: `human:${randomUUID()}`, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted(),
			}), permissions);
		}
		unsubscribeRuntime = created.subscribe(() => { updateActivity(activity, created); });
		created.initialize();
		for (const notice of recoveredNotices) notices.add(notice);

		updateActivity(activity, created);
	};

	// Register during discovery, before the SDK snapshots its tool definitions.
	// Resolve session identity lazily at execution, including after replacement.
	for (const tool of createSubagentToolDefinitions(requireRuntime, {
		getAuthority: () => requireRuntime().rootAuthority,
		getToolNames: () => pi.getActiveTools(),
	}, "root")) pi.registerTool(tool);

	pi.on("session_start", async (_event, ctx) => {
		feed.length = 0;
		providerAuth.clear();
		await startRuntime(ctx);
	});
	// News from a watch of one of this conversation's agents, which can't wake it between its turns.
	pi.events.on(WATCH_NEWS, agents => { if (Array.isArray(agents)) runtime?.attendWatchNews(agents.filter(agent => typeof agent === "string")); });
	pi.on("agent_settled", (_event, ctx) => {
		notices?.flush();
		// A report appended while the last reply was being written would otherwise wait for Jordan's next message.
		if (unreadReports(ctx.sessionManager.getBranch()) && ctx.isIdle() && !ctx.hasPendingMessages())
			pi.sendMessage({ customType: REPORTS_WAKE, content: "Reports from your agents arrived after your last reply; they are above.", display: false },
				{ triggerTurn: true });
	});
	pi.on("turn_end", () => { notices?.flush(); });

	pi.on("before_provider_headers", async (event, ctx) => {
		if (!ctx.model) return;
		let resolved: Awaited<ReturnType<typeof ctx.modelRegistry.getProviderAuth>>;
		try {
			resolved = await ctx.modelRegistry.getProviderAuth(ctx.model.provider);
		} catch {
			// The request itself already resolved. Header-only capture remains useful
			// for providers that place their complete credential in request headers.
		}
		const captured = captureProviderAuth(
			{ ...resolved?.auth.headers, ...event.headers },
			resolved?.auth.apiKey,
		);
		if (captured) providerAuth.set(ctx.model.provider, captured);
	});

	pi.on("session_before_tree", (_event, ctx) => {
		if (runtime?.hasLiveDescendants(runtime.rootAuthority)) {
			ctx.ui.notify(
				"Settle or interrupt running subagents before changing this session branch.",
				"warning",
			);
			return { cancel: true };
		}
		return undefined;
	});

	pi.on("session_tree", async (_event, ctx) => {
		feed.length = 0;
		await startRuntime(ctx);
	});

	pi.on("session_shutdown", async () => {
		await stopRuntime();
	});

	const handleSubagents = async (args: string, ctx: ExtensionContext): Promise<void> => {
			if (/^limit(?:\s|$)/.test(args.trim())) {
				try {
					const value = args.trim().slice("limit".length).trim(), active = requireRuntime();
					if (value) active.setMaxActive(parseActiveLimit(value));
					ctx.ui.notify(`Live agent limit: ${active.maxActive} for this conversation, including descendants. ${active.activeSlots} slots in use.`, "info");
				} catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning"); }
				return;
			}
			if (/^permissions(?:\s|$)/.test(args.trim())) {
				if (!modelPermissions) throw new Error("subagent runtime is not initialized");
				const action = args.trim().split(/\s+/).slice(1).join(" ") || "status";
				try {
					if (action === "allow") await modelPermissions.allow();
					else if (action === "revoke") modelPermissions.revoke();
					else if (action !== "status") throw new Error("Usage: /subagents permissions [status|allow|revoke]");
					ctx.ui.notify(`Subagent model and thinking overrides: ${modelPermissions.status()} for this conversation. Applies to new children and descendants; existing children retain their settings.`, "info");
				} catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning"); }
				return;
			}
			if (presentation) { presentation.open(args.trim() || undefined); return; }
			if (ctx.mode !== "tui") {
				ctx.ui.notify("The subagent dashboard requires TUI mode.", "warning");
				return;
			}
			let selectedId = args.trim() || undefined;
			const active = runtime;
			while (active && runtime === active) {
				let dashboard: SubagentDashboard | undefined;
				let unsubscribe: (() => void) | undefined;
				let close: (() => void) | undefined;
				const action = await ctx.ui.custom<DashboardAction | null>((tui, theme, _keybindings, done) => {
					closeDashboard = close = () => { unsubscribe?.(); done(null); };
					dashboard = new SubagentDashboard(
						dashboardSnapshot(selectedId),
						selectedId,
						theme,
						() => tui.requestRender(),
						done,
						() => Math.max(1, Math.floor(tui.terminal.rows * 0.85)),
						(id) => {
							if (!dashboard || runtime !== active) return;
							dashboard.update(dashboardSnapshot(id));
							tui.requestRender();
						},
					);
					unsubscribe = active.subscribe(() => {
						if (!dashboard || runtime !== active) return;
						dashboard.update(
							dashboardSnapshot(dashboard.getSelectedId()),
						);
						tui.requestRender();
					});
					return dashboard;
				}, { overlay: true, overlayOptions: { width: "92%", maxHeight: "85%", anchor: "center" } }).finally(() => {
					unsubscribe?.();
					if (closeDashboard === close) closeDashboard = undefined;
				});
				if (runtime !== active) return;
				selectedId = dashboard?.getSelectedId();
				if (!action) return;
				if (action.action === "message") {
					const message = await ctx.ui.editor(
						`New task for ${action.id.slice(0, 8)}`,
						"",
					);
					if (runtime !== active) return;
					if (message?.trim()) {
						const messageId = requireRuntime().followupTask(
							requireRuntime().rootAuthority,
							action.id,
							message,
						);
						feed.push(
							`${new Date().toISOString()} message ${messageId.slice(0, 8)} → ${action.id.slice(0, 8)}`,
						);
					}
				} else {
					requireRuntime().interrupt(
						requireRuntime().rootAuthority,
						action.id,
					);
					feed.push(
						`${new Date().toISOString()} interrupt → ${action.id.slice(0, 8)}`,
					);
				}
			}
	};
	pi.registerCommand("subagents", {
		description: "Inspect subagents; limit [number] sets the conversation agent limit; permissions [status|allow|revoke] controls model and thinking overrides",
		handler: handleSubagents,
	});
}
