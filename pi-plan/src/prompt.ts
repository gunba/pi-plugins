import type { PlanSnapshot, PlanView } from "./domain.ts";
import { currentSteps, stepSummary } from "./steps.ts";

/**
 * The model's own tool calls an active plan may go without an update before it is reminded of the plan: about twice
 * the usual gap (a median of 13 calls), which more than doubles once a conversation's context passes 300k tokens.
 */
export const PLAN_CHECK_EVERY = 25;

/**
 * The model's own tool calls after a message from the user or another agent before the plan is checked against it,
 * unless the plan changes meanwhile. New work waited for the next check, up to PLAN_CHECK_EVERY calls: on 22 Nov 2026
 * one conversation took on two other agents' requests and worked on them for 20 calls with a plan that listed neither.
 */
export const REQUEST_CHECK_AFTER = 8;

/** The reminder after work has gone on past a new message while the plan stayed as it was. */
export function renderRequestCheck(plan: PlanSnapshot, calls: number, from: string): string {
	const short = (text: string) => JSON.stringify(text.length > 120 ? `${text.slice(0, 117)}…` : text);
	if (plan.phase === "complete")
		return `[Plan check] ${calls} tool calls since ${from} latest message, which came after the plan ${short(plan.objective)} was completed. If it asked for work with more than one step, create_plan for it now.`;
	return `[Plan check] ${calls} tool calls since ${from} latest message, and the plan ${short(plan.objective)} has not changed since it came. If it asked for work the plan does not list, add that work as steps now with update_plan${plan.phase === "active" ? "" : ' (action "edit")'}, or create_plan if it is separate work with more than one step.`;
}

/** The reminder added to a tool result: where the plan stands, so the model can bring it up to date. */
export function renderPlanCheck(plan: PlanSnapshot, calls: number): string {
	const summary = stepSummary(plan.steps), short = (text: string) => JSON.stringify(text.length > 120 ? `${text.slice(0, 117)}…` : text);
	// After 48 of 139 completed plans in two weeks, models went on for 25 or more calls with no plan, after 23 for over 100.
	if (plan.phase === "complete")
		return `[Plan check] ${calls} tool calls since the plan ${short(plan.objective)} was completed; the work since is in no plan. If it has more than one step, create_plan for it now.`;
	if (plan.phase === "paused" || plan.phase === "blocked") {
		const progress = summary.total ? ` ${summary.completed} of ${summary.total} steps are marked done${summary.current ? `; current: ${short(summary.current)}` : ""}.` : "";
		// Resuming an automatic plan sets it continuing by itself again, which whoever stopped it may not want.
		const how = plan.phase === "blocked" ? `If it is no longer blocked and you are working on it, resume it with update_plan (action "resume") and bring its steps up to date`
			: `It still takes edits: if you are working on it, update it now with update_plan (action "edit"), marking what is done and adding the work you are on${
				plan.autoContinue ? "; resume it only if the user wants it to carry on by itself again" : ', or resume it (action "resume")'}`;
		return `[Plan check] ${calls} tool calls while the plan ${short(plan.objective)} is ${plan.phase === "blocked" ? `blocked (${short(plan.blockedReason.message)})` : "paused"}.${progress} ${how}. If this is other work with more than one step, create_plan for it now.`;
	}
	// An instruction naming the cases, not a remark: asked whether the plan was "out of date" or "behind", models
	// answered about half the checks, and seldom when the user had since asked for something else.
	const where = !summary.total ? `Objective: ${short(plan.objective)}. If that is not what you are working on now, update the plan now with update_plan`
		: summary.completed === summary.total ? `All ${summary.total} steps are marked done. If the objective is met, complete the plan now with update_plan; if not, or you are working on something else, add that work as steps`
		: `${summary.completed} of ${summary.total} steps are marked done${summary.current ? `; current: ${short(summary.current)}` : ""}. If that is done, or you are working on something else (something the user asked for since, say), update the plan now with update_plan: mark what is done and add the work you are on`;
	const notes = renderStepNotes(plan);
	return `[Plan check] ${calls} tool calls since the plan was last updated. ${where}.${notes ? `\n${notes}` : ""}`;
}

/**
 * Told after a plan update that left out unfinished steps: steps replaces the whole list, and a model that sends only
 * its new steps loses the rest without noticing (the call's result goes to a program, which may not read it).
 */
export function renderDroppedSteps(steps: readonly string[]): string {
	const names = steps.map(step => JSON.stringify(step.length > 80 ? `${step.slice(0, 77)}…` : step)).join("; ");
	return `[Plan] Your last plan update removed ${steps.length === 1 ? "an unfinished step" : `${steps.length} unfinished steps`}: ${names}. `
		+ "steps replaces the whole list; if you meant to keep them, update the plan again with every step.";
}

/**
 * Told after an update whose list named only steps already in the plan and left out unfinished ones: all 8 such updates
 * recorded up to 2 Dec 2026 were a model sending just the steps it changed, and each put the rest back later.
 */
export function renderKeptSteps(steps: readonly string[]): string {
	return `[Plan] Your last plan update listed only steps already in the plan, so the ${steps.length === 1 ? "unfinished step it left out was" : `${steps.length} unfinished steps it left out were`} kept: ${quoted(steps)}. `
		+ `If you meant to remove ${steps.length === 1 ? "it" : "them"}, send the same update again.`;
}

const quoted = (steps: readonly string[]) => steps.map(step => JSON.stringify(step.length > 80 ? `${step.slice(0, 77)}…` : step)).join("; ");
const shortText = (text: string) => JSON.stringify(text.length > 120 ? `${text.slice(0, 117)}…` : text);
/** How a project folder holds its work, for an agent that may not have the global AGENTS.md that sets it out. */
const KEEPING = "its TASKS.md (one section per unfinished task: who, goal, state, files, checks), with what the work needs again kept in the project rather than in /tmp";

