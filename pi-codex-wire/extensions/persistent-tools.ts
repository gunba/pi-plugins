import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SLEEP_TOOL, UP_NEXT_STATUS, utc } from "./persistent.ts";

/** codex-rs core/src/tools/handlers/sleep.rs MAX_SLEEP_DURATION_MS. */
const MAX_SLEEP_MS = 12 * 60 * 60 * 1000;

/**
 * Persistent mode's tools (persistent.ts turns them on with the mode). They are an extension of their own because a
 * helper loads the extension file of each of its parent's tools: it must not load index.ts, which registers the
 * Codex provider the helper is bound to.
 *
 * The sleep is declared to the model rather than called from programs, as Codex declares it (DirectModelOnly): a
 * program would hold one of the process's two program workers for hours, and pi-tools stops a program's call after
 * five minutes. The clock's other tool is in the clock namespace, which Codex's instructions name (clock.curr_time).
 */
export default function persistentTools(pi: ExtensionAPI): void {
	const sleepers = new Set<() => void>();
	pi.on("input", () => { for (const wake of sleepers) wake(); });
	pi.registerTool({
		name: SLEEP_TOOL,
		label: "Sleep",
		exposure: "model-only",
		defaultActive: false,
		description: "Pause execution for a specified duration. The sleep ends early when new input arrives for the active turn. Returns the elapsed wall-clock time.",
		promptSnippet: "Wait without ending the turn (Persistent mode)",
		parameters: Type.Object({ duration_ms: Type.Number({ description: `How long to sleep in milliseconds. Must be between 1 and ${MAX_SLEEP_MS}.` }) }),
		async execute(_id, params, signal, _update, ctx) {
			if (!(params.duration_ms >= 1 && params.duration_ms <= MAX_SLEEP_MS)) throw new Error(`duration_ms must be between 1 and ${MAX_SLEEP_MS}`);
			signal?.throwIfAborted();
			const started = Date.now();
			const interrupted = ctx.hasPendingMessages() || await new Promise<boolean>((done, fail) => {
				let poll: NodeJS.Timeout | undefined;
				const finish = (value: boolean) => { clearTimeout(timer); clearInterval(poll); sleepers.delete(wake); signal?.removeEventListener("abort", abort); done(value); };
				const wake = () => finish(true);
				const abort = () => { clearTimeout(timer); clearInterval(poll); sleepers.delete(wake); fail(signal!.reason ?? new Error("Sleep cancelled.")); };
				const timer = setTimeout(() => finish(false), params.duration_ms);
				// Messages from other agents and watches arrive without an input event.
				poll = setInterval(() => { if (ctx.hasPendingMessages()) finish(true); }, 1000);
				sleepers.add(wake);
				if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
			});
			const text = `Wall time: ${((Date.now() - started) / 1000).toFixed(4)} seconds\n${interrupted ? "Sleep interrupted by new input." : "Sleep completed."}`;
			return { content: [{ type: "text" as const, text }], details: undefined };
		},
	});
	pi.registerTool({
		name: "clock__curr_time",
		label: "Current time",
		namespace: { name: "clock", description: "Tools for reading and waiting on time." },
		defaultActive: false,
		description: "Return the current time in UTC.",
		promptSnippet: "The current time in UTC (Persistent mode)",
		parameters: Type.Object({}),
		async execute() {
			const now = utc(Date.now());
			return { content: [{ type: "text" as const, text: `It is ${now}.` }], details: undefined, structuredContent: { current_time: now } };
		},
	});
	pi.registerTool({
		name: "update_up_next",
		label: "Up next",
		defaultActive: false,
		description: "Show Jordan what you will do next while you wait: a concise casual first-person description, set immediately before sleeping. An empty up_next clears it when active work resumes.",
		promptSnippet: "Say what you'll do after a sleep (Persistent mode)",
		parameters: Type.Object({
			up_next: Type.String({ description: "What you will do after waking, in the first person; empty clears it." }),
			history_summary: Type.Optional(Type.String({ description: "What has been done so far, only when meaningful progress occurred." })),
		}),
		async execute(_id, params, _signal, _update, ctx) {
			const text = params.up_next.trim();
			ctx.ui.setStatus(UP_NEXT_STATUS, text ? `Up next: ${text.slice(0, 200)}` : undefined);
			return { content: [{ type: "text" as const, text: text ? "Up next is shown." : "Up next is cleared." }], details: undefined };
		},
	});
}
