import type { UiConversation, UiDetails, UiInteraction } from "../../../pi-ui/index.ts";
import type { InteractionSnapshot, SessionView, ViewSnapshot } from "./protocol.ts";

/** A question asked without waiting (ask_user wait: false): the agent works on, so it doesn't hold the conversation. */
export const asksInBackground = (form: UiInteraction | undefined) => form?.kind === "question" && form.background === true;

/**
 * A question Desk can keep while the conversation has no process: one the conversation's own agent asked without
 * waiting, under a key its owner asks it again with when the conversation restarts (UiQuestion.key). The others end
 * with the process.
 */
export const deskKeeps = (item: Pick<InteractionSnapshot, "form" | "settings" | "scope">): boolean =>
	item.form.kind === "question" && item.form.background === true && !!item.form.key && !item.settings && !item.scope;

/** What a form asks, in a line: its title, and the questions in it when it asks several. */
export const questionText = (form: UiInteraction): string =>
	form.kind === "question" && form.parts ? `${form.title}: ${form.parts.map(part => part.title).join(" · ")}` : form.title;

/** What names a question across its conversation's restarts: its key where it has one, otherwise its id. */
export const questionKey = (item: Pick<InteractionSnapshot, "id" | "form">): string =>
	item.form.kind === "question" && item.form.key ? `key:${item.form.key}` : item.id;

/**
 * The questions waiting for the user's answer: those the conversation's process asks, or, while it has none, those Desk
 * keeps for it (SessionView.questions) that are not answered yet.
 */
export function openQuestions(view: Pick<SessionView, "ui" | "questions">): InteractionSnapshot[] {
	return view.ui ? (view.ui.interactions ?? []).filter(item => !item.settings) : (view.questions ?? []).filter(item => item.answer === undefined);
}

/** Workers pinned to older releases publish only the fields displayed on the plan card. */
export function planStatus(view: ViewSnapshot) {
	if (view.plan) return view.plan;
	if (view.kind !== "details" || !(view.id === "plan" || view.id.endsWith("/plan"))) return;
	const fields = (view.data as UiDetails | null)?.fields;
	return { phase: fields?.find(item => item.label === "State")?.value,
		armed: /\barmed\b/.test(fields?.find(item => item.label === "Continuation")?.value ?? "") };
}

/**
 * Agents a conversation started that are working or wait for a free slot; it wakes when they report. One that was stopped
 * keeps its queue, but starts on it only once it is sent another message, so it isn't among them.
 */
export function workingAgents(views: readonly ViewSnapshot[]): ViewSnapshot[] {
	return views.filter(view => view.kind === "conversation" && !!(view.data as UiConversation).active);
}

/** Work that would be interrupted by either automatic sleep or an update restart. */
export function workBlockers(queue: NonNullable<SessionView["snapshot"]>["queue"] | undefined, views: readonly ViewSnapshot[], pendingInputs = false): string[] {
	const reasons: string[] = [];
	if (pendingInputs || queue?.steering.count || queue?.followUp.count) reasons.push("has messages waiting");
	if (workingAgents(views).length) reasons.push("has helpers working");
	if (views.some(view => planStatus(view)?.armed)) reasons.push("has an automatic plan running");
	return reasons;
}

/**
 * Its turn has ended and nothing will wake it again: no question waits, no watch or scheduled wake is set and no agent
 * it started is working. Only the user can move it on. Conversations an agent started report to that agent instead.
 */
export function waitsForUser(view: SessionView): boolean {
	const activity = view.snapshot?.activity;
	return view.state === "ready" && !view.createdBy && (activity === "idle" || activity === "error")
		&& !view.ui?.interactions.some(item => !item.settings) && !view.watching && !view.wakes && !workBlockers(view.snapshot!.queue, view.ui?.views ?? []).length;
}

/**
 * Marks when a conversation that has worked comes to wait for the user, and clears the mark when it works again. The
 * mark outlasts closing, so a conversation put to sleep still shows it finished. `settling` says a turn ran since it was
 * last marked (the host also sets it when a turn ends), so a conversation merely resumed or reconnected is not marked.
 */
export function settle(managed: { view: SessionView; settling?: boolean }, now = Date.now()): void {
	const { view } = managed;
	// Home's mark is its newest reply (host/home.ts markNews).
	if (view.state !== "ready" || view.home) return;
	if (view.snapshot?.activity === "running" || view.snapshot?.activity === "waiting") {
		managed.settling = true;
		if (view.finished) managed.view = { ...view, finished: undefined };
	} else if (managed.settling && waitsForUser(view)) {
		managed.settling = false;
		managed.view = { ...view, finished: now };
	} else if (managed.settling && view.finished) {
		// A turn too quick for a running snapshot ended waiting on a watch, a wake or an agent: it is not finished.
		managed.view = { ...view, finished: undefined };
	}
}

/** It finished after anyone last looked at it or ticked it off, on any device. */
export const unseen = (view: Pick<SessionView, "finished" | "seen" | "done">): boolean => !!view.finished && Math.max(view.seen ?? 0, view.done ?? 0) < view.finished;
