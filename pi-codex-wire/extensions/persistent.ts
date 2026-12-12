import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Persistent mode as Codex runs it (codex-rs 0.177: core/src/context/world_state/persistent_mode.rs,
 * core/src/session/time_reminder.rs, core/src/tools/handlers/sleep.rs). The model's catalog entry supplies the
 * instructions and the turn's time budget; Codex sends the effort "disabled" (model-shape.ts requestEffort), developer
 * messages saying the mode is on, each turn's deadline and the time before each model call, and a sleep tool that ends
 * when new input arrives. Desk records the mode's messages in the conversation as hidden custom messages
 * (PERSISTENT_MESSAGE), so a request sends the same history every time and its cache holds.
 */
export const PERSISTENT_MESSAGE = "codex-persistent";

const REPLACEMENT_NOTICE = "These persistent-mode instructions replace all previously provided persistent-mode instructions.";
const REMOVAL_NOTICE = "The previously provided persistent-mode instructions no longer apply.";
const BUDGET_CLEARED = "The previous reasoning budget and deadline no longer apply.";
/** codex-rs core/src/tools/handlers/sleep.rs MAX_SLEEP_DURATION_MS. */
const MAX_SLEEP_MS = 12 * 60 * 60 * 1000;
export const PERSISTENT_TOOLS = ["clock_sleep", "clock_curr_time", "update_up_next"];

/** The catalog's persistent_turn_budget (codex-rs protocol/src/openai_models.rs PersistentTurnBudget). */
interface TurnBudget { instructions: string; deadline_template: string; budget_seconds: number; refresh_interval_seconds?: number }
interface Texts { instructions: string; budget?: TurnBudget }
/** What a PERSISTENT_MESSAGE carries: a mode switch, the budget a turn started with, or the end of a budget. */
interface Marker {
	mode?: boolean;
	instructions?: string;
	budget?: { text: string; start: number; seconds: number; refresh?: number; template: string };
	cleared?: true;
}
type Message = { role: string; timestamp?: number; customType?: string; details?: unknown; stopReason?: string };
type System = { role: "system"; content: string; timestamp: number };

