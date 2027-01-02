import type { UiAnswer, UiInteraction, UiQuestion, UiValue, UiView } from "../../../pi-ui/index.ts";
import type { Ledger } from "../../../pi-context-ledger/model.ts";
import type { FileCommand, FileReference } from "./files.ts";
import type { HistoryPosition } from "./history.ts";
import type { ReferenceOrigin } from "./references.ts";
import type { ControlStatus } from "./controls.ts";
import type { ReleaseInfo } from "./release.ts";
import type { InputStatus } from "./inputs.ts";

/** A tool call another tool made: what the model said it was for, its arguments and how it went. */
export interface NestedCall {
	name: string; status: "running" | "ok" | "error" | "unfinished";
	/** When a running call started, in ms since the epoch. */
	started?: number;
	seconds?: number; skills?: string[];
	/** The call's description argument. */
	description?: string;
	/** Its arguments as indented JSON, cut short past the viewer's limits. */
	arguments?: string;
	error?: string;
}
export interface ViewSnapshot extends UiView {
	id: string; revision: number; scope?: { id: string; label: string };
	working?: string; actionError?: string;
}
export interface InteractionSnapshot {
	id: string;
	form: UiInteraction;
	settings?: { id: string; title: string };
	deadline?: number;
	scope?: { id: string; label: string };
	/** When it was asked. The host keeps the first time of one asked again after a restart. */
	asked?: number;
}
/**
 * A question Desk keeps for a conversation between its processes (SessionView.questions). `id` is the interaction's id
 * in the process that last asked it; `answer` is set once the user answers (null: closed without an answer).
 */
export interface KeptQuestion { id: string; form: UiQuestion; asked?: number; answer?: UiAnswer | null }
export interface PresentationSnapshot {
	generation: string;
	views: ViewSnapshot[];
	interactions: InteractionSnapshot[];
	statuses: Record<string, string>;
	notifications: { id: string; text: string; level: "info" | "warning" | "error"; timestamp?: number; generation?: string }[];
	editorText: string;
	editorId: string;
	title: string;
}
export interface QueueGroup { count: number; previews: string[]; ids?: (string | null)[]; files?: FileReference[][];
	/** Messages sent into this queue that are still waiting, when some were joined into one waiting message; count is the waiting messages. */
	sent?: number }
export interface SessionSnapshot {
	id: string;
	file?: string;
	cwd: string;
	name?: string;
	title?: string;
	leaf?: string | null;
	/** No messages yet, so a provider switch carries nothing over. Omitted by older workers. */
	empty?: boolean;
	model?: { id: string; provider: string; name: string; images: boolean };
	defaultModel?: { id: string; provider: string };
	/** Null means context-aware switching is supported without a current constraint. */
	modelSwitchConstraint?: { provider: string; reason: string; portable?: boolean } | null;
	thinking: string;
	thinkingLevels: string[];
	activity: "idle" | "running" | "waiting" | "error";
	/** While it works: since when, and what its latest call does, in the words of the call's description. */
	doing?: { since: number; text?: string };
	tools: { name: string; description: string; active: boolean;
		exposure?: string; callable?: boolean; declared?: boolean; defaultActive?: boolean;
		source?: string; conversationChoice?: boolean }[];
	/** Omitted by workers that do not publish native tool-selection provenance. */
	toolDefaults?: { computer?: string[]; project?: string[]; resolved?: string[] };
	extensions: { path: string; error?: string }[];
	commands: import("./prompt-commands.ts").PromptCommandInfo[];
	/** upgrade: the "provider/id" that replaces it at no loss (host/model-upgrade.ts), given only in a computer's list for new conversations. */
	models: { id: string; provider: string; name: string; upgrade?: string }[];
	/** Messages waiting in Pi. `files` lists, per message, the attached files its preview leaves out. */
	queue: { steering: QueueGroup; followUp: QueueGroup };
	/** `estimated` when no provider-reported usage applies and the tokens are counted from characters. */
	context?: { tokens: number | null; contextWindow: number; percent: number | null; estimated?: boolean };
	/** Branch order of the first message the model still sees verbatim; earlier messages survive only in a summary. */
	contextFrom?: number;
	compacting?: { reason: "manual" | "threshold" | "overflow" | "cache" | "antigravity"; started: number };
	/** The reply that "What do I need to know?" has already been written for, when no message has followed it. */
	brief?: string;
	/** Explanations saved outside the agent’s context; absent on older workers. */
	learn?: import("./learn.ts").LearnState;
	/** When the conversation's prompt cache was last used, and how long the provider keeps it after a use. */
	cache?: { usedAt: number; ttlMs: number };
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number;
		/** Spend by kind at API prices, including compaction, cache warming and child agents. */
		costs?: { input: number; output: number; cacheRead: number; cacheWrite: number };
		/** Prompt tokens billed again because the cache missed, and what that cost over cache reads. */
		missed?: { tokens: number; cost: number; count: number } };
	ui: PresentationSnapshot;
}
export type ChatBlock =
	| { type: "file"; file: FileReference }
	| { type: "artifact"; id: string; label: string }
	/** meanwhile: changed while no tool call was running (a background process, another program). */
	/** note: why there is no diff (a binary or large file); text is then empty. */
	| { type: "diff"; path: string; action: string; movePath?: string; text: string; full?: string; truncated: boolean; file?: FileReference; added?: number; removed?: number; meanwhile?: boolean; note?: string }
	/** Computed changes to a spreadsheet, document or deck, or a summary of a new one. */
	| { type: "document"; change: import("../../../pi-show/extensions/types.ts").DocumentChange; file?: FileReference }
	/** Work an agent showed with the show tool; `files` lines up with `shown.items`. */
	| { type: "shown"; shown: import("../../../pi-show/extensions/types.ts").Shown; files: (FileReference | null)[] }
	| { type: "ledger"; ledger: Ledger }
	| { type: "text" | "thinking"; text: string; full?: string; truncated?: boolean }
	| { type: "image"; asset: string; mimeType: string }
	/** description: the one line the model wrote for the user about this call (pi-ui tool-descriptions.ts). */
	| { type: "toolCall"; id: string; name: string; arguments: string; full?: string; truncated?: boolean; file?: FileReference; description?: string };
