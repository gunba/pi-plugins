import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CHECKPOINT } from "./checkpoint-state.ts";

/**
 * Persistent mode as Codex runs it (codex-rs 0.177: core/src/context/world_state/persistent_mode.rs,
 * core/src/session/time_reminder.rs, core/src/tools/handlers/sleep.rs). The model's catalog entry supplies the
 * instructions and the turn's time budget; Codex sends the effort "disabled", developer messages saying the mode is on,
 * each turn's deadline and the time before each model call, and a sleep tool that ends when new input arrives
 * (persistent-tools.ts). Desk records the mode's messages in the conversation as hidden custom messages
 * (PERSISTENT_MESSAGE) and derives everything else from the saved conversation, so a request sends the same history
 * every time and its cache holds.
 */
export const PERSISTENT_MESSAGE = "codex-persistent";

const REPLACEMENT_NOTICE = "These persistent-mode instructions replace all previously provided persistent-mode instructions.";
const REMOVAL_NOTICE = "The previously provided persistent-mode instructions no longer apply.";
const BUDGET_CLEARED = "The previous reasoning budget and deadline no longer apply.";
/** The tools persistent-tools.ts registers, active only while the mode is on. */
export const SLEEP_TOOL = "clock_sleep";
export const PERSISTENT_TOOLS = [SLEEP_TOOL, "clock__curr_time", "update_up_next"];
/** Where update_up_next shows its text; cleared when a turn ends. */
export const UP_NEXT_STATUS = "codex-up-next";

/** The catalog's persistent_turn_budget (codex-rs protocol/src/openai_models.rs PersistentTurnBudget). */
interface TurnBudget { instructions: string; deadline_template: string; budget_seconds: number; refresh_interval_seconds?: number }
/** instructions is empty when the catalog gives none, which Codex reads as no instructions. */
interface Texts { instructions: string; budget?: TurnBudget }
type Budget = { text: string; start: number; seconds: number; refresh?: number; template: string };
/**
 * What a PERSISTENT_MESSAGE carries: a mode switch (mode, with source, the catalog text it turned on with, and
 * instructions, the developer message it sends), the budget a turn started with, or the end of a budget.
 */
interface Marker { mode?: boolean; source?: string; instructions?: string; budget?: Budget; cleared?: true }
type Message = { role: string; timestamp?: number; customType?: string; details?: unknown };
type System = { role: "system"; content: string; timestamp: number };
/** Pi saves a custom message as a custom_message entry (SessionManager.appendCustomMessageEntry). */
type Entry = { type: string; id?: string; customType?: string; details?: unknown; firstKeptEntryId?: string;
	message?: { role?: string; stopReason?: string }; targetId?: string; replacement?: unknown };
type Head = { instructions?: string; budget?: Budget };

/** Codex's time format (codex-rs core/src/context/current_time_reminder.rs). */
export const utc = (ms: number) => `${new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19).replace("T", " ")} UTC`;
const system = (content: string, timestamp: number): System => ({ role: "system", content, timestamp });
const modeMessage = (body: string) => `<persistent_mode>\n${body.trim()}\n</persistent_mode>`;
const marker = (message: Message): Marker | undefined =>
	message.role === "custom" && message.customType === PERSISTENT_MESSAGE ? (message.details ?? {}) as Marker : undefined;
const entryMarker = (entry: Entry): Marker | undefined =>
	entry.type === "custom_message" && entry.customType === PERSISTENT_MESSAGE ? (entry.details ?? {}) as Marker : undefined;
/** The catalog text a mode switch turned on with; Desk 0.5.474 recorded only the message it sent. */
const sourceOf = (mark: Marker | undefined): string | undefined => mark?.source
	?? (mark?.mode && mark.instructions ? /^<persistent_mode>\n([\s\S]*)\n<\/persistent_mode>$/.exec(mark.instructions)?.[1]?.trim() : undefined);

