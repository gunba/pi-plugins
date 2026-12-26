import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { clip, interval, MAX_COMMANDS, MAX_TIMES, parseTime, when, type Shell, type WatchSpec } from "./common.ts";

/** What the watch tool takes and says, for both owners of watches: this process (index.ts) and Desk (desk.ts). */

/** Session entries recording each watch: its start, what it last reported, and its end. Watches are rebuilt from them. */
export const WATCH_ENTRY = "pi-watch/v1";
/** The message that wakes the agent. */
export const WATCH_MESSAGE = "pi-watch/event";
/** Emitted on the extension event bus with `{ sessionId, count }` whenever a conversation's watches change. */
export const WATCH_CHANGED = "pi-watch/changed";
/**
 * Emitted on the extension event bus by another extension to start or stop a watch in its conversation, as the agent's
 * watch call would. pi-watch sets `result`: the watch tool's reply, and the ID of the watch it started.
 */
export const START_WATCH = "pi-watch/start";
/**
 * Emitted on the extension event bus, where Desk runs the watches, with the IDs of agents here whose watches have news
 * that no Pi process is putting in their conversation. A secondary agent's session is open only while it works, so its
 * own watch can't wake it between turns: the conversation that runs it opens it (pi-agents), and the news then starts
 * its turn.
 */
export const WATCH_NEWS = "pi-watch/news";
export type WatchRequest = { params: Omit<Params, "close">; ctx: ExtensionContext; label?: string; result?: Promise<{ text: string; id?: string }> };

/** Undelivered wakes wait this long between attempts while the agent is busy or the host holds the conversation. */
export const RETRY_MS = 2_000;

export type WatchRecord =
	| { op: "start"; watch: WatchSpec }
	| { op: "seen"; id: string; offset: number }
	/** A change watch's command started again, after the computer restarted: its process, and its job there (WatchSpec.run). */
	| { op: "runner"; id: string; pid: number; run?: string }
	| { op: "end"; id: string; reason: string }
	/** A watch Desk runs (desk.ts), so the conversation keeps its name taken; computer: the one whose Desk keeps it. */
	| { op: "desk"; id: string; watch: string; computer?: string }
	/** The agent was told that Desk ended that watch without telling it, as when its conversation moved (desk.ts). */
	| { op: "gone"; id: string; watch: string };

const registryKey = Symbol.for("gunba.pi-watch.v1");
const registry = ((globalThis as Record<symbol, unknown>)[registryKey] ??= new Map<string, number>()) as Map<string, number>;
const listKey = Symbol.for("gunba.pi-watch.list.v1");
const lists = ((globalThis as Record<symbol, unknown>)[listKey] ??= new Map<string, string[]>()) as Map<string, string[]>;
/** Watches active in a conversation. pi-plan holds automatic plan rounds while there are any. */
export const activeWatches = (sessionId: string): number => registry.get(sessionId) ?? 0;
/** A conversation's active watches as its agent reads them ("w3: \`make\`"), once pi-watch runs in its process. */
export const watchList = (sessionId: string): readonly string[] | undefined => lists.get(sessionId);
/** Records what a conversation's watches are, for activeWatches and watchList, and tells pi-plan. */
export function announceWatches(pi: ExtensionAPI, sessionId: string, items: string[] | undefined): void {
	if (items?.length) { registry.set(sessionId, items.length); lists.set(sessionId, items); }
	else { registry.delete(sessionId); if (items) lists.set(sessionId, []); else lists.delete(sessionId); }
	try { pi.events.emit(WATCH_CHANGED, { sessionId, count: items?.length ?? 0 }); } catch { /* the session is gone */ }
}

