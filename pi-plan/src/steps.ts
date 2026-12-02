export const STEP_STATUSES = ["pending", "in_progress", "completed"] as const;
export type StepStatus = typeof STEP_STATUSES[number];
/** detail: the agent's notes for the step (how to do it, files, findings), shown to it again while the step is current. */
export interface PlanStep { content: string; status: StepStatus; detail?: string }

/** Stored text stays exact; only new input is normalized. Parallel work is allowed. */
export function planSteps(value: unknown, normalize = false): PlanStep[] {
	if (!Array.isArray(value)) throw new Error("steps must be an array of step texts or {content, status} objects");
	const contents = new Set<string>();
	return value.map(candidate => {
		const keys = candidate && typeof candidate === "object" && !Array.isArray(candidate) ? Object.keys(candidate).sort().join(",") : "";
		if (keys !== "content,status" && keys !== "content,detail,status") throw new Error("each step needs content and status, and may have detail");
		if (typeof candidate.content !== "string" || !candidate.content.trim()
			|| (!normalize && candidate.content !== candidate.content.trim())) throw new Error("step content must be a non-empty, normalized string");
		if (!STEP_STATUSES.includes(candidate.status)) throw new Error("step status must be pending, in_progress, or completed");
		if (candidate.detail !== undefined && (typeof candidate.detail !== "string"
			|| (!normalize && (!candidate.detail.trim() || candidate.detail !== candidate.detail.trim())))) throw new Error("step detail must be text");
		const content = normalize ? candidate.content.trim() : candidate.content;
		if (contents.has(content)) throw new Error(`duplicate step: ${JSON.stringify(content)}`);
		contents.add(content);
		// Empty detail, as new input, removes the step's detail.
		const detail = normalize ? candidate.detail?.trim() : candidate.detail;
		return { content, status: candidate.status, ...(detail ? { detail } : {}) };
	});
}

/**
 * How alike a new text must be to an old one, by likeness, to count as the old one reworded rather than replaced.
 * Agents reword steps as they go; 166 of 822 warnings about removed steps from 6 Nov to 2 Dec 2026 named only steps
 * whose new wording was in the same update.
 */
export const REWORDED = 0.5;

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The share of two texts' words they have in common, from 0 to 1 (Dice's coefficient over words, with repeats). */
export function likeness(a: string, b: string): number {
	const left = words(a), right = words(b);
	if (!left.length || !right.length) return 0;
	const counts = new Map<string, number>();
	for (const word of left) counts.set(word, (counts.get(word) ?? 0) + 1);
	let shared = 0;
	for (const word of right) { const count = counts.get(word); if (count) { shared++; counts.set(word, count - 1); } }
	return 2 * shared / (left.length + right.length);
}

/**
 * The old steps a new list rewords: each old step whose text is not in the new list, paired with the new step (also
 * not in the old list) most like it, if alike enough. Each new step stands for at most one old step.
 */
export function rewordings(previous: readonly PlanStep[], next: readonly PlanStep[]): Map<PlanStep, PlanStep> {
	const before = new Set(previous.map(step => step.content.trim())), after = new Set(next.map(step => step.content.trim()));
	const gone = previous.filter(step => !after.has(step.content.trim())), added = next.filter(step => !before.has(step.content.trim()));
	const pairs = gone.flatMap(old => added.map(step => ({ old, step, alike: likeness(old.content, step.content) })))
		.filter(pair => pair.alike >= REWORDED).sort((a, b) => b.alike - a.alike);
	const matched = new Map<PlanStep, PlanStep>(), taken = new Set<PlanStep>();
	for (const pair of pairs) if (!matched.has(pair.old) && !taken.has(pair.step)) { matched.set(pair.old, pair.step); taken.add(pair.step); }
	return matched;
}

/** The steps being worked on: those in progress, or else the next pending one. */
export function currentSteps(steps: readonly PlanStep[]): PlanStep[] {
	const active = steps.filter(step => step.status === "in_progress");
	return active.length ? active : steps.filter(step => step.status === "pending").slice(0, 1);
}

export function stepSummary(steps: readonly PlanStep[]) {
	const active = steps.filter(step => step.status === "in_progress");
	return {
		total: steps.length,
		completed: steps.filter(step => step.status === "completed").length,
		active: active.length,
		current: active[0]?.content ?? steps.find(step => step.status === "pending")?.content,
	};
}