export interface ChatMessage {
	id: string;
	order: number;
	revision: number;
	entryId?: string;
	role: "user" | "assistant" | "tool" | "note";
	blocks: ChatBlock[];
	timestamp: number;
	toolName?: string;
	toolCallId?: string;
	/** Selected edit/write/bash activity, persisted separately from the complete execution log. */
	work?: { description: string };
	/**
	 * A named part shown before the latest page's messages, sent with that page so the Work pane lists it. Its place in
	 * the conversation is outside the page, so the conversation doesn't list it there.
	 */
	carried?: boolean;
	isError?: boolean;
	complete?: boolean;
	tool?: { state: "running" | "done" | "error" | "interrupted"; seconds?: number; exitCode?: number; processId?: number; processRunning?: boolean };
	/** Tool calls the tool made while it ran (a codemode script's calls), in order. Their results are not kept. */
	nested?: { complete: boolean; calls: NestedCall[] };
	feedback?: import("./feedback.ts").Feedback;
	links?: { target: string; file: FileReference }[];
	/** detail: what happened, beside the title (a watch's event). */
	notice?: { kind: "party" | "process" | "work" | "agent" | "schedule" | "compaction" | "watch" | "learn" | "model"; title: string; detail?: string; queuedAt?: number; dueAt?: number };
	/** A saved summary that replaced earlier context: compaction, an encrypted Codex checkpoint, a model handoff or an abandoned branch. */
	summary?: { kind: "compaction" | "checkpoint" | "handoff" | "branch"; tokensBefore?: number; cost?: number; model?: string };
}
export interface ArtifactPage { generation: string; text: string; offset: number; next: number | null; total: number }
export interface HistoryPage { messages: ChatMessage[]; before?: string; after?: string; revision: number; generation: string }
export interface SavedSession {
	id: string; file: string; cwd: string; name?: string; firstMessage: string; messageCount: number; modified: string;
	/** The model the conversation last used or chose; null when it has none, absent in rows listed before this was kept. */
	model?: { provider: string; id: string } | null;
}
/** brief: the worker writes "What do I need to know?" briefs (Desk 0.5.141 and later); briefReply: on any turn, not only the latest (0.5.224). */
export interface WorkerRuntimeInfo { version: string; plugins: string; engine: string; runtime?: string; unattended?: boolean; sendNow?: boolean; queueTargets?: boolean; queueEdit?: boolean; brief?: boolean; briefReply?: boolean; learn?: boolean;
	/** Answers to questions can carry attached files (upload IDs). */
	answerFiles?: boolean }