export const Parameters = Type.Object({
	command: Type.Optional(Type.String({ description: "Shell command, run once: its end wakes you, not its output. With every, re-run." })),
	program: Type.Optional(Type.String({ description: "A program, as for codemode, re-run every every seconds instead of a command; it can call any operation." })),
	every: Type.Optional(Type.Integer({ minimum: 1, description: "Seconds between runs. Wakes you on a change, then ends, unless keep." })),
	keep: Type.Optional(Type.Boolean({ description: "With every: keep watching after a result wakes you, waking you for each later one, until stopped or hours end." })),
	until: Type.Optional(Type.String({ description: "Wake after a delay (90s, 5m, 2h), at HH:MM (local) or at an ISO time." })),
	wake_when: Type.Optional(Type.String({ description: "Wake only when this is true of the output, in plain words; a command run once also wakes you when it ends. Leave it out to be woken by any change (with every), or by the end alone. For a command that prints things to act on before it ends, or never ends: \"any new output\"." })),
	hours: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: "With command or program: by when you expect it, in hours. If it hasn't woken you by then, it ends and wakes you with its latest reading, so a check that can no longer come true doesn't wait for ever." })),
	computer: Type.Optional(Type.String({ description: "Run the command or program on another of Jordan's computers, by name or ID as agent_list shows." })),
	cwd: Type.Optional(Type.String({ description: "With computer: the folder to run it in there (default: its home folder)." })),
	stop: Type.Optional(Type.String({ description: "Watch ID to stop." })),
	close: Type.Optional(Type.Boolean({ description: "Close this conversation until a watch wakes it." })),
}, { additionalProperties: false });
export type Params = Static<typeof Parameters>;

/** What a conversation's watch tool and bash need from whoever runs its watches: this process or Desk. */
export interface WatchBackend {
	readonly sessionId: string;
	readonly bashFolder: string;
	restore(): void;
	close(shutdown?: boolean): void;
	call(input: Params, ctx: ExtensionContext, label?: string, signal?: AbortSignal): Promise<string>;
	useContext(ctx: ExtensionToolContext): void;
	keepOpen(): void;
	shell(): Shell;
	/** Starts a bash call's command, with its files in `folder`; resolves once a runner has it. */
	launch(spec: WatchSpec, folder: string, env?: NodeJS.ProcessEnv): Promise<void>;
	/** A bash command that outlived its call's wait goes on as a watch; its name is set. */
	adopt(spec: WatchSpec): WatchSpec;
	/** Stops a bash call's command before it became a watch. */
	stopRun(spec: WatchSpec): void;
}

/** Whether a wake_when asks only for any change or new output, such as "changed" or "when the output changes". */
export function anyChange(condition: string): boolean {
	return /^(?:on |at |upon |when |if |whenever )?(?:any |a )?(?:(?:the |its )?(?:output|result|results|value|status|state|it|anything|something)(?: has| is)? )?(?:changes?|changed|differs?|is different|updates?|updated|new output|any output)(?: at all)?[.!]?$/i
		.test(condition.trim().replace(/\s+/g, " "));
}

/**
 * Checks what a call asks for and returns the watch it describes, or a reason to refuse it. stop and listing are the
 * callers'. `counts` are the agent's time and command watches already active.
 */
export function plannedWatch(params: Omit<Params, "close" | "stop">, ctx: ExtensionContext, label: string | undefined, counts: { times: number; commands: number },
	list: () => string, now = Date.now()): WatchSpec {
	const given = Object.entries(params).filter(([, value]) => value !== undefined).map(([key]) => key);
	if ([params.command, params.program, params.until].filter(value => value !== undefined).length > 1)
		throw new Error("Give one of command, program or until; hours sets how long a command or program watch lasts.");
	if (params.program !== undefined && params.every === undefined) throw new Error("A program watch needs every: the seconds between its runs.");
	if (params.program !== undefined && !params.program.trim()) throw new Error("program is empty.");
	if (params.until !== undefined && params.computer !== undefined)
		throw new Error("until wakes you from this computer: leave computer out. On another computer, a watch runs a command or program.");
	if (params.until !== undefined && given.length > 1) throw new Error("until wakes you after a delay or at a time (5m, HH:MM or an ISO time) and takes nothing else; to check something repeatedly, give command with every. Either way, end your turn and you are woken.");
	if (params.keep !== undefined && params.every === undefined) throw new Error("keep goes with every: it keeps a re-run command or program reporting after it first wakes you.");
	if (params.cwd !== undefined && params.computer === undefined) throw new Error("cwd names the folder on another computer; give computer too. Here, watches run in this conversation's folder.");
	// "changed" and the like ask for what leaving wake_when out does; judged as a condition, they woke agents unreliably.
	const command = params.command?.trim(), condition = params.wake_when?.trim(), wakeWhen = condition && !anyChange(condition) ? condition : undefined;
	if (params.command !== undefined && !command) throw new Error("command is empty.");
	if (params.until !== undefined ? counts.times >= MAX_TIMES : counts.commands >= MAX_COMMANDS)
		throw new Error(`At most ${params.until !== undefined ? `${MAX_TIMES} time` : `${MAX_COMMANDS} command`} watches can run at once. ${list()}`);
	const at = params.until !== undefined ? parseTime(params.until, now) : undefined;
	return {
		id: "", mode: at !== undefined ? "time" : params.every !== undefined ? "change" : "output",
		...(command ? { command } : {}), ...(params.program !== undefined ? { program: params.program } : {}),
		...(params.every !== undefined ? { every: params.every } : {}), ...(at !== undefined ? { at } : {}),
		...(wakeWhen ? { wakeWhen } : {}), ...(at === undefined && params.every === undefined && !condition ? { quiet: true } : {}), ...(params.keep ? { keep: true } : {}),
		cwd: ctx.cwd, created: now, ...(at !== undefined ? { expires: at } : params.hours !== undefined ? { expires: now + params.hours * 3_600_000 } : {}),
		computer: hostname(), ...(label ? { label } : {}),
	};
}

