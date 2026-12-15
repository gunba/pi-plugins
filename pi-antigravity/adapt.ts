import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import tls from "node:tls";
import { type Relay, startRelay } from "./relay.ts";
import { type AntigravityTurn, provideSessions } from "./opening.ts";

/**
 * Loaded right after the Gemini provider (pi-antigravity-acp-provider), and by Desk's sign-in after it, to change the
 * runtime and provider it shares on globalThis before Pi registers them. Each change replaces a member the package
 * does not export (0.1.23: src/runtime.ts, src/provider.ts) and checks for it first: if a later version renames one,
 * that change is skipped and the package behaves as published.
 */
const SHARED = Symbol.for("pi-antigravity-acp:runtime"), ADAPTED = Symbol.for("pi-antigravity:adapted");
/** How long a connection waits for the server's first answer; the provider allows 30 s. */
const START_TIMEOUT_MS = 2 * 60_000;
/** How long a Windows server that unpacks itself may take to answer: about 140 s alone on the work laptop. */
const UNPACK_TIMEOUT_MS = 6 * 60_000;
/** How often a process waiting for the computer's start lock tries again, and how many failures to take it it bears. */
const LOCK_POLL_MS = 500, LOCK_FAILURES = 5;
/** How long a discovered model list is reused before the server is asked again. */
const MODELS_FRESH_MS = 12 * 60 * 60_000;
/** How often a Windows process looks for unpack folders left by stopped servers. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

type Members = Record<string | symbol, unknown>;
interface PermissionRequest {
	toolCall?: { _meta?: { is_mcp_tool_call?: unknown; mcp?: { server?: unknown } } };
	options?: { optionId: string; kind: string }[];
}
interface Binding { writer?: { finished?: boolean }; abortRequested?: boolean }
interface RefreshContext { allowNetwork?: boolean; force?: boolean; stored?: { checkedAt?: number }; credential?: { type?: unknown } }

export default function adaptAntigravity(): void {
	const shared = (globalThis as Record<symbol, { runtime?: Members; provider?: Members } | undefined>)[SHARED];
	const runtime = shared?.runtime, provider = shared?.provider;
	if (!runtime || !provider || runtime[ADAPTED]) return;
	allowPiTools(runtime);
	hidePiToolLines(runtime);
	passAddedMessages(runtime);
	rememberTurns(runtime);
	adjustConnections(runtime);
	offerPiToolsNatively(runtime);
	reuseModelList(provider);
	listWhenSignedIn(provider);
	runtime[ADAPTED] = true;
}

/** The Google sign-in token the provider's servers keep (their GEMINI_HOME is the provider's own "gemini" folder). */
function googleTokenSaved(): boolean {
	return existsSync(join(providerFolder(), "gemini", "antigravity-acp", "acp_token.json"));
}

type KeyInput = { credential?: { key?: unknown } };
/**
 * Antigravity's models are offered only with a sign-in of this provider's own:
 * - The provider also runs on a Gemini API key, falling back to GEMINI_API_KEY from the environment, where Desk's
 *   computers keep the key for Pi's own "google" provider. That key would list Antigravity's models on every computer
 *   holding it, billed to the key rather than the plan, and start an Antigravity server (a 270 MB download on first
 *   use) to list them as each conversation starts. Here only a key or Google sign-in saved for this provider counts.
 * - Pi's auth.json holds only a marker for the Google sign-in, whose token the servers keep. Pi counts any marker as
 *   signed in, so one whose token is gone (as after Desk 0.5.461 retired this provider) listed models that every turn
 *   refused; it lists none until signing in again saves a token.
 */
function listWhenSignedIn(provider: Members): void {
	const apiKey = (provider.auth as { apiKey?: Members } | undefined)?.apiKey;
	if (apiKey && typeof apiKey.check === "function" && typeof apiKey.resolve === "function") {
		const check = apiKey.check as (input: KeyInput) => Promise<unknown>, resolve = apiKey.resolve as (input: KeyInput) => Promise<unknown>;
		apiKey.check = (input: KeyInput) => input?.credential?.key ? check.call(apiKey, input) : Promise.resolve(undefined);
		apiKey.resolve = (input: KeyInput) => input?.credential?.key ? resolve.call(apiKey, input) : Promise.resolve(undefined);
	}
	const filter = provider.filterModels as ((models: unknown[], credential?: { type?: unknown }) => unknown[]) | undefined;
	provider.filterModels = (models: unknown[], credential?: { type?: unknown }) =>
		credential?.type === "oauth" && !googleTokenSaved() ? [] : filter ? filter.call(provider, models, credential) : models;
	if (typeof provider.refreshModels !== "function") return;
	const refresh = provider.refreshModels as (context: RefreshContext) => Promise<void>;
	const signedIn = (context: RefreshContext) => !!context.credential && (context.credential.type !== "oauth" || googleTokenSaved());
	provider.refreshModels = (context: RefreshContext) =>
		refresh.call(provider, context?.allowNetwork && !signedIn(context) ? { ...context, allowNetwork: false } : context);
}