/**
 * A conversation's banner picture (host pictures.ts): the version of the one drawn for its name, or for its earlier
 * name until a new one is drawn; whether one is being drawn or waits its turn; and why the last drawing failed.
 */
export interface SessionPicture { version?: string; drawing?: boolean; error?: string }
export interface SessionView {
	key: string;
	/** The workspace's persistent Home assistant. */
	home?: boolean;
	/** Native Pi identity, distinct from the Desk workspace key. */
	agentId?: string;
	cwd: string;
	created: number;
	state: "starting" | "ready" | "failed" | "closed";
	/** The host is reconnecting to the same actor, not starting a native session. */
	reconnecting?: boolean;
	/** Desk is restarting this idle conversation onto its current version. */
	updating?: boolean;
	/** Closed to free resources but kept in the sidebar to resume later. */
	kept?: boolean;
	/** The agent that started this conversation with agent_create or agent_fork (id, or id@computer), which may close it. */
	createdBy?: string;
	/** It moved to another computer (teleport); it does not run here again. */
	moved?: { to: string; at: number };
	/** Earliest extension deadline for reopening a listed conversation. The restored extension, not this hint, owns event delivery. */
	wakes?: number;
	/** Its extensions are watching for something and need it running; Desk restarts it if its process was lost. */
	watching?: boolean;
	/** How often, in seconds, its watches check, when they check on a schedule (UiView.watchEvery). */
	watchEvery?: number;
	/** Closed and kept with files its extensions named to wake it (UiView.wakeFiles): each file's size and modification
	 * time when it closed, and when the computer had started then. Desk reopens it when a file changes, or after the
	 * computer restarted, which stopped the commands that write them. */
	asleep?: { files: { path: string; stamp: string }[]; boot: number };
	/** Closed and kept, what it waits on: its watches as their views listed them when it closed. */
	waiting?: { title: string; detail?: string }[];
	/** Without a process (closed and kept, restarting or failed), the questions its agent asked without waiting, which
	 * Desk keeps on screen; answered, until the agent has the answer (host server.ts). */
	questions?: KeptQuestion[];
	/** When its turn ended with nothing left to wake it, so it waits for the user (shared/attention.ts); cleared when it works again. */
	finished?: number;
	/** When someone last had it open in front of them, on any device: told once a day, and when it finished something new
	 * (client finished.ts). */
	seen?: number;
	/** What its agent last said that is for the user (shared/inbox.ts). */
	news?: import("./inbox.ts").News;
	/** When the user was done with that in the inbox. */
	done?: number;
	/** Until when the user put it off in the inbox, and when he did. */
	snoozed?: { until: number; at: number };
	/** When it came back to the sidebar after leaving it: resumed, or reopened by an agent's message. */
	listed?: number;
	/** How many messages the user has written in it, which orders the list, when the last was (0 for none), and how much of
	 * its file they were counted in (host session-files.ts countWritten). */
	written?: { messages: number; bytes: number; last?: number };
	/** The model and reasoning it last ran with, kept while it isn't running; Pi resumes it with them. */
	lastModel?: { provider: string; id: string; name: string; thinking?: string };
	/** Native state; presentation data is carried once in ui below. */
	snapshot?: Omit<SessionSnapshot, "ui">;
	/** Native history can be browsed before extensions finish starting. */
	historyReady?: boolean;
	ui?: PresentationSnapshot;
	error?: string;
	/** It failed to open because its earlier process still holds it without answering; the user may stop that process
	 * (restart with stop, host worker-registry.ts stopUnresponsiveWorker). */
	unresponsive?: boolean;
	/** Since when (ms) its process has left a read of its messages unanswered: busy with something long, or stuck. Until
	 * it answers, its messages come from its file, and the user may stop it (restart with stop, host stopUnanswered). */
	unanswered?: number;
	file?: string;
	name?: string;
	title?: string;
	pinned?: boolean;
	/** The user's name for the agents it belongs with (pi-agents/groups.ts); the sidebar can list one group alone. */
	group?: string;
	/** The user chose that group, or none, himself: an agent sorting conversations leaves it. */
	groupChosen?: boolean;
	interrupted?: boolean;
	/** The agent was working when the catalog was last saved; read back only for a conversation that didn't close. */
	working?: boolean;
	/** When Desk last continued it after the computer stopped mid-turn; cleared once that turn has run to its end. */
	resumedAt?: number;
	/**
	 * Its last turn stopped because this computer's sign-in to a model provider failed (host/sign-ins.ts): the provider's
	 * ID and name, Pi's error, when it stopped, and the stored sign-in's stamp then. Desk carries the turn on once that
	 * sign-in changes; a turn that ends otherwise clears it.
	 */
	signIn?: { provider: string; name: string; error: string; at: number; stamp: string };
	leaf?: string | null;
	controls?: ControlStatus[];
	activation?: string;
	workerRuntime?: WorkerRuntimeInfo;
	inputs?: InputStatus[];
	/** Drawn once it has a name, by the computer it runs on. */
	picture?: SessionPicture;
	/** Sent to a browser as a row of the list, without what only its own page shows (session-row.ts). */
	partial?: true;
}
/** A conversation's copy kept on another computer (host copies.ts): whose it is, where it ran, how much there is. */
export type ConversationCopy = { session: string; computer: string; cwd: string; title?: string; size: number; head: string; updated: number; moved?: { to: string; at: number };
	/** Open on its computer when that was last seen, as its agent directory said. */
	open?: boolean };