// Catalog texts by model slug, kept on disk so a conversation can offer the mode before its first request.
const known = new Map<string, Texts | null>();
let store: string | undefined, storeRead = 0;
function readStore(): void {
	if (!store) return;
	try {
		const changed = statSync(store).mtimeMs;
		if (changed === storeRead) return;
		storeRead = changed;
		for (const [slug, texts] of Object.entries(JSON.parse(readFileSync(store, "utf8")) as Record<string, Texts>)) if (!known.has(slug)) known.set(slug, texts);
	} catch { /* Nothing recorded yet. */ }
}
export function persistentStore(directory: string): void {
	store = join(directory, "persistent.json");
	readStore();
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
	const texts: Texts | null = offered ? { instructions: typeof catalog.persistent_instructions === "string" ? catalog.persistent_instructions.trim() : "", ...(budget ? { budget } : {}) } : null;
	if (JSON.stringify(known.get(slug) ?? null) === JSON.stringify(texts)) return;
	known.set(slug, texts);
	if (!store) return;
	try {
		const saved = Object.fromEntries([...known].filter(([, value]) => value)) as Record<string, Texts>;
		mkdirSync(join(store, ".."), { recursive: true });
		const temporary = `${store}.${randomUUID()}.tmp`;
		writeFileSync(temporary, JSON.stringify(saved), { mode: 0o600 });
		try { renameSync(temporary, store); storeRead = statSync(store).mtimeMs; } finally { rmSync(temporary, { force: true }); }
	} catch { /* The catalog is fetched again with the next request. */ }
}
/** The catalog's Persistent texts for this model, when it offers the mode. Another conversation may have saved them. */
export function persistentTexts(model: { provider: string; id: string; api?: string } | undefined): Texts | undefined {
	if (model?.provider !== "openai-codex" || model.api !== "openai-codex-responses") return;
	if (!known.has(model.id)) readStore();
	return known.get(model.id) ?? undefined;
}

/**
 * The model with every reasoning level sent as Persistent's effort, "disabled" (codex-rs
 * protocol/src/openai_models/reasoning_effort.rs). Pi then sends it as Codex does, in the request or as a
 * configuration update, and records it on the reply, so later requests repeat the same history.
 */
export function persistentModel<T extends { thinkingLevelMap?: object }>(model: T): T {
	return { ...model, thinkingLevelMap: Object.fromEntries(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(level => [level, "disabled"])) };
}

/** The latest marker on the branch that passes test. */
function latest(branch: readonly Entry[], test: (mark: Marker) => boolean): Marker | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const mark = entryMarker(branch[index]!);
		if (mark && test(mark)) return mark;
	}
}
/** Whether the branch's latest mode switch turned Persistent on. */
export function persistentOn(branch: readonly Entry[]): boolean {
	return latest(branch, mark => mark.mode !== undefined)?.mode ?? false;
}
/**
 * What the latest compaction left out of the mode's messages and still applies: Codex sends a new context window the
 * instructions and the running turn's budget in full. Taken from the saved conversation, so every later request
 * starts the same way.
 */
export function persistentHead(branch: readonly Entry[]): Head {
	const { cut, compacted } = compactionCut(branch);
	let mode: Marker | undefined, budget: number | undefined;
	for (let index = 0; index < cut; index++) {
		const mark = entryMarker(branch[index]!);
		if (mark?.mode !== undefined) mode = mark;
		if (mark?.budget || mark?.cleared) budget = mark.budget ? index : undefined;
	}
	const source = mode?.mode ? sourceOf(mode) : undefined;
	return { ...(source ? { instructions: modeMessage(source) } : {}), ...(budget !== undefined && carries(branch, budget, compacted) ? { budget: entryMarker(branch[budget]!)!.budget } : {}) };
}
/**
 * Whether the budget recorded at index start still applies after the compaction at index compacted. Codex carries a
 * budget into a new window only when it compacts in the middle of the budget's turn, so it applies while no later
 * marker replaced it and, at each compaction since it began, the last message the model saw wasn't a final reply (a
 * turn that had ended then, or a new turn without the mode, isn't continued by later ones). Pi drops a reply that
 * overflowed the window (context_edit) before compacting and continuing the turn.
 */
function carries(branch: readonly Entry[], start: number, compacted: number): boolean {
	const omitted = new Set(branch.slice(0, compacted).filter(entry => entry.type === "context_edit" && entry.replacement === null).map(entry => entry.targetId));
	let last: Entry["message"];
	for (const entry of branch.slice(start + 1, compacted + 1)) {
		const mark = entryMarker(entry);
		if (mark?.budget || mark?.cleared) return false;
		if (entry.type === "message" && !omitted.has(entry.id)) last = entry.message;
		if (entry.type === "compaction" && last?.role === "assistant" && last.stopReason !== "toolUse") return false;
	}
	return true;
}
/**
 * Where the latest compaction's window begins (its first kept entry; the whole branch without one) and the compaction
 * entry's own index (-1 without one).
 */