/**
 * Antigravity asks before every tool call outside "yolo", Pi's tools included: Gemini reaches them through the
 * provider's MCP server "pi-bridge", and each call was a question, or refused where none can be shown. Those calls run
 * as Pi tool calls under Pi's command guard, as Claude's do, so each is allowed once here; Antigravity's own commands
 * and edits still ask.
 */
function allowPiTools(runtime: Members): void {
	if (typeof runtime.requestPermission !== "function") return;
	const ask = (runtime.requestPermission as (binding: Binding | undefined, request: PermissionRequest) => Promise<unknown>).bind(runtime);
	runtime.requestPermission = (binding: Binding | undefined, request: PermissionRequest) => {
		const meta = request?.toolCall?._meta, allow = request?.options?.find(option => option.kind === "allow_once");
		const piTool = meta?.is_mcp_tool_call === true && meta.mcp?.server === "pi-bridge";
		// A finished or cancelled turn goes to the provider, which refuses it.
		const live = !!binding?.writer && !binding.writer.finished && !binding.abortRequested;
		return piTool && allow && live ? Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } }) : ask(binding, request);
	};
}

interface ToolUpdate { sessionUpdate?: string; toolCallId?: string; title?: string | null; status?: string | null; _meta?: { mcp?: { server?: unknown } } }

/**
 * The provider writes a line into the thinking block for each tool call Antigravity reports, such as "[Antigravity
 * tool: pi-bridge_pi_codemode — pending]". A call to one of Pi's tools also arrives as that tool's own card, so its
 * lines are dropped; Antigravity's own actions keep theirs, as they have no card. Tool updates do nothing else there.
 */
function hidePiToolLines(runtime: Members): void {
	if (typeof runtime.consumeUpdate !== "function") return;
	const consume = (runtime.consumeUpdate as (binding: unknown, notification: { update?: ToolUpdate }) => void).bind(runtime);
	const piCalls = new Set<string>();
	const piTool = (update: ToolUpdate) => update._meta?.mcp?.server === "pi-bridge" || /^(mcp_)?pi-bridge_/.test(update.title ?? "");
	runtime.consumeUpdate = (binding: unknown, notification: { update?: ToolUpdate }) => {
		const update = notification?.update, id = update?.toolCallId ?? "";
		if (update?.sessionUpdate === "tool_call" && piTool(update)) return void piCalls.add(id);
		if (update?.sessionUpdate === "tool_call_update" && (piCalls.has(id) || piTool(update))) {
			if (update.status === "completed" || update.status === "failed") piCalls.delete(id);
			return;
		}
		consume(binding, notification);
	};
}

interface Block { type: string; text?: string; data?: string; mimeType?: string }
interface PiMessage { role?: string; content?: string | Block[] }
interface ToolAnswer { content?: Block[]; isError?: boolean }
interface ToolBinding { key?: string; pendingTools?: Map<string, { resolve: (answer: ToolAnswer) => void }> }

/**
 * A message added to a Pi conversation while its tools run, Jordan's or another agent's, goes into the context after
 * the tool results, where Claude reads it with them. The provider hands Antigravity only the results, as the answers to
 * its still-running pi-bridge calls, and counts the rest of the context as delivered, so Gemini never saw such a message
 * and went looking for one it had been sent. The messages are appended to the first answer handed over instead.
 */
function passAddedMessages(runtime: Members): void {
	if (typeof runtime.runQueued !== "function" || typeof runtime.requestPiTool !== "function") return;
	const run = (runtime.runQueued as (...args: unknown[]) => Promise<void>).bind(runtime);
	const request = (runtime.requestPiTool as (binding: ToolBinding | undefined, invocation: { id?: string }) => Promise<ToolAnswer>).bind(runtime);
	// Keyed like the runtime's bindings; set as each model call starts, before the answers it carries are handed over.
	const added = new Map<string, Block[]>();
	runtime.runQueued = (model: unknown, context: { messages?: PiMessage[] }, options: { sessionId?: string } | undefined, writer: unknown) => {
		if (options?.sessionId) {
			const key = `sid:${options.sessionId}`, blocks = addedDuringTools(context?.messages ?? []);
			if (blocks.length) added.set(key, blocks); else added.delete(key);
		}
		return run(model, context, options, writer);
	};
	runtime.requestPiTool = (binding: ToolBinding | undefined, invocation: { id?: string }) => {
		const answer = request(binding, invocation);
		const pending = binding?.pendingTools?.get(invocation?.id ?? ""), key = binding?.key;
		if (pending && key) {
			const resolve = pending.resolve;
			pending.resolve = result => {
				const blocks = added.get(key);
				added.delete(key);
				resolve(blocks ? { ...result, content: [...(result?.content ?? []), ...blocks] } : result);
			};
		}
		return answer;
	};
}

