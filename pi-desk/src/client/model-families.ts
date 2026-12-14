import type { SessionSnapshot } from "../shared/protocol.ts";

type Model = Pick<SessionSnapshot["models"][number], "provider" | "id" | "name">;
const modelKey = (model: Model) => `${model.provider}:${model.id}`;
/** A parenthesised note that only dates a model or names its alias: "(latest)", "(Apr-21-2026)", "(2024-11-20)". */
const NOTE = /\((?:latest|[a-z]{3}-\d{1,2}-\d{4}|\d{2,4}(?:[-/.]\d{1,4}){1,2}|\d{4,8})\)/gi;
/** A date stamp in a model ID, such as -20251001, -2024-08-06 or -1017: a snapshot, not the model's alias. */
const DATED = /(?:^|[-_.])(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{4})(?:$|[-_.])/;

/**
 * Models that a newer model of the same family from the same provider replaces, by key: Claude Opus 5 beside Opus 5.5,
 * or GPT-6.2 Astra beside 6.3 Astra, while GPT-6.1 Terra stays because no later Terra exists.
 *
 * A model's family is its name, lower-cased and split on spaces and hyphens, without its version (its first number,
 * which may start with "v"), four-digit date stamps such as "1017", the words "preview" and "latest", and parenthesised
 * notes that only date it. Other notes, such as "(Fast)", "(free)" or "(US)", and sizes such as "31B" stay part of it.
 * A version X.Y is compared as a decimal, as model names use it (Grok 4.20 comes before Grok 4.7). Within a family the
 * newest version stays; a numbered model beats an unversioned alias such as "Gemini Flash Latest"; among equal
 * versions an undated ID beats a dated snapshot, then the shorter ID wins.
 */
export function supersededModels(models: readonly Model[]): Set<string> {
	type Entry = { model: Model; version: number[]; dated: boolean };
	const best = new Map<string, Entry>();
	const newer = (a: Entry, b: Entry) => {
		if (!a.version.length !== !b.version.length) return a.version.length > 0;
		for (let index = 0; index < Math.max(a.version.length, b.version.length); index++) {
			const difference = (a.version[index] ?? 0) - (b.version[index] ?? 0);
			if (difference) return difference > 0;
		}
		if (a.dated !== b.dated) return !a.dated;
		return a.model.id.length !== b.model.id.length ? a.model.id.length < b.model.id.length : a.model.id < b.model.id;
	};
	for (const model of models) {
		const words = model.name.replace(NOTE, " ").toLowerCase().split(/[\s-]+/).filter(Boolean)
			.filter(word => !/^\d{4}$/.test(word) && word !== "preview" && word !== "latest");
		const at = words.findIndex(word => /^v?\d+(\.\d+)*$/.test(word));
		const parts = at < 0 ? [] : words[at]!.replace(/^v/, "").split(".");
		const version = parts.length === 2 ? [Number(parts[0]), Number(`0.${parts[1]}`)] : parts.map(Number);
		const family = `${model.provider}/${words.filter((_word, index) => index !== at).join(" ")}`;
		const entry = { model, version, dated: DATED.test(model.id) }, current = best.get(family);
		if (!current || newer(entry, current)) best.set(family, entry);
	}
	const kept = new Set([...best.values()].map(entry => modelKey(entry.model)));
	return new Set(models.map(modelKey).filter(key => !kept.has(key)));
}