/** How long starting a re-run watch waits for its first reading, as bash waits for a command. */
export const FIRST_READING_MS = 60_000;
const READING_CHARS = 2_000;

/**
 * A re-run watch's first reading, for the reply that starts it; empty when none came within FIRST_READING_MS. On 2 Dec
 * 2026 four watches had waited 11 to 17 days for something that could not happen: two whose job had finished before
 * their first run, so their reading never changed, and two whose command failed on a missing folder at every run.
 */
export async function firstReading(spec: WatchSpec, wait = FIRST_READING_MS, signal?: AbortSignal): Promise<string> {
	if (spec.mode !== "change" || !spec.change) return "";
	for (const until = Date.now() + wait; ;) {
		let output: unknown;
		try { output = (JSON.parse(readFileSync(spec.change, "utf8")) as { output?: unknown }).output; } catch { /* not written yet */ }
		if (typeof output === "string") {
			// The end, where the runner puts a failed run's exit code.
			const text = output.trim() ? clip(output.trimEnd(), READING_CHARS) : "(no output)";
			return `First reading${spec.wakeWhen ? "" : ", which only sets the baseline: a later change wakes you"}:\n${text}`;
		}
		if (Date.now() >= until || signal?.aborted) return "";
		await new Promise(resolve => setTimeout(resolve, 500));
	}
}

/** What the agent is told when a watch starts: its first reading, if any, and the errors its command throws away. */
export function startedText(spec: WatchSpec, where?: string, reading = "", errors = ""): string {
	const ending = !spec.expires || spec.mode === "time" ? ""
		: spec.keep ? ` It ends at ${when(spec.expires)} and wakes you with its latest reading.`
		: ` If it hasn't woken you by ${when(spec.expires)}, it ends then and wakes you with its latest reading.`, on = where ? ` on ${where}` : "";
	const then = spec.keep ? "; it keeps watching, and wakes you for each later one, until stopped" : "; the watch then ends";
	const text = spec.mode === "time" ? `Watching as ${spec.id}: you'll be woken at ${when(spec.at!)}.`
		: spec.program !== undefined ? `Watching as ${spec.id}${on}, running the program every ${interval(spec.every!)}: you'll be woken when ${spec.wakeWhen ? "a run's result shows that" : "its result changes"}${then}.${ending}`
		: spec.mode === "change" ? `Watching as ${spec.id}${on}, every ${interval(spec.every!)}: you'll be woken when ${spec.wakeWhen ? "a run's output shows that" : "its output changes"}${then}.${ending}`
		: `Watching as ${spec.id}${on}: you'll be woken ${spec.quiet ? "when it ends, not by its output (wake_when is for that)" : `${spec.wakeWhen ? "when its output shows that" : "with its new output"}, and when it ends`}.${ending}${spec.log ? ` Output: ${spec.log}` : ""}`;
	const hidden = errors ? `\nThe command throws away these errors. If they mean that it can't work, it will go on reading as if it were still waiting:\n${errors}` : "";
	return `${text}${reading || hidden ? `${reading && `\n${reading}`}${hidden}\n` : " "}End your turn now unless you have other work.`;
}