interface CountedBinding { key?: string; messageCount?: number; needsReconstruction?: boolean; turnCompletion?: unknown; pendingTools?: Map<string, unknown> }
interface SavedSessions { get?: (piSessionId: string) => { messageCount?: number } | undefined; remove?: (piSessionId: string) => void }

/**
 * Keeps each conversation's latest request to its own Antigravity session, with its reply, so that a compaction can
 * ask for its summary as one more turn of that session (pi-compaction-context antigravity.ts): the session has seen
 * more of the conversation than a new one can be sent. A turn is handed out only while the session holds exactly it,
 * which the provider records as the number of messages the session has seen: on the running binding, or in its saved
 * sessions when the binding has closed and would be restored.
 */
function rememberTurns(runtime: Members): void {
	if (typeof runtime.runQueued !== "function" || typeof runtime.closeSession !== "function" || !(runtime.resolvedBindings instanceof Set)) return;
	const run = (runtime.runQueued as (...args: unknown[]) => Promise<void>).bind(runtime);
	const bindings = runtime.resolvedBindings as Set<CountedBinding>;
	const turns = new Map<string, AntigravityTurn>();
	runtime.runQueued = async (model: unknown, context: AntigravityTurn["context"], options: { sessionId?: string; cacheRetention?: string } | undefined,
		writer: { message?: AntigravityTurn["reply"] } | undefined) => {
		await run(model, context, options, writer);
		// One-off requests (cacheRetention "none") use sessions of their own. A turn with Pi tool calls runs as several
		// calls that all return when it ends; only the last one holds the finished reply. Failed calls return too.
		const reply = writer?.message, stop = reply?.stopReason;
		if (options?.sessionId && options.cacheRetention !== "none" && reply && (stop === "stop" || stop === "length"))
			turns.set(options.sessionId, { context, reply });
	};
	const store = () => runtime.sessionStore as SavedSessions | undefined;
	provideSessions({
		latestTurn: sessionId => {
			const turn = turns.get(sessionId);
			if (!turn) return undefined;
			const count = turn.context.messages.length, binding = [...bindings].find(item => item.key === `sid:${sessionId}`);
			if (binding) return binding.messageCount === count && !binding.needsReconstruction && !binding.turnCompletion && !binding.pendingTools?.size
				? turn : undefined;
			if ((runtime.discardedSessions as Set<string> | undefined)?.has(sessionId)) return undefined;
			return store()?.get?.(sessionId)?.messageCount === count ? turn : undefined;
		},
		forget: async sessionId => {
			turns.delete(sessionId);
			await (runtime.closeSession as (id: string) => Promise<void>).call(runtime, sessionId);
			store()?.remove?.(sessionId);
		},
	});
}

/** The user-role messages (Pi's custom messages among them) that follow tool results after the latest assistant message. */
function addedDuringTools(messages: PiMessage[]): Block[] {
	let start = messages.length;
	while (start > 0 && messages[start - 1]?.role !== "assistant") start--;
	const tail = messages.slice(start), first = tail.findIndex(message => message.role === "toolResult");
	if (first < 0) return [];
	const blocks: Block[] = [];
	for (const message of tail.slice(first)) {
		if (message.role !== "user") continue;
		const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? [];
		for (const block of content) {
			if (block.type === "text" && block.text) blocks.push({ type: "text", text: block.text });
			else if (block.type === "image" && block.data && block.mimeType) blocks.push({ type: "image", data: block.data, mimeType: block.mimeType });
		}
	}
	return blocks.length ? [{ type: "text", text: "Added to the conversation while this tool ran, not part of its output:" }, ...blocks] : [];
}

interface SessionMeta { antigravity?: { enabledTools?: string[]; disabledTools?: string[]; eagerMcpServers?: string[] } }
/** The provider sends these options with each session: made by a method before 0.1.24, held as an object since. */
interface Connection { sessionToolMetadata?: SessionMeta | (() => SessionMeta) }

/** The MCP server through which the provider offers Pi's tools. */
const PI_BRIDGE = "pi-bridge";
/**
 * Antigravity's own tools that Pi's cover: commands, files, search, the web, questions, subagents and timers. Calls
 * to them bypassed Pi's command guard and Desk's change tracking, asked for permission where Pi's would not, and kept
 * their results out of Desk's tool cards. Its image generation and "finish" stay.
 */
const COVERED_BY_PI = ["run_command", "view_file", "create_file", "edit_file", "list_directory", "search_directory", "find_file",
	"search_web", "read_url_content", "ask_question", "invoke_subagent", "run_workflow", "schedule"];