export interface HostState { release: ReleaseInfo; operator?: import("./operator.ts").OperatorPresence; storageError?: string; name: string; platform?: string; cwd: string; sessions: SessionView[];
	parties?: import("./parties.ts").PartyDirectory;
	updates?: import("./updates.ts").RuntimeUpdateState;
	/** Compact idle conversations before their prompt cache expires, above this percent of the context budget. */
	cacheCompaction?: number;
	/** The last Pi setting or file that arrived from another computer (settings sync). */
	settingsSync?: { key: string; from: string; at: number };
	/** Conversation copies and moves (host teleport.ts): this computer's switches, and the copies it keeps of other computers' conversations. */
	teleport?: { hold: boolean; send: boolean; copies: ConversationCopy[] };
	/** This computer has an ElevenLabs key for dictation; browsers send recordings to a computer that does. */
	dictation?: boolean;
	/** The watches this computer runs, and those its agents asked other computers to run (host watches.ts). */
	watches?: import("./watches.ts").WatchSummary[];
	/** This computer's stored sign-ins to model providers that the providers refuse (host sign-in-checks.ts). */
	refusedSignIns?: import("./logins.ts").RefusedSignIn[];
	/** The user's groups of conversations, by name (pi-handbook/src/group.ts); each computer has them all, once mirrored. */
	groups?: string[];
	/** The pages that agents serve on this computer (host dashboards.ts). */
	dashboards?: import("./dashboards.ts").DashboardView[];
	/** Built-in loopback CONNECT proxy for GitHub HTTPS traffic (host github-proxy.ts). */
	githubProxy?: { enabled: boolean; listening: boolean; port: number; error?: string };
	/** Built-in native Windows remote desktop and keep-awake status (host remote-desktop.ts). */
	remoteDesktop?: import("./remote-desktop.ts").RemoteDesktopHostState;
	relay?: { origin: string; appOrigin: string; state: "connecting" | "online" | "offline"; error?: string } }
/** A computer's dictation settings as the settings page sees them; the ElevenLabs key never leaves the computer. */
export interface DictationSettings { configured: boolean; keyterms: string[]; hourlyRate?: number; keytermHourlyRate?: number }
export type HostEvent =
	| { type: "state"; state: HostState }
	| { type: "session"; session: SessionView }
	| { type: "worker"; key: string; message: WorkerMessage };