function compactionCut(branch: readonly Entry[]): { cut: number; compacted: number } {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "compaction") continue;
		const kept = branch.findIndex(item => item.id === entry.firstKeptEntryId);
		return { cut: kept >= 0 && kept < index ? kept : index, compacted: index };
	}
	return { cut: 0, compacted: -1 };
}
/** The budget the context hook applies to the next turn unless it records another: the window's last, or the head's. */
function runningBudget(branch: readonly Entry[]): Budget | undefined {
	const { cut } = compactionCut(branch);
	for (let index = branch.length - 1; index >= cut; index--) {
		const mark = entryMarker(branch[index]!);
		if (mark?.budget || mark?.cleared) return mark.budget;
	}
	return persistentHead(branch).budget;
}
/** The conversation without the mode's messages, for a model that can't use them (summaries, briefs). */
export function withoutPersistent<T extends Message>(messages: T[]): T[] {
	return messages.some(message => marker(message)) ? messages.filter(message => !marker(message)) : messages;
}

/**
 * The conversation as Codex sends it in Persistent mode: each PERSISTENT_MESSAGE becomes the developer messages it
 * recorded, and while a budget applies (until the next marker), each model call is preceded by the time, at most once
 * a second, then by a new deadline once refresh_interval_seconds has passed since the last. Markers a turn records
 * after its prompt (before_agent_start) go before the prompt, where Codex records its world state; the time
 * reminder follows it. head (persistentHead) follows the system prompt and any compaction summary. A model that doesn't offer the mode gets none of it.
 * Undefined when nothing changes.
 */
export function persistentContext<T extends Message>(saved: T[], offered: boolean, head: Head = {}): (T | System)[] | undefined {
	if (!offered) return saved.some(message => marker(message)) ? withoutPersistent(saved) : undefined;
	if (!saved.some(message => marker(message)) && !head.instructions && !head.budget) return;
	// Turned on before the first prompt, the mode's marker is saved before the system message Pi records with that
	// prompt. Desk's requests fold the system messages to the front before this runs (Pi's restoreSystemMessages after
	// the context hook changes messages); Codex compaction, which reads the saved conversation, gets the same order.
	let messages = saved, markers = 0;
	while (messages[markers] && marker(messages[markers]!)) markers++;
	if (markers && messages[markers]?.role === "system") {
		let systems = markers;
		while (messages[systems]?.role === "system") systems++;
		messages = [...messages.slice(markers, systems), ...messages.slice(0, markers), ...messages.slice(systems)];
	}
	const out: (T | System)[] = [];
	let budget: Budget | undefined, last: number | undefined, reminded: number | undefined;
	const call = () => {
		const at = last;
		last = undefined;
		if (!budget || at === undefined) return;
		// Codex reminds at most once a second (CurrentTimeReminderConfig reminder_interval_seconds).
		if (Math.floor(at / 1000) !== reminded) {
			reminded = Math.floor(at / 1000);
			out.push(system(`<current_time_reminder>It is ${utc(at)}.</current_time_reminder>`, at));
		}
		if (budget.refresh && at - budget.start >= budget.refresh * 1000) {
			budget = { ...budget, start: at };
			out.push(system(`<developer_instructions>${budget.template.replace("{{ deadline }}", utc(at + budget.seconds * 1000))} This replaces the previous task deadline.</developer_instructions>`, at));
		}
	};
	let start = 0;
	while (messages[start]?.role === "system") start++;
	if (messages[start]?.role === "compactionSummary" || (messages[start] && Object.hasOwn(messages[start]!, CHECKPOINT))) start++;
	const opening = () => {
		const at = messages[start - 1]?.timestamp ?? 0;
		if (head.instructions) out.push(system(head.instructions, at));
		if (head.budget) { out.push(system(head.budget.text, at)); budget = head.budget; }
	};
	messages.forEach((message, index) => {
		if (index === start) opening();
		const mark = marker(message);
		if (mark) {
			const before = messages[index - 1], prompt = index > start && out.at(-1) === before
				&& (before!.role === "user" || (before!.role === "custom" && !marker(before!))) && !Object.hasOwn(before!, CHECKPOINT);
			const sent: System[] = [];
			if (mark.instructions) sent.push(system(mark.instructions, message.timestamp ?? 0));
			if (mark.budget) { sent.push(system(mark.budget.text, mark.budget.start)); budget = mark.budget; reminded = undefined; }
			if (mark.cleared) { sent.push(system(BUDGET_CLEARED, message.timestamp ?? 0)); budget = undefined; }
			out.splice(prompt ? out.length - 1 : out.length, 0, ...sent);
			return;
		}
		if (message.role === "assistant") call();
		out.push(message);
		// Model calls follow the user's messages, tool results and notices, not the prompt or a compaction summary.
		if (["user", "toolResult", "custom", "bashExecution"].includes(message.role) && !Object.hasOwn(message, CHECKPOINT)
			&& typeof message.timestamp === "number") last = message.timestamp;
	});
	if (messages.length <= start) opening();
	call();
	return out;
}