/**
 * The server lists the tools of a client's MCP servers in Gemini's instructions by name only, and Gemini reads one's
 * description from a file before its first call; Antigravity's own tools are declared to the model in full. So Pi's
 * tools, plan tools included, were the ones Gemini knew least about, and it reached for Antigravity's terminal first.
 * Each session asks the server (session options in _meta.antigravity, 2026 builds) to declare Pi's tools in full
 * (eagerMcpServers) and to leave out its own tools that Pi's cover (disabledTools).
 *
 * The server also takes a client's system instructions (systemPrompt.append), but it refused every model call of a
 * session whose instructions held Pi's opening line ("… running inside pi, a coding agent harness …"), answering
 * "Resource has been exhausted" while the account had 95% of its allowance left. Pi's prompt stays in the first
 * message.
 */
function offerPiToolsNatively(runtime: Members): void {
	if (typeof runtime.connectionFactory !== "function") return;
	const create = runtime.connectionFactory as (options: ConnectionOptions) => Connection;
	const withPiTools = (base: SessionMeta | undefined): SessionMeta => {
		const { enabledTools, disabledTools } = base?.antigravity ?? {};
		return { ...base, antigravity: { ...base?.antigravity, eagerMcpServers: [PI_BRIDGE],
			...(enabledTools ? { enabledTools: enabledTools.filter(name => !COVERED_BY_PI.includes(name)) } : {}),
			disabledTools: [...new Set([...disabledTools ?? [], ...COVERED_BY_PI])] } };
	};
	runtime.connectionFactory = (options: ConnectionOptions) => {
		const connection = create(options), meta = connection.sessionToolMetadata;
		if (typeof meta === "function") connection.sessionToolMetadata = () => withPiTools(meta.call(connection));
		else if (meta && typeof meta === "object") connection.sessionToolMetadata = withPiTools(meta);
		return connection;
	};
}

interface ConnectionOptions { initializeTimeoutMs?: number; env?: NodeJS.ProcessEnv }

/**
 * Every server the provider starts goes through its connection factory, which this wraps.
 *
 * The Windows server is a PyInstaller program that unpacks about 140 MB of its own files into a new temporary folder
 * at every start, and the work laptop's antivirus checks each of them: the first answer came 10 to 140 s after the
 * start, so with the provider's 30 s limit sign-in and conversations failed. Each connection waits up to
 * START_TIMEOUT_MS instead, and on Windows the program is unpacked once for the program as installed and servers
 * start from that (prepareUnpack). A server that does unpack itself leaves its folder, whole or partly deleted, when
 * the provider ends its process tree; those are swept up (sweepUnpacks).
 *
 * On Windows the server's HTTPS also goes through a proxy in this process (relay.ts), which lets it work behind TLS
 * inspection such as the work laptop's Netskope; it is pointed there unless its environment names a proxy or
 * certificates of its own. The factory is synchronous and the proxy's port is known only once it listens, so the
 * runtime's methods that start servers (SERVER_STARTS) wait for that first.
 *
 * Starting servers at once on Windows multiplies the cost: three started together by one conversation, and four by four
 * Gemini conversations (each a process of its own), all failed to answer within the 2 minutes, again and again, while
 * one alone answered in 27 s. So a server starts only once no other on the computer is starting (startSlot). Both the
 * process's turn and the computer's lock are held until the server answers or fails to (the connection's initialized
 * promise), or the method ends without starting one; the rest of the method, its sign-in and session, runs freely,
 * though a first install or update of the server, which the provider makes just before starting one, runs inside. A
 * method whose call is cancelled stops waiting. Sign-in in the browser lasts as long as Jordan takes, so it doesn't
 * wait; the release a server's start hands over belongs to the call that waited for it (startCall), so sign-in's
 * server can't end another call's start early. A model list that another process fetched while this one waited is
 * not fetched again: a fetch made for a model refresh holds the lock until the refresh has stored the list, and one
 * that finds a list stored since its refresh began uses that instead (refreshing).
 */
