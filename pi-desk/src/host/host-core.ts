import type { ApiResponse } from "../shared/relay-protocol.ts";
import type { HostEvent, HostState, SessionView } from "../shared/protocol.ts";
import { isOpenSession } from "../shared/workspace.ts";
import type { Attachments } from "./attachments.ts";
import type { InputLedger } from "./inputs.ts";
import type { SessionWorker } from "./worker-client.ts";

export interface HostOptions { cwd: string; port?: number; dataDir?: string; agentDir?: string; sessionDir?: string; proxy?: string }
export interface ModelChoice { model?: string; reasoning?: string }
export interface ManagedSession { view: SessionView; worker?: SessionWorker; initialized?: boolean; initialGeneration?: string; draining?: Promise<void>; reconciling?: boolean; reconnectAt?: number;
	/** A new conversation's chosen model, applied once it is ready and before any message is delivered. */
	/** What the New conversation box chose, applied once its process is ready. */
	setup?: ModelChoice & { name?: string }; settingUp?: Promise<void>;
	/** Keep it in the sidebar once its close completes. */
	keepOnClose?: boolean;
	/** Its process is being replaced: closing it is the first half of a restart, so it stays open and selected. */
	replacing?: boolean;
	/** The restart stopped waiting for its close, which went on: when that close control completes, the restart finishes. */
	replaceAfter?: { control: string; agent?: string; armed?: boolean };
	/** Desk reopened it for a watch while it was closed; it closes again, kept, once it has been idle a while. */
	sleepWhenIdle?: boolean;
	/** When it was last seen idle while it may go back to sleep. */
	idleSince?: number;
	/** When the user was last typing in it, to the minute. While that is recent, Desk doesn't close or restart it by itself. */
	typed?: number;
	/** It has worked since it was last marked finished (shared/attention.ts settle). */
	settling?: boolean;
	/** The computer stopped while its agent was working: Desk reopens it and has the agent carry on, once (wakeDue). */
	resume?: boolean;
	/** The turn Desk continued after a stop has started running; it is over once the agent is idle again. */
	resumeRunning?: boolean;
	/** The keys of kept questions whose answers are on their way to the agent (server.ts deliverAnswers). */
	answering?: Set<string>;
	/** Counts checks of whether its last turn stopped on a failed sign-in (server.ts checkSignIn); only the newest one counts. */
	signInCheck?: number;
	/** Its turn has ended for good, and what the agent said is read at its next snapshot (server.ts hear). */
	settled?: boolean;
	/** Counts those readings; only the newest one counts. */
	heard?: number }

/**
 * The row Desk acts on for a conversation it lists more than once, as when a removed one was resumed again under another
 * spelling of its file's path: the running row, then one still listed, then one that didn't move away, then the newest.
 * A removed row must not stand in for a listed one, which would then never hear its watches' news.
 */
export function chooseConversation(rows: Iterable<ManagedSession>): ManagedSession | undefined {
	return [...rows].sort((a, b) => Number(!!b.worker) - Number(!!a.worker) || Number(isOpenSession(b.view)) - Number(isOpenSession(a.view))
		|| Number(!b.view.moved) - Number(!a.view.moved) || b.view.created - a.view.created)[0];
}

/** Whether a row's saved path names `file`: Windows paths name the same file in any letter case. */
export function sameFile(path: string | undefined, file: string): boolean {
	return path !== undefined && (process.platform === "win32" ? path.toLowerCase() === file.toLowerCase() : path === file);
}

/** The host's conversations and the operations on them that its other parts use; DeskHost (server.ts) provides it. */
export interface HostCore {
	readonly options: HostOptions & { agentDir: string };
	/** Desk's data folder on this computer. */
	readonly directory: string;
	readonly origin: string;
	readonly closing: boolean;
	/** Conversations that were running before a host update are still being reattached. */
	readonly restoringUpdate: boolean;
	/** An update holds new admissions while the host is handed over. */
	readonly held: boolean;
	readonly sessions: Map<string, ManagedSession>;
	readonly inputs: InputLedger;
	state(): HostState;
	emit(event: HostEvent): void;
	persist(immediate?: boolean): void;
	/** As persist, logging a failure instead of throwing it. */
	persistEvent(immediate?: boolean): void;
	createSession(cwd: string, sessionFile?: string, existing?: ManagedSession, takeover?: boolean, adopt?: string): string;
	waitForSession(key: string, timeoutMs?: number): Promise<ManagedSession>;
	/** Close an idle conversation's worker and reopen it on this host's current runtime. */
	replaceWorker(managed: ManagedSession, idleOnly?: boolean): Promise<string>;
	/** Says on a conversation that `worker`, its process, has left a read unanswered since `since`; `answered` takes that back. */
	unanswered(key: string, worker: object, since: number): void;
	answered(key: string, worker: object): void;
	/** Stops, at the user's request, a conversation's process that leaves reads unanswered, and opens the conversation again. */
	stopUnanswered(managed: ManagedSession): Promise<string>;
	/** Publish a conversation's pending inputs after they changed. */
	inputEvent(managed: ManagedSession): void;
	drainInputs(managed: ManagedSession): void;
	attachments(key: string): Attachments;
	/** Puts a conversation in a group, or with "" in none, saves that, and tells browsers and the agents. chosen: the user did. */
	setGroup(managed: ManagedSession, group: string, chosen?: boolean): void;
	/** Re-read the agent directory the app shows, and tell browsers and the other computers when it changed. */
	refreshParties(): void;
	/** Ends an agent's watches, here and those it asked for elsewhere, without telling it: its conversation is gone from here (watches.ts). */
	endWatches(agent: string | undefined, reason: string): void;
	/** Takes the answer to a question Desk keeps while the conversation has no process; false when `id` names none. */
	answerKept(managed: ManagedSession, id: string, answer: unknown): boolean;
}

export const reply = (body: unknown, status = 200): ApiResponse => ({ body, status });