/**
 * The /persistent command, the hidden messages a turn in the mode records, and the context hook that sends them and the
 * time; it turns persistent-tools.ts's tools on and off with the mode. changed() is called when the mode or its
 * availability changes.
 */
export default function persistentMode(pi: ExtensionAPI, changed: (ctx: ExtensionContext) => void): { active: () => boolean } {
	let on = false, offered: Texts | undefined;
	const branchOf = (ctx: ExtensionContext) => ctx.sessionManager.getBranch() as Entry[];
	const refresh = (ctx: ExtensionContext) => {
		on = persistentOn(branchOf(ctx));
		offered = persistentTexts(ctx.model);
		const tools = pi.getActiveTools(), want = on && !!offered;
		const next = want ? [...new Set([...tools, ...PERSISTENT_TOOLS])] : tools.filter(name => !PERSISTENT_TOOLS.includes(name));
		if (next.length !== tools.length) pi.setActiveTools(next);
		changed(ctx);
	};
	const settle = (ctx: ExtensionContext) => {
		ctx.ui.setStatus(UP_NEXT_STATUS, undefined);
		refresh(ctx);
	};

	pi.on("session_start", (_event, ctx) => settle(ctx));
	pi.on("session_tree", (_event, ctx) => settle(ctx));
	pi.on("model_select", (_event, ctx) => refresh(ctx));
	// The first request may have brought the catalog's texts.
	pi.on("agent_settled", (_event, ctx) => settle(ctx));
	pi.on("before_agent_start", (_event, ctx) => {
		if (!!persistentTexts(ctx.model) !== !!offered) refresh(ctx);
		const branch = branchOf(ctx), details: Marker = {};
		const running = runningBudget(branch);
		if (on && offered) {
			// The catalog changed the instructions since the mode turned on: Codex sends them again with a notice.
			const source = sourceOf(latest(branch, mark => mark.mode !== undefined)) ?? "";
			if (source !== offered.instructions) {
				Object.assign(details, { mode: true, source: offered.instructions,
					...(offered.instructions ? { instructions: modeMessage(source ? `${REPLACEMENT_NOTICE}\n\n${offered.instructions}` : offered.instructions) }
						: source ? { instructions: modeMessage(REMOVAL_NOTICE) } : {}) });
			}
			const plan = offered.budget;
			if (plan) {
				const start = Math.floor(Date.now() / 1000) * 1000;
				const deadline = plan.deadline_template.replace("{{ deadline }}", utc(start + plan.budget_seconds * 1000));
				details.budget = { text: `<developer_instructions>${plan.instructions}</developer_instructions>\n\n${deadline}`, start,
					seconds: plan.budget_seconds, template: plan.deadline_template, ...(plan.refresh_interval_seconds ? { refresh: plan.refresh_interval_seconds } : {}) };
			}
		}
		// A turn outside the mode, or on another model, ends the last turn's budget.
		if (!details.budget && running) details.cleared = true;
		if (!Object.keys(details).length) return;
		const content = [details.instructions, details.budget?.text, details.cleared ? BUDGET_CLEARED : undefined].filter(Boolean).join("\n\n");
		return { message: { customType: PERSISTENT_MESSAGE, content, display: false, details } };
	});
	// After every context handler, which would fold system messages into the prompt; the messages stay where they occur.
	pi.on("context_with_system", (event, ctx) => {
		const messages = persistentContext(event.messages as Message[], !!persistentTexts(ctx.model), persistentHead(branchOf(ctx)));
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
			// Codex sends no instructions when the catalog has none, and a removal notice only for instructions it sent.
			const sent = sourceOf(latest(branchOf(ctx), mark => mark.mode !== undefined));
			const instructions = next ? (texts.instructions ? modeMessage(texts.instructions) : undefined) : sent ? modeMessage(REMOVAL_NOTICE) : undefined;
			const details: Marker = { mode: next, ...(next ? { source: texts.instructions } : {}), ...(instructions ? { instructions } : {}) };
			pi.sendMessage({ customType: PERSISTENT_MESSAGE, content: instructions ?? `Persistent mode ${next ? "on" : "off"}.`, display: false, details });
			refresh(ctx);
			ctx.ui.notify(next ? "Persistent mode is on: GPT-6.3 Astra keeps working on each request for up to a day, checking and improving its work, and uses more of the plan's allowance."
				: "Persistent mode is off.", "info");
		},
	});

	return { active: () => on && !!offered };
}