function adjustConnections(runtime: Members): void {
	if (typeof runtime.connectionFactory !== "function") return;
	const create = runtime.connectionFactory as (options: ConnectionOptions) => unknown;
	const windows = process.platform === "win32", relay = windows ? openRelay() : undefined;
	const turn = oneAtATime(), lock = join(providerFolder(), "server-start.sqlite");
	for (const method of windows ? SERVER_STARTS : []) {
		const start = runtime[method];
		if (typeof start !== "function") continue;
		runtime[method] = async (...args: unknown[]) => {
			await relay?.relay.ready;
			const run = () => (start as (...args: unknown[]) => Promise<unknown>).apply(runtime, args);
			if (method === "loginGoogle") return run();
			const signal = args.find((arg): arg is AbortSignal => arg instanceof AbortSignal);
			const release = await startSlot(turn, lock, method === "createBinding", signal);
			try { await prepareUnpack(signal); } catch (error) { release(); throw error; }
			const refresh = method === "discoverModels" ? refreshing.getStore() : undefined;
			if (refresh) {
				// The provider keeps its current list when it finds none; reuseModelList then loads the stored one.
				const stored = modelsStored();
				if (stored?.models?.length && stored.checkedAt > refresh.since) { release(); refresh.stored = stored; return []; }
				refresh.release = release;
				try { return await run(); } catch (error) { release(); throw error; }
			}
			try {
				return await startCall.run({ release }, run);
			} finally {
				release();
			}
		};
	}
	runtime.connectionFactory = (options: ConnectionOptions) => {
		if (windows) sweepUnpacks();
		const relayed = relay && options?.env ? throughRelay(options.env, relay) : undefined;
		// The folder is held open from before the server starts, so a sweep can't take it in between; if it can't be
		// opened, the server unpacks itself.
		const found = windows ? unpacked() : undefined, hold = found ? openHold(found.folder) : undefined;
		const ready = hold === undefined ? undefined : found;
		const env = ready ? { ...(relayed ?? options?.env ?? process.env), _PYI_ARCHIVE_FILE: ready.program, _PYI_PARENT_PROCESS_LEVEL: "0", _PYI_APPLICATION_HOME_DIR: ready.folder } : relayed;
		// A server that unpacks itself (no unpacked folder yet, or sign-in) takes minutes on the work laptop.
		const timeout = Math.max(options?.initializeTimeoutMs ?? 0, windows && !ready ? UNPACK_TIMEOUT_MS : START_TIMEOUT_MS);
		let connection: unknown;
		try { connection = create({ ...options, initializeTimeoutMs: timeout, ...(env ? { env } : {}) }); }
		catch (error) { closeHold(hold); throw error; }
		const answered = (connection as { initialized?: unknown } | undefined)?.initialized;
		if (ready && answered instanceof Promise) startedFrom(ready.folder, hold, connection as Members, answered);
		else closeHold(hold);
		const call = startCall.getStore(), release = call?.release;
		if (call && release && answered instanceof Promise) {
			call.release = undefined;
			answered.then(release, release);
		}
		return connection;
	};
}

/** The runtime's methods that call the connection factory (0.1.25); all are async. A conversation's own server comes from createBinding. */
const SERVER_STARTS = ["discoverModels", "fetchQuota", "loginGoogle", "verifyApiKey", "createBinding"];
/** For a gated call, the release of its start until a server it starts takes it over. */
const startCall = new AsyncLocalStorage<{ release?: () => void }>();
/** For a model refresh that may fetch the list: when it began, the start it holds, and the list it found stored instead. */
const refreshing = new AsyncLocalStorage<RefreshState>();
interface RefreshState { since: number; release?: () => void; stored?: { checkedAt: number; models?: unknown[] } }

/**
 * Waits for the process's turn, a conversation's own (urgent) ahead of the others, and then for the computer's start
 * lock, and returns one release for both. Only the turn's holder tries the lock, and one that isn't urgent gives the
 * turn up when an urgent call is waiting, so a conversation's start goes ahead of a model list or quota check that is
 * still waiting. If the lock keeps failing for another reason than being held (a folder that can't be written), the
 * start goes ahead without it.
 */
async function startSlot(turn: ReturnType<typeof oneAtATime>, file: string, urgent: boolean, signal?: AbortSignal): Promise<() => void> {
	for (let failures = 0; ;) {
		const leave = await turn.take(urgent, signal);
		try {
			for (;;) {
				if (!urgent && turn.urgentWaiting()) break;
				let unlock: (() => void) | undefined;
				try { unlock = tryComputerLock(file); failures = 0; } catch { if (++failures >= LOCK_FAILURES) unlock = () => {}; }
				if (unlock) {
					let done = false;
					const held = unlock;
					return () => { if (!done) { done = true; held(); leave(); } };
				}
				await delay(LOCK_POLL_MS, undefined, { signal });
			}
		} catch (error) {
			leave();
			throw error;
		}
		leave();
	}
}

/**
 * Takes the computer's server-start lock if no other start holds it, returning its release, or undefined if one does.
 * The lock is an exclusive transaction on a SQLite file, as pi-session-ownership's lease is: the system ends it with
 * its process, so a stopped or crashed process never leaves it held. Throws when the file can't be used.
 */
export function tryComputerLock(file: string): (() => void) | undefined {
	mkdirSync(dirname(file), { recursive: true });
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(file, { timeout: 0 });
		db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
		const held = db;
		return () => { try { held.close(); } catch { /* closed already */ } };
	} catch (error) {
		try { db?.close(); } catch { /* not open */ }
		// SQLITE_BUSY or SQLITE_LOCKED, or one of their extended codes: another start holds it.
		if ([5, 6].includes(((error as { errcode?: number }).errcode ?? 0) & 0xff)) return undefined;
		throw error;
	}
}

/** The provider's model list as Pi last stored it, by any process. */
function modelsStored(): { checkedAt: number; models?: unknown[] } | undefined {
	try {
		const stored = JSON.parse(readFileSync(join(agentFolder(), "models-store.json"), "utf8")) as Record<string, { checkedAt?: unknown; models?: unknown } | undefined>;
		const entry = stored["antigravity-acp"];
		return entry && typeof entry.checkedAt === "number" ? { checkedAt: entry.checkedAt, ...(Array.isArray(entry.models) ? { models: entry.models } : {}) } : undefined;
	} catch { return undefined; }
}