export interface WorkerInit {
	cwd: string; agentDir?: string; sessionFile?: string; sessionDir?: string; ephemeral?: boolean;
	leaf?: string | null; attachmentScope?: string;
	/** Code location pinned in the private worker bootstrap, not its environment. */
	runtimeDirectory?: string;
	/** Desk's data folder on this computer (operator availability). */
	deskDirectory?: string;
	/** Shared scene store for the workspace Home worker. */
	homeDirectory?: string;
	/** Explicit user resume may ask a participating terminal owner to shut down. */
	takeover?: boolean;
	/** A background process with no conversation: "programs" runs watches' programs for Desk (program-runner.ts). */
	background?: "programs";
}
export type WorkerCommand =
	| (FileCommand & { origin: ReferenceOrigin })
	| { kind: "snapshot" }
	/** Refresh the model catalogs, as Pi does when its model picker opens; answers with the snapshot. */
	| { kind: "models" }
	| { kind: "context_inspect" }
	| { kind: "context_read"; path: string }
	| ({ kind: "context_update" } & import("./context.ts").ContextChange)
	| { kind: "context_save"; path: string; version: string; text: string }
	| ({ kind: "history"; source?: string } & HistoryPosition)
	| { kind: "navigate"; entry: string; summarize?: boolean }
	| { kind: "fork"; entry: string; position: "before" | "at" }
	/** Switch this conversation's Pi process to another saved session, as Pi's /resume does. */
	| { kind: "switch"; file: string }
	| { kind: "compact"; instructions?: string; reason?: "cache" }
	| { kind: "asset"; id: string; origin: ReferenceOrigin }
	| { kind: "artifact"; id: string; offset: number; query?: string; origin: ReferenceOrigin }
	| { kind: "prompt"; text: string; attachments?: string[]; behavior?: "steer" | "followUp" | "now" }
	/** Start a turn with a Desk message (shown, not the user's): an agent that moved itself here continues from its note,
	 * one stopped by the computer stopping or by a failed sign-in carries on. */
	| { kind: "continue"; text: string }
	/** A note shown in the conversation without starting a turn: the agent that started it closed it. */
	| { kind: "note"; text: string }
	| { kind: "native_read"; name: string; args: string }
	/** "What do I need to know?": a brief on a turn, written outside the conversation; refresh writes it again. reply, the
	 * session entry of the reply ending an earlier turn (workers with briefReply); the latest turn when absent. */
	| { kind: "brief"; reply?: string; refresh?: boolean }
	| { kind: "learn"; enabled: boolean }
	| { kind: "native"; name: string; args: string }
	| { kind: "abort" }
	| { kind: "queue_now"; queue: "steering" | "followUp"; id: string }
	/** Your last messages in this conversation's branch, oldest first, for the message box's Up and Down history. */
	| { kind: "sent_messages" }
	/** Take one waiting message out of Pi's queue; it is never sent, and its whole text comes back to edit. */
	| { kind: "queue_cancel"; queue: "steering" | "followUp"; id: string }
	| { kind: "queue_read"; queue: "steering" | "followUp"; id: string }
	| { kind: "queue_edit"; queue: "steering" | "followUp"; id: string; original: string; text: string }
	| { kind: "answer"; id: string; answer: unknown }
	| { kind: "action"; view: string; revision: number; action: string; value?: UiValue }
	| { kind: "name"; name: string }
	| { kind: "model"; provider: string; id: string; makeDefault?: boolean; context?: { mode: "portable"; leaf: string } }
	| { kind: "thinking"; level: string }
	| { kind: "reload" }
	/**
	 * Run a watch's program with this process's tools, outside any turn; only Desk's program runner sends it. `agent` is
	 * the conversation on this computer that owns the watch, which the program's agent operations act for.
	 */
	| { kind: "program"; code: string; agent?: string };
export interface WorkerState {
	runtime?: WorkerRuntimeInfo;
	snapshot?: SessionSnapshot;
	controls: ControlStatus[];
	historyReady?: string;
	initialGeneration?: string;
}
export type WorkerReceipt = { state: "missing" | "running" | "retired" } | { state: "finished"; result: Extract<WorkerMessage, { type: "result" }> };
export type WorkerRequest =
	| { type: "init"; id: string; options: WorkerInit }
	| { type: "shutdown"; id: string; force?: boolean }
	| { type: "describe"; id: string }
	| { type: "receipt"; id: string; target: string; wait?: boolean }
	| { type: "control"; id: string; generation: string; command: import("./controls.ts").ControlCommand | import("./controls.ts").CloseCommand }
	| { type: "command"; id: string; generation: string; command: WorkerCommand };
export type TranscriptEvent =
	| { type: "chat"; generation: string; message: ChatMessage; replaces?: string }
	| { type: "block"; generation: string; id: string; revision: number; index: number; block: ChatBlock }
	| { type: "delta"; generation: string; id: string; revision: number; index: number; kind: "text" | "thinking"; text: string; truncated?: boolean };
export type WorkerMessage =
	| { type: "result"; id: string; value?: unknown; error?: string; code?: "stale_generation" | "receipt_conflict" }
	| { type: "control"; control: ControlStatus }
	| { type: "snapshot"; snapshot: SessionSnapshot }
	| { type: "history_ready"; generation: string }
	| { type: "event"; event: unknown }
	| TranscriptEvent
	| { type: "transcript"; source: string; event: TranscriptEvent }
	| { type: "open_view"; view: string; section?: string }
	| { type: "ui"; snapshot: PresentationSnapshot }
	| { type: "detached"; error: string }
	| { type: "fatal"; error: string };
