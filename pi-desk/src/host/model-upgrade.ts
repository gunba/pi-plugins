import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { configuredReserve, configuredWindow, modelCapacity, readWindowFiles, writeWindowPreset } from "../../../pi-context-window/config.ts";
import { atomicJson } from "../../manage/store.ts";
import { modelFamily, newestFirst } from "../shared/model-families.ts";

type ChatModel = Model<Api>;
export const modelRef = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

/** The prices a request of `tokens` input tokens pays, in one order for every model. */
function prices({ cost }: ChatModel, tokens: number): number[] {
	const tier = (cost.tiers ?? []).filter(item => tokens > item.inputTokensAbove).sort((a, b) => b.inputTokensAbove - a.inputTokensAbove)[0] ?? cost;
	return [tier.input, tier.output, tier.cacheRead, tier.cacheWrite];
}

/**
 * The model that replaces `model` with nothing lost: the latest version of its family from the same provider that costs
 * no more at any size of request, answers as long, and takes as much context, the same kinds of input and the
 * reasoning level in use. A context budget the user saved for `model` counts for a newer one without its own
 * (carryBudget); where the newer one has its own, the conversation's `tokens` must fit in it. A preview is no upgrade:
 * it can be withdrawn.
 */
export function directUpgrade(model: ChatModel, models: readonly ChatModel[], use: { level?: string; tokens?: number } = {}): ChatModel | undefined {
	const { family, version } = modelFamily(model);
	if (!version.length) return;
	const candidates = models.filter(other => other.api === model.api && modelFamily(other).family === family && modelFamily(other).version.length
		&& newestFirst(other, model) < 0 && modelFamily(other).version.join() !== version.join() && !/preview|beta/i.test(`${other.id} ${other.name}`));
	if (!candidates.length) return;
	const saved = readWindowFiles().models, budget = configuredWindow(saved, model.provider, model.id);
	return candidates.filter(other => {
		const own = configuredWindow(saved, other.provider, other.id);
		const room = own !== undefined ? own >= (use.tokens ?? 0)
			: budget !== undefined && modelCapacity(other) >= budget || other.contextWindow >= model.contextWindow;
		const sizes = [0, ...[model, other].flatMap(item => (item.cost.tiers ?? []).map(tier => tier.inputTokensAbove + 1))];
		return room && other.maxTokens >= model.maxTokens && model.input.every(kind => other.input.includes(kind))
			&& (!use.level || (getSupportedThinkingLevels(other) as string[]).includes(use.level))
			&& sizes.every(size => { const now = prices(model, size); return prices(other, size).every((price, index) => price <= now[index]!); });
	}).sort(newestFirst)[0];
}

/** Gives `to` the context budget and checkpoint saved for `from`, unless it has a budget of its own. True when that changed it. */
export async function carryBudget(from: ChatModel, to: ChatModel): Promise<boolean> {
	const files = readWindowFiles(), window = configuredWindow(files.models, from.provider, from.id);
	if (window === undefined || configuredWindow(files.models, to.provider, to.id) !== undefined || modelCapacity(to) < window) return false;
	return writeWindowPreset({ provider: to.provider, modelId: to.id, window,
		reserve: configuredReserve(files.settings, from.provider, from.id) ?? configuredReserve(files.settings, to.provider, to.id) });
}

/**
 * The model this computer's user made the default although its direct upgrade was there: they prefer it, so Desk moves no
 * conversation here off it.
 */
export function readPreferredModel(directory: string): string | undefined {
	try {
		const { model } = JSON.parse(readFileSync(join(directory, "preferred-model.json"), "utf8"));
		return typeof model === "string" ? model : undefined;
	} catch { return undefined; }
}
export function writePreferredModel(directory: string, model: string | undefined): void {
	mkdirSync(directory, { recursive: true });
	atomicJson(join(directory, "preferred-model.json"), { model: model ?? null });
}