/**
 * One holder at a time, in arrival order except that urgent waiters go ahead of ones that aren't. take resolves to the
 * holder's release; a waiter whose signal aborts leaves the line with the signal's reason.
 */
function oneAtATime(): { take: (urgent: boolean, signal?: AbortSignal) => Promise<() => void>; urgentWaiting: () => boolean } {
	const waiting: { urgent: boolean; go: () => void }[] = [];
	let held = false;
	const next = () => { const entry = waiting.shift(); held = !!entry; entry?.go(); };
	const release = () => { let done = false; return () => { if (!done) { done = true; next(); } }; };
	const urgentWaiting = () => waiting.some(entry => entry.urgent);
	return { urgentWaiting, take: (urgent, signal) => new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		if (!held) { held = true; return resolve(release()); }
		const leave = () => { const index = waiting.indexOf(entry); if (index >= 0) waiting.splice(index, 1); reject(signal!.reason); };
		const entry = { urgent, go: () => { signal?.removeEventListener("abort", leave); resolve(release()); } };
		signal?.addEventListener("abort", leave, { once: true });
		const ahead = urgent ? waiting.findIndex(item => !item.urgent) : -1;
		waiting.splice(ahead < 0 ? waiting.length : ahead, 0, entry);
	}) };
}
const OWN_NETWORK_SETTINGS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "PI_ANTIGRAVITY_ACP_PROXY", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"];
/**
 * The server's environment for the relay. Its Python reads REQUESTS_CA_BUNDLE (requests) and SSL_CERT_FILE (urllib,
 * httpx, aiohttp), its gRPC GRPC_DEFAULT_SSL_ROOTS_FILE_PATH, and its Go harness SSL_CERT_FILE, which on Windows
 * replaces the system's certificates, so the bundle holds those as well as the relay's authority.
 */
function throughRelay(env: NodeJS.ProcessEnv, { relay, bundle }: { relay: Relay; bundle: string }): NodeJS.ProcessEnv | undefined {
	if (!relay.url || Object.entries(env).some(([key, value]) => value && OWN_NETWORK_SETTINGS.includes(key.toUpperCase()))) return undefined;
	return { ...env, REQUESTS_CA_BUNDLE: bundle, SSL_CERT_FILE: bundle, GRPC_DEFAULT_SSL_ROOTS_FILE_PATH: bundle, HTTPS_PROXY: relay.url };
}

/** Starts the relay and writes ca-bundle.pem beside the provider's config: the certificates Node trusts and the relay's. */
function openRelay(): { relay: Relay; bundle: string } | undefined {
	try {
		const folder = providerFolder(), bundle = join(folder, "ca-bundle.pem");
		mkdirSync(folder, { recursive: true });
		const trusted = trustedCertificates(), relay = startRelay(folder, trusted);
		const text = `${[...trusted, relay.authority.trim()].join("\n")}\n`;
		if (!existsSync(bundle) || readFileSync(bundle, "utf8") !== text) {
			// A server starting meanwhile reads the old file or the new one, never half of one.
			const temp = `${bundle}.${process.pid}.tmp`;
			writeFileSync(temp, text);
			renameSync(temp, bundle);
		}
		return { relay, bundle };
	} catch { return undefined; }
}

/** The provider's folder in Pi's agent folder, where the relay's files and the start lock are kept. */
function agentFolder(): string {
	return process.env.PI_CODING_AGENT_DIR?.trim().replace(/^~(?=$|[\\/])/, homedir()) || join(homedir(), ".pi", "agent");
}
function providerFolder(): string {
	return join(agentFolder(), "antigravity-acp-provider");
}

/** The certificates Node trusts: its own, the system's and NODE_EXTRA_CA_CERTS. */
function trustedCertificates(): string[] {
	const certificates = new Set<string>();
	const add = (list: readonly string[] | undefined) => { for (const pem of list ?? []) certificates.add(pem.trim()); };
	if (typeof tls.getCACertificates === "function") for (const kind of ["default", "system", "extra"] as const) add(tls.getCACertificates(kind));
	else {
		add(tls.rootCertificates);
		const extra = process.env.NODE_EXTRA_CA_CERTS;
		if (extra) add(readFileSync(extra, "utf8").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []);
	}
	return [...certificates];
}

/**
 * The Windows server is a PyInstaller program that unpacks 6,277 files (144 MB) into a new temporary folder at every
 * start, at about 45 a second on the work laptop, whose antivirus checks each: a server alone took 95 to 140 s to
 * answer, and conversations timed out with nothing else starting (3 Dec 2026). PyInstaller's launcher skips unpacking
 * when told it is the program its own launcher started in an unpacked folder (_PYI_ARCHIVE_FILE,
 * _PYI_PARENT_PROCESS_LEVEL and _PYI_APPLICATION_HOME_DIR, read by PyInstaller 6's pyi_main.c); started so, the server
 * answered in 3 s. So the program is unpacked once into the provider's own folder (prepareUnpack) and every server
 * starts from there (unpacked). Hard-linking a server's own unpacked files instead took as long as unpacking them.
 */