/** Codex's time format (codex-rs core/src/context/current_time_reminder.rs). */
export const utc = (ms: number) => `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const system = (content: string, timestamp: number): System => ({ role: "system", content, timestamp });
const reminder = (at: number) => system(`<current_time_reminder>It is ${utc(at)}.</current_time_reminder>`, at);
const marker = (message: Message): Marker | undefined =>
	message.role === "custom" && message.customType === PERSISTENT_MESSAGE ? (message.details ?? {}) as Marker : undefined;

// Catalog texts by model slug, kept on disk so a conversation can offer the mode before its first request.
const known = new Map<string, Texts | null>();
let store: string | undefined;
export function persistentStore(directory: string): void {
	store = join(directory, "persistent.json");
	try { for (const [slug, texts] of Object.entries(JSON.parse(readFileSync(store, "utf8")) as Record<string, Texts>)) if (!known.has(slug)) known.set(slug, texts); }
	catch { /* Nothing recorded yet. */ }
}
function validBudget(value: unknown): TurnBudget | undefined {
	const budget = value as Partial<TurnBudget> | null | undefined;
	if (!budget || typeof budget.instructions !== "string" || typeof budget.deadline_template !== "string"
		|| !Number.isSafeInteger(budget.budget_seconds) || budget.budget_seconds! <= 0) return;
	const refresh = Number.isSafeInteger(budget.refresh_interval_seconds) && budget.refresh_interval_seconds! > 0 ? budget.refresh_interval_seconds : undefined;
	return { instructions: budget.instructions, deadline_template: budget.deadline_template, budget_seconds: budget.budget_seconds!, ...(refresh ? { refresh_interval_seconds: refresh } : {}) };
}
/** Records what a catalog entry says about Persistent: offered when its reasoning levels list it. */
export function recordPersistent(slug: string, levels: unknown, messages: unknown): void {
	const offered = Array.isArray(levels) && levels.some(level => (level as { effort?: unknown })?.effort === "persistent");
	const catalog = (messages ?? {}) as { persistent_instructions?: unknown; persistent_turn_budget?: unknown };
	const budget = validBudget(catalog.persistent_turn_budget);
	const texts: Texts | null = offered ? { instructions: typeof catalog.persistent_instructions === "string" ? catalog.persistent_instructions : "", ...(budget ? { budget } : {}) } : null;
	if (JSON.stringify(known.get(slug) ?? null) === JSON.stringify(texts)) return;
	known.set(slug, texts);
	if (!store) return;
	try {
		const saved = Object.fromEntries([...known].filter(([, value]) => value)) as Record<string, Texts>;
		mkdirSync(join(store, ".."), { recursive: true });
		const temporary = `${store}.${randomUUID()}.tmp`;
		writeFileSync(temporary, JSON.stringify(saved), { mode: 0o600 });
		try { renameSync(temporary, store); } finally { rmSync(temporary, { force: true }); }
	} catch { /* The catalog is fetched again with the next request. */ }
}
/** The catalog's Persistent texts for this model, when it offers the mode. */
export function persistentTexts(model: { provider: string; id: string; api?: string } | undefined): Texts | undefined {
	return model?.provider === "openai-codex" && model.api === "openai-codex-responses" ? known.get(model.id) ?? undefined : undefined;
}

/**
 * The model with every reasoning level sent as Persistent's effort, "disabled" (codex-rs
 * protocol/src/openai_models/reasoning_effort.rs). Pi then sends it as Codex does, in the request or as a
 * configuration update, and records it on the reply, so later requests repeat the same history.
 */
export function persistentModel<T extends { thinkingLevelMap?: object }>(model: T): T {
	return { ...model, thinkingLevelMap: Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(level => [level, "disabled"])) };
}

/** Whether the branch's latest mode switch turned Persistent on. */
export function persistentOn(branch: readonly { type: string; message?: Message }[]): boolean {
	for (let index = branch.length - 1; index >= 0; index--) {
		const mode = branch[index]!.type === "message" ? marker(branch[index]!.message!)?.mode : undefined;
		if (mode !== undefined) return mode;
	}
	return false;
}

/**
 * The conversation as Codex sends it in Persistent mode: each PERSISTENT_MESSAGE becomes the developer messages it
 * recorded, and within a turn that has a budget, every model call is preceded by the time, then by a new deadline once
 * refresh_interval_seconds has passed since the last. Messages after a compaction that dropped the instructions start
 * with them again (current). A model that doesn't offer the mode gets none of it. Undefined when nothing changes.
 */
export function persistentContext<T extends Message>(messages: T[], offered: boolean,
	current: { mode?: string; budget?: Marker["budget"] } = {}): (T | System)[] | undefined {
	if (!messages.some(message => marker(message)) && !current.mode && !current.budget) return;
	if (!offered) return messages.filter(message => !marker(message));
	const out: (T | System)[] = [];
	let budget: Marker["budget"] | undefined, last: number | undefined;
	const head = messages[0]?.role === "compactionSummary" ? 1 : 0;
	const call = () => {
		const at = last;
		last = undefined;
		if (!budget || at === undefined) return;
		out.push(reminder(at));
		if (budget.refresh && at - budget.start >= budget.refresh * 1000) {
			budget = { ...budget, start: at };
			out.push(system(`<developer_instructions>${budget.template.replace("{{ deadline }}", utc(at + budget.seconds * 1000))} This replaces the previous task deadline.</developer_instructions>`, at));
		}
	};
	messages.forEach((message, index) => {
		if (index === head && (current.mode || current.budget)) {
			// Compaction kept none of the mode's messages: the new window needs them in full, as Codex's world state does.
			const marks = messages.map(marker);
			if (current.mode && !marks.some(mark => mark?.instructions)) out.push(system(current.mode, message.timestamp ?? 0));
			if (current.budget && !marks.some(mark => mark?.budget?.start === current.budget!.start)) {
				out.push(system(current.budget.text, current.budget.start)); budget = current.budget;
			}
		}
		const mark = marker(message);
		if (mark) {
			if (mark.instructions) out.push(system(mark.instructions, message.timestamp ?? 0));
			if (mark.budget) { out.push(system(mark.budget.text, mark.budget.start)); budget = mark.budget; }
			if (mark.cleared) { out.push(system(BUDGET_CLEARED, message.timestamp ?? 0)); budget = undefined; }
			return;
		}
		if (message.role === "assistant") {
			call();
			out.push(message);
			// A turn's budget ends with it; a later turn in the mode records its own.
			if (message.stopReason !== "toolUse") budget = undefined;
			return;
		}
		out.push(message);
		// The turn's own message precedes the budget it records.
		if (typeof message.timestamp === "number") last = message.timestamp;
	});
	call();
	return out;
}

/** The developer message that turns the mode on (with the replacement notice when it was already on) or off. */
function modeText(on: boolean, instructions: string, replacing: boolean): string {
	const body = !on ? REMOVAL_NOTICE : replacing ? `${REPLACEMENT_NOTICE}\n\n${instructions.trim()}` : instructions.trim();
	return `<persistent_mode>\n${body}\n</persistent_mode>`;
}

/**
 * The /persistent command, the hidden messages a turn in the mode records, the context hook that sends them and the
 * time, and the clock and Up Next tools. changed() is called when the mode or its availability changes.
 */
export default function persistentMode(pi: ExtensionAPI, changed: (ctx: ExtensionContext) => void): { active: () => boolean } {
	let on = false, offered: Texts | undefined, budget: Marker["budget"] | undefined, upNext = false;
	const sleepers = new Set<() => void>();
	const refresh = (ctx: ExtensionContext) => {
		on = persistentOn(ctx.sessionManager.getBranch() as never);
		offered = persistentTexts(ctx.model);
		const tools = pi.getActiveTools(), want = on && !!offered;
		const next = want ? [...new Set([...tools, ...PERSISTENT_TOOLS])] : tools.filter(name => !PERSISTENT_TOOLS.includes(name));
		if (next.length !== tools.length) pi.setActiveTools(next);
		if (!want && upNext) { ctx.ui.setStatus("codex-up-next", undefined); upNext = false; }
		changed(ctx);
	};
	const lastMarker = (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch() as { type: string; message?: Message }[];
		for (let index = branch.length - 1; index >= 0; index--) {
			const mark = branch[index]!.type === "message" ? marker(branch[index]!.message!) : undefined;
			if (mark && (mark.budget || mark.cleared)) return mark;
		}
	};
	const latestMode = (ctx: ExtensionContext) => {
		const branch = ctx.sessionManager.getBranch() as { type: string; message?: Message }[];
		for (let index = branch.length - 1; index >= 0; index--) {
			const mark = branch[index]!.type === "message" ? marker(branch[index]!.message!) : undefined;
			if (mark?.instructions) return mark;
		}
	};

	pi.on("session_start", (_event, ctx) => { budget = undefined; refresh(ctx); });
	pi.on("session_tree", (_event, ctx) => { budget = undefined; refresh(ctx); });
	pi.on("model_select", (_event, ctx) => refresh(ctx));
	pi.on("input", () => { for (const wake of sleepers) wake(); });
	pi.on("before_agent_start", (_event, ctx) => {
		offered = persistentTexts(ctx.model);
		if (!offered) { budget = undefined; return; }
		if (on && offered.budget) {
			const start = Math.floor(Date.now() / 1000) * 1000, plan = offered.budget;
			const deadline = plan.deadline_template.replace("{{ deadline }}", utc(start + plan.budget_seconds * 1000));
			budget = { text: `<developer_instructions>${plan.instructions}</developer_instructions>\n\n${deadline}`, start,
				seconds: plan.budget_seconds, template: plan.deadline_template, ...(plan.refresh_interval_seconds ? { refresh: plan.refresh_interval_seconds } : {}) };
			return { message: { customType: PERSISTENT_MESSAGE, content: budget.text, display: false, details: { budget } satisfies Marker } };
		}
		budget = undefined;
		if (lastMarker(ctx)?.budget) return { message: { customType: PERSISTENT_MESSAGE, content: BUDGET_CLEARED, display: false, details: { cleared: true } satisfies Marker } };
	});
	pi.on("agent_end", () => { budget = undefined; });
	pi.on("context", (event, ctx) => {
		const mode = on ? latestMode(ctx)?.instructions : undefined;
		const messages = persistentContext(event.messages as Message[], !!persistentTexts(ctx.model), { mode, budget: on ? budget : undefined });
		return messages ? { messages: messages as typeof event.messages } : undefined;
	});

	pi.registerCommand("persistent", {
		description: "GPT-6.3 Astra's Persistent mode for this conversation: on, off or status",
		handler: async (args, ctx) => {
			const action = args.trim() || "status";
			const texts = persistentTexts(ctx.model);
			if (action === "status") {
				ctx.ui.notify(texts ? `Persistent mode is ${on ? "on" : "off"} in this conversation.`
					: `${ctx.model?.name ?? "This model"} doesn't offer Persistent mode.`, "info");
				return;
			}
			if (action !== "on" && action !== "off") { ctx.ui.notify("Use /persistent on, /persistent off or /persistent status.", "warning"); return; }
			if (!texts) { ctx.ui.notify(`${ctx.model?.name ?? "This model"} doesn't offer Persistent mode.`, "warning"); return; }
			if (!ctx.isIdle()) { ctx.ui.notify("Stop the conversation's turn before changing Persistent mode.", "warning"); return; }
			const next = action === "on";
			if (next === on) { ctx.ui.notify(`Persistent mode is already ${on ? "on" : "off"}.`, "info"); return; }
			const instructions = modeText(next, texts.instructions, false);
			pi.sendMessage({ customType: PERSISTENT_MESSAGE, content: instructions, display: false, details: { mode: next, instructions } satisfies Marker });
			refresh(ctx);
			ctx.ui.notify(next ? "Persistent mode is on: GPT-6.3 Astra keeps working on each request for up to a day, checking and improving its work, and uses more of the plan's allowance."
				: "Persistent mode is off.", "info");
		},
	});

	pi.registerTool({
		name: "clock_sleep",
		label: "Sleep",
		defaultActive: false,
		description: "Pause execution for a specified duration. The sleep ends early when new input arrives for the active turn. Returns the elapsed wall-clock time.",
		promptSnippet: "Wait without ending the turn (Persistent mode)",
		parameters: Type.Object({ duration_ms: Type.Number({ description: `How long to sleep in milliseconds. Must be between 1 and ${MAX_SLEEP_MS}.` }) }),
		async execute(_id, params, signal, _update, ctx) {
			if (!(params.duration_ms >= 1 && params.duration_ms <= MAX_SLEEP_MS)) throw new Error(`duration_ms must be between 1 and ${MAX_SLEEP_MS}`);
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
		name: "clock_curr_time",
		label: "Current time",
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
			ctx.ui.setStatus("codex-up-next", text ? `Up next: ${text.slice(0, 200)}` : undefined);
			upNext = !!text;
			return { content: [{ type: "text" as const, text: text ? "Up next is shown." : "Up next is cleared." }], details: undefined };
		},
	});
	return { active: () => on && !!offered };
}