/**
 * Told when the task changes: a new plan, or a new objective, replaces one. An agent juggling several kinds of work
 * started 99 of 230 plans from 6 Nov to 2 Dec 2026 over one still open, and the 192 unfinished steps left behind went
 * unmentioned; Jordan had been asking agents to tidy their folders so they could pick work up again.
 */
export function renderTaskChange(previous: Pick<PlanSnapshot, "objective" | "steps" | "phase">): string {
	const open = previous.steps.filter(step => step.status !== "completed").map(step => step.content);
	const state = open.length ? `, with ${open.length === 1 ? "a step" : `${open.length} steps`} not done: ${quoted(open)}` : previous.phase === "complete" ? ", which is finished" : "";
	return `[Plan] The task changed. It was ${shortText(previous.objective)}${state}. Before going on, organise the folder of the project that work belongs to so it could be continued with no memory of this conversation: ${KEEPING}. If it is finished, remove its section and delete what it no longer needs.`;
}

/** Told when a plan is completed: its work may need recording, or clearing away. */
export function renderTaskDone(plan: Pick<PlanSnapshot, "objective" | "steps">): string {
	const open = plan.steps.filter(step => step.status !== "completed").map(step => step.content);
	return `[Plan] Completed ${shortText(plan.objective)}${open.length ? ` with ${open.length === 1 ? "a step" : `${open.length} steps`} not done: ${quoted(open)}` : ""}. `
		+ `If that work will go on, record what is left in its project's TASKS.md so it could be continued with no memory of this conversation; if it is finished, remove its section there and delete what it no longer needs.`;
}

/**
 * Told after plan calls a program made were refused: the program gets the refusal, and the model sees it only if the
 * program returns it, and then often cut short.
 */
export function renderRefusedCalls(calls: readonly { tool: string; reason: string }[]): string {
	return calls.map(call => `[Plan] Your ${call.tool} call changed nothing: ${call.reason.length > 3000 ? `${call.reason.slice(0, 2999)}…` : call.reason}`).join("\n");
}

/** The notes the model wrote for the steps it is on, which it is shown when it reaches them; empty when there are none. */
export function renderStepNotes(plan: Pick<PlanSnapshot, "steps" | "phase">): string {
	if (plan.phase === "complete") return "";
	return currentSteps(plan.steps).flatMap(step => step.detail
		? [`[Plan] Now on ${JSON.stringify(step.content.length > 120 ? `${step.content.slice(0, 117)}…` : step.content)}. Your notes for it:\n${step.detail}`] : []).join("\n");
}

/**
 * The message that starts an automatic round. Round admissions record it, and replay checks a recorded one against
 * this or the earlier format (renderPlanRoundPromptV1).
 */
export function renderPlanRoundPrompt(plan: PlanSnapshot, round: number): string {
	const current = currentSteps(plan.steps);
	// The objective and steps are JSON strings, so that line breaks in them cannot be taken for the message's own.
	return [
		`<plan_round>Round ${round} of ${plan.maxRounds}. Objective: ${JSON.stringify(plan.objective)}`,
		...(current.length ? [`Current: ${JSON.stringify(current.slice(0, 3).map(step => step.content.slice(0, 400)))}`] : []),
		...current.slice(0, 3).flatMap(step => step.detail ? [`Notes for ${JSON.stringify(step.content.slice(0, 400))}: ${JSON.stringify(step.detail)}`] : []),
		"Continue: make concrete, verified progress. The workspace and tool results are authoritative. Complete the plan only when its whole objective is met; otherwise leave it active.</plan_round>",
	].join("\n");
}

/** The round message before November 2026, still accepted in recorded admissions. */
export function renderPlanRoundPromptV1(plan: PlanSnapshot, round: number): string {
	const active = plan.steps.filter(step => step.status === "in_progress");
	const current = active.length ? active : plan.steps.filter(step => step.status === "pending").slice(0, 1);
	return [
		"<plan_round>",
		`Objective: ${JSON.stringify(plan.objective)}`,
		`Round: ${round}/${plan.maxRounds}`,
		`Plan: ${JSON.stringify(plan.id)} revision ${plan.revision}`,
		...(current.length ? [`Current steps: ${JSON.stringify(current.slice(0, 3).map(step => step.content.slice(0, 400)))}`] : []),
		"",
		"Continue the plan in this session. Treat workspace, tool results and durable session state as authoritative. Make concrete progress and verify it. Read the current plan before updating its objective or steps. Mark it complete only when its whole objective is achieved. If work remains, leave it active. Follow the plan-tool policy before reporting a blocker.",
		"</plan_round>",
	].join("\n");
}

export function renderPlanWrapup(plan: Pick<PlanView, "objective">, blockedReason?: string): string {
	return [
		blockedReason === undefined ? "<plan_complete>" : "<plan_blocked>",
		`Objective: ${JSON.stringify(plan.objective)}`,
		...(blockedReason === undefined ? [] : [`Blocked: ${JSON.stringify(blockedReason)}`]),
		"Automatic continuation has stopped. Write your final report: the result first, in terms of the objective; then any decision or action that is the user's; then what you didn't test or confirm, what you assumed, and what is unfinished or blocked; then where the work is. Leave out the steps you took.",
		blockedReason === undefined ? "</plan_complete>" : "</plan_blocked>",
	].join("\n");
}

export function renderPlanGuidance(blockedAfter: number): string {
	return `Finishing a plan's steps doesn't complete its objective. Report blocked only after the same condition persists for ${blockedAfter} rounds.`;
}