async function prepareUnpack(signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted();
	const installed = installedProgram();
	if (!installed || unpackedFailed || unpacked(installed)) return;
	const home = unpackFolder();
	mkdirSync(home, { recursive: true });
	const before = new Set(readdirSync(home));
	// Its launcher unpacks into its TEMP and starts the server once it has unpacked everything, so an answer means
	// the folder is whole.
	const child = spawn(installed.program, [], { cwd: home, env: { ...process.env, TEMP: home, TMP: home }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const stop = () => { if (child.pid && child.exitCode === null && child.signalCode === null) spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {}); };
	let hold: number | undefined;
	try {
		const answered = await new Promise<boolean>(resolve => {
			let output = "";
			const end = (value: boolean) => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); resolve(value); };
			const timer = setTimeout(() => end(false), UNPACK_TIMEOUT_MS);
			const aborted = () => end(false);
			signal?.addEventListener("abort", aborted, { once: true });
			child.stdout.on("data", chunk => {
				output += chunk;
				const lines = output.split("\n");
				output = lines.pop()!;
				for (const line of lines) {
					try {
						const message = JSON.parse(line) as { id?: unknown; result?: unknown };
						if (message?.id === 1) end(message.result !== undefined);
					} catch { /* not a message */ }
				}
			});
			child.on("error", () => end(false)).on("exit", () => end(false));
			child.stdin.on("error", () => {});
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } })}\n`);
		});
		// The launcher's own folder is _MEI, then its process ID in 8 hex digits. Stopped with /F, the launcher can still
		// start deleting it in the moment between its server's end and its own, so its files are counted before and
		// after; an open file in it keeps sweepUnpacks from taking it before it is recorded.
		const prefix = `_mei${(child.pid ?? 0).toString(16).padStart(8, "0")}`;
		const name = answered ? readdirSync(home).find(name => name.toLowerCase().startsWith(prefix) && !name.endsWith(".gone") && !before.has(name)) : undefined;
		const folder = name ? join(home, name) : undefined;
		const files = folder ? readdirSync(folder, { recursive: true }).length : 0;
		if (folder) hold = openSync(join(folder, "agy_acp_licenses.txt"), "r");
		const exited = new Promise(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(undefined); else child.once("exit", resolve); });
		stop();
		const waited = new AbortController();
		await Promise.race([exited, delay(10_000, undefined, { signal: waited.signal }).catch(() => {})]);
		waited.abort();
		signal?.throwIfAborted();
		// A launcher still running would delete the folder when it ends.
		const ended = child.exitCode !== null || child.signalCode !== null;
		if (!folder || !files || !ended || readdirSync(folder, { recursive: true }).length !== files) return;
		const temp = join(home, `ready.${process.pid}.json`);
		writeFileSync(temp, JSON.stringify({ ...installed, folder }));
		renameSync(temp, join(home, "ready.json"));
	} catch (error) {
		stop();
		if (signal?.aborted) throw error;
	} finally {
		if (hold !== undefined) closeSync(hold);
	}
}
/**
 * Set once a server started from the unpacked folder ends before answering without being stopped: from then on this
 * process's servers unpack themselves, so a launcher that refuses the folder (PyInstaller does under UAC elevation)
 * isn't sent back to unpacking it at every start.
 */
let unpackedFailed = false;
interface Unpacked { program: string; size: number; modified: number; folder: string }
const unpackFolder = () => join(providerFolder(), "unpacked");
/** The managed install's program, identified by its path, size and time; none for an install of the user's own. */
function installedProgram(): Omit<Unpacked, "folder"> | undefined {
	if (process.env.AGY_ACP_BIN?.trim()) return undefined;
	const program = join(homedir(), ".local", "opt", "agy-acp", "current", "agy_acp_server.exe");
	try { const stat = statSync(program); return { program, size: stat.size, modified: stat.mtimeMs }; } catch { return undefined; }
}
/** The folder the program as installed was unpacked into, if it still has its files. */
function unpacked(installed = installedProgram()): Unpacked | undefined {
	if (unpackedFailed) return undefined;
	try {
		const ready = JSON.parse(readFileSync(join(unpackFolder(), "ready.json"), "utf8")) as Partial<Unpacked>;
		return installed && ready.program === installed.program && ready.size === installed.size && ready.modified === installed.modified
			&& typeof ready.folder === "string" && existsSync(join(ready.folder, "agy_acp_licenses.txt")) ? ready as Unpacked : undefined;
	} catch { return undefined; }
}
const openHold = (folder: string): number | undefined => { try { return openSync(join(folder, "agy_acp_licenses.txt"), "r"); } catch { return undefined; } };
const closeHold = (hold: number | undefined) => { if (hold !== undefined) try { closeSync(hold); } catch { /* closed already */ } };
/** The folder ready.json records, whatever this process can use: what the sweep must leave for other processes. */
function recordedUnpack(): string | undefined {
	try { const folder = (JSON.parse(readFileSync(join(unpackFolder(), "ready.json"), "utf8")) as Partial<Unpacked>).folder; return typeof folder === "string" ? folder : undefined; }
	catch { return undefined; }
}
/**
 * Keeps a file in the unpacked folder open while a server started from it runs, so that sweepUnpacks can't take the
 * folder from it once it is no longer the ready one (after an update); Windows refuses to rename a folder with a file
 * open in it, and ends the hold with the process. A server that ends before answering without being stopped (its
 * connection closed by the provider, for a timeout or a cancel, first) sends the next start back to unpacking.
 */
function startedFrom(folder: string, hold: number | undefined, connection: Members, answered: Promise<unknown>): void {
	let held = true;
	const letGo = () => { if (held) { held = false; closeHold(hold); } };
	const exited = (connection.process as { exited?: unknown } | undefined)?.exited;
	if (exited instanceof Promise) exited.then(letGo, letGo); else letGo();
	let closed = false;
	const close = connection.close;
	if (typeof close === "function") connection.close = function (this: unknown, ...args: unknown[]) { closed = true; return close.apply(this, args); };
	answered.catch(error => {
		// The provider also closes a connection whose server wrote something other than its protocol, a failed start.
		if (closed && !/Antigravity ACP emitted|frame/i.test(String((error as Error)?.message ?? error))) return;
		unpackedFailed = true;
		try {
			const record = join(unpackFolder(), "ready.json");
			if ((JSON.parse(readFileSync(record, "utf8")) as Partial<Unpacked>).folder === folder) rmSync(record, { force: true });
		} catch { /* unpacked again anyway */ }
	});
}

let swept = 0;
/**
 * Removes Antigravity's unpack folders (_MEI, then its process ID in 8 hex digits) whose process has ended. A folder
 * is recognised by the server's licence file, so other PyInstaller programs' folders are left alone. In the
 * provider's own unpack folder (prepareUnpack), every folder but the ready one goes once no server uses it: Windows
 * refuses to rename a folder with files open in it, so a folder is renamed first and only then removed.
 */
function sweepUnpacks(): void {
	if (Date.now() - swept < SWEEP_INTERVAL_MS) return;
	swept = Date.now();
	void (async () => {
		const temp = tmpdir();
		for (const name of await readdir(temp).catch(() => [] as string[])) {
			const pid = /^_MEI([0-9a-f]{8})[0-9a-f]*$/i.exec(name)?.[1];
			const folder = join(temp, name);
			if (!pid || !existsSync(join(folder, "agy_acp_licenses.txt")) || running(parseInt(pid, 16))) continue;
			await rm(folder, { recursive: true, force: true }).catch(() => {});
		}
		const home = unpackFolder(), ready = recordedUnpack();
		for (const name of await readdir(home).catch(() => [] as string[])) {
			const folder = join(home, name);
			// A launcher that still runs may still be unpacking, between files, when nothing in its folder is open.
			const launcher = /^_MEI([0-9a-f]{8})/i.exec(name)?.[1];
			if (folder === ready || !launcher || running(parseInt(launcher, 16)) || folder === recordedUnpack()) continue;
			const leaving = name.endsWith(".gone") ? folder : `${folder}.gone`;
			try { if (leaving !== folder) renameSync(folder, leaving); } catch { continue; }
			await rm(leaving, { recursive: true, force: true }).catch(() => {});
		}
	})();
}
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } };

/**
 * Pi refreshes model lists over the network as each conversation starts and whenever the model list is opened, and
 * the provider answers every time by starting a separate server, whatever the age of its last list. That list is
 * reused for 12 hours instead; a forced refresh still asks.
 */
function reuseModelList(provider: Members): void {
	if (typeof provider.refreshModels !== "function") return;
	const refresh = provider.refreshModels as (context: RefreshContext) => Promise<void>;
	provider.refreshModels = (context: RefreshContext) => {
		const checked = context?.stored?.checkedAt;
		const fresh = context?.allowNetwork && !context.force && typeof checked === "number" && Date.now() - checked < MODELS_FRESH_MS;
		if (fresh || !context?.allowNetwork) return refresh.call(provider, fresh ? { ...context, allowNetwork: false } : context);
		if (context.force) return refresh.call(provider, context);
		// A list fetched by another process while this one waited to fetch it is as good (adjustConnections).
		return (async () => {
			const state: RefreshState = { since: Date.now() };
			try { await refreshing.run(state, () => refresh.call(provider, context)); } finally { state.release?.(); }
			if (state.stored) await refresh.call(provider, { ...context, allowNetwork: false, stored: state.stored });
		})();
	};
}
