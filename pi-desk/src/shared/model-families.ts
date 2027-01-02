import type { SessionSnapshot } from "./protocol.ts";

type Model = Pick<SessionSnapshot["models"][number], "provider" | "id" | "name">;
const modelKey = (model: Model) => `${model.provider}:${model.id}`;
/** A parenthesised note that only dates a model or names its alias: "(latest)", "(Apr-21-2026)", "(2024-11-20)". */
const NOTE = /\((?:latest|[a-z]{3}-\d{1,2}-\d{4}|\d{2,4}(?:[-/.]\d{1,4}){1,2}|\d{4,8})\)/gi;
/** A date stamp in a model ID, such as -20251001, -2024-08-06 or -1017: a snapshot, not the model's alias. */
const DATED = /(?:^|[-_.])(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{4})(?:$|[-_.])/;

/**
 * A model's family, with its provider, and its version within it; no version parts when its name has none.
 *
 * The family is its name, lower-cased and split on spaces and hyphens, without its version (its first number, which may
 * start with "v"), four-digit date stamps such as "1017", the words "preview" and "latest", and parenthesised notes that
 * only date it. Other notes, such as "(Fast)", "(free)" or "(US)", and sizes such as "31B" stay part of it. A version
 * X.Y is a decimal, as model names use it (Grok 4.20 comes before Grok 4.7).
 */
export function modelFamily(model: Model): { family: string; version: number[] } {
	const words = model.name.replace(NOTE, " ").toLowerCase().split(/[\s-]+/).filter(Boolean)
		.filter(word => !/^\d{4}$/.test(word) && word !== "preview" && word !== "latest");
	const at = words.findIndex(word => /^v?\d+(\.\d+)*$/.test(word));
	const parts = at < 0 ? [] : words[at]!.replace(/^v/, "").split(".");
	return { family: `${model.provider}/${words.filter((_word, index) => index !== at).join(" ")}`,
		version: parts.length === 2 ? [Number(parts[0]), Number(`0.${parts[1]}`)] : parts.map(Number) };
}

/**
 * Orders models of one family, the one to offer first: the later version, a numbered model before an unversioned alias
 * such as "Gemini Flash Latest", and among equal versions an undated ID before a dated snapshot, then the shorter ID.
 */
export function newestFirst(a: Model, b: Model): number {
	const [one, other] = [modelFamily(a).version, modelFamily(b).version];
	if (!one.length !== !other.length) return other.length - one.length;
	for (let index = 0; index < Math.max(one.length, other.length); index++) {
		const difference = (other[index] ?? 0) - (one[index] ?? 0);
		if (difference) return difference;
	}
	return Number(DATED.test(a.id)) - Number(DATED.test(b.id)) || a.id.length - b.id.length || (a.id < b.id ? -1 : 1);
}

/**
 * Models that a newer model of the same family from the same provider replaces, by key: Claude Opus 5 beside Opus 5.5,
 * or GPT-6.2 Astra beside 6.3 Astra, while GPT-6.1 Terra stays because no later Terra exists.
 */
export function supersededModels(models: readonly Model[]): Set<string> {
	const best = new Map<string, Model>();
	for (const model of models) {
		const { family } = modelFamily(model), current = best.get(family);
		if (!current || newestFirst(model, current) < 0) best.set(family, model);
	}
	const kept = new Set([...best.values()].map(modelKey));
	return new Set(models.map(modelKey).filter(key => !kept.has(key)));
}
