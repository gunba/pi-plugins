import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ServiceUsage } from "../../../pi-service-usage/index.ts";
import type { SearchCoverage, SearchHit, SearchQuery, SearchResponse } from "../shared/conversation-search.ts";
import { spread, type QueryScope, type SearchStore } from "./search-store.ts";

/**
 * A classifier (TypeSafe's Jev) reads what the search found and keeps the passages that help with what the agent wants
 * to find out. When few do, a small model reads the best of them and writes further searches, whose results the
 * classifier reads too. After "Retrieve, Expand, Decide" (arXiv 2612.51072).
 *
 * Tested on 2 January 2027 on 175 real searches, with the facts that each purpose needs listed by Claude Opus 5.6: the
 * search's own order returned 45% of them in 8.3 passages, this 73% in 7.2. Reading 50 matches instead of 100 cost 5
 * points, leaving out the purpose 4; the second search added 3. GPT-6.3 Astra, judging 60 of them, agreed.
 */
const RANKING = {
	/** Matches the classifier reads, and how many at a time. */
	read: 100, together: 50,
	/** A passage is returned when it is this likely to help; the best few always are. */
	keep: 0.3, least: 3,
	/** With fewer matches than this more likely to help than not, there is a second search. */
	few: 10,
	/** What the small model reads, of which so many characters each; what the classifier sees beside its results; and how many of those it reads. */
	shown: 8, excerpt: 600, evidence: 6, more: 40,
	/** After this long without the classifier, the results are in the search's own order; the second search has to fit in it too. */
	deadline: 8_000,
} as const;
const CLASSIFIER = { provider: "typesafe", id: "jev-latest" };
/** Providers whose cheapest chat model writes the further searches, the first that is signed in. */
const WRITERS = ["anthropic", "openai-codex"];
/** One not signed in is looked for again after this long. */
const RETRY = 60_000;

const time = (at: number) => new Date(at).toISOString().slice(0, 16).replace("T", " ");
const wanted = (request: SearchQuery) => request.purpose ? `${request.purpose}. Search words: ${request.query}` : request.query;
const shown = (hit: SearchHit) => ({ conversation: hit.conversation, speaker: hit.tool ? `${hit.role} (${hit.tool})` : hit.role, ...(hit.at ? { time: time(hit.at) } : {}), text: hit.text });

/** What the classifier is asked: what is looked for, and one yes-or-no question for each passage. */
function judgement(request: SearchQuery, hits: readonly SearchHit[], evidence: readonly SearchHit[]) {
	return {
		state: { "looking for": wanted(request), ...(evidence.length ? { "evidence found so far": evidence.map(shown) } : {}),
			passages: Object.fromEntries(hits.map((hit, index) => [`p${index}`, shown(hit)])) },
		questions: Object.fromEntries(hits.map((_hit, index) => [`p${index}`, { type: "bool" as const,
			instructions: `Does passage p${index}, by its own text, supply a fact needed for what is looked for: part of the answer, or a fact that links to the evidence found so far?`,
			criteria: { true: "It states such a fact", false: "It does not; sharing words or the topic is not enough" } }])),
	};
}
const followUp = (request: SearchQuery, hits: readonly SearchHit[]) => `An agent searched its user's past conversations.
${request.purpose ? `Purpose: ${request.purpose}\n` : ""}Search words: ${request.query}
Time of the search: ${time(Date.now())}

The best passages so far:

${hits.map((hit, index) => `[${index + 1}] ${hit.conversation}, ${hit.role}${hit.at ? `, ${time(hit.at)}` : ""}:\n${hit.text.slice(0, RANKING.excerpt)}`).join("\n\n")}

Write up to three further searches for what the purpose needs and these passages don't state yet. Use names, identifiers, paths and wording from the passages that would lead to it, not the same words again. Each is 2 to 10 words, as they'd stand in the text that is looked for. If the passages already hold everything, give none.

Answer with {"searches": ["..."]}`;

/** The ranking, with the models this computer is signed in to. */
export class SearchRanking {
	private readonly agentDir: string;
	private loaded?: { models: Promise<{ runtime: ModelRuntime; usage: ServiceUsage }>; at: number };
	constructor(agentDir: string) { this.agentDir = agentDir; }

	/** Loaded at the first search, and again when the classifier wasn't signed in. */
	private models() {
		this.loaded ??= { at: Date.now(), models: (async () => {
			const [{ ModelRuntime }, { ServiceUsage }, { trackServiceModels }] = await Promise.all([import("@earendil-works/pi-coding-agent"),
				import("../../../pi-service-usage/index.ts"), import("../../../pi-service-usage/models.ts")]);
			const runtime = await ModelRuntime.create({ authPath: join(this.agentDir, "auth.json"), modelsPath: join(this.agentDir, "models.json") }), usage = new ServiceUsage(this.agentDir);
			trackServiceModels(runtime, usage, warning => console.error(warning));
			return { runtime, usage };
		})() };
		return this.loaded.models;
	}

	/**
	 * The response with the passages that help, best first; undefined when the search found nothing or no classifier is
	 * signed in. Throws when the classifier fails or is late. A second search that fails leaves the first's results.
	 */
	async search(store: SearchStore, request: SearchQuery, scope: QueryScope, coverage: SearchCoverage, embed: (questions: string[]) => Promise<Float32Array[]>): Promise<SearchResponse | undefined> {
		if (this.loaded && Date.now() - this.loaded.at > RETRY && !await this.classifier()) this.loaded = undefined;
		const classifier = await this.classifier();
		if (!classifier) return undefined;
		const signal = AbortSignal.timeout(RANKING.deadline);
		const vectors = await embed([request.query, ...(request.purpose ? [wanted(request)] : [])]);
		const first = take(store.found([{ query: request.query, vectors }], request.filters, scope), RANKING.read);
		if (!first.length) return undefined;
		const judge = async (hits: readonly SearchHit[], evidence: readonly SearchHit[] = []): Promise<Judged[]> => {
			const { runtime } = await this.models(), parts = Array.from({ length: Math.ceil(hits.length / RANKING.together) }, (_, part) => hits.slice(part * RANKING.together, (part + 1) * RANKING.together));
			return (await Promise.all(parts.map(async part => {
				const result = await runtime.classify(classifier, judgement(request, part, evidence), { signal });
				if (result.stopReason !== "stop") throw Error(result.errorMessage ?? "The classifier did not answer.");
				return part.map((hit, index) => { const answer = result.answers[`p${index}`]; return { hit, helps: answer?.type === "bool" ? answer.probability : 0 }; });
			}))).flat();
		};
		const byHelp = (judged: Judged[]) => judged.sort((a, b) => b.helps - a.helps);
		let ranked = byHelp(await judge(first)), read = first.length;
		if (ranked.filter(item => item.helps > 0.5).length < RANKING.few) try {
			const searches = await this.further(request, ranked.slice(0, RANKING.shown).map(item => item.hit), signal), had = new Set(first.map(hit => hit.reference));
			const meanings = searches.length ? await embed(searches) : [];
			const more = take(fresh(store.found(searches.map((query, index) => ({ query, vectors: meanings[index] ? [meanings[index]] : [] })), request.filters, scope), had), RANKING.more);
			if (more.length) { ranked = byHelp([...ranked, ...await judge(more, ranked.slice(0, RANKING.evidence).filter(item => item.helps >= 0.2).map(item => item.hit))]); read += more.length; }
		} catch (error) { console.error("A second conversation search failed:", error instanceof Error ? error.message : error); }
		const helpful = ranked.filter((item, index) => index < RANKING.least || item.helps > RANKING.keep).map(item => item.hit);
		return { ...store.respond(request, spread(helpful, request.limit, !!request.filters.session), coverage, vectors.length ? "hybrid" : "keyword"), judged: read };
	}
	private async classifier() {
		const { runtime } = await this.models();
		return (await runtime.getAvailableOfType("classifier")).find(model => model.provider === CLASSIFIER.provider && model.id === CLASSIFIER.id);
	}
	/** Up to three searches for what the passages don't state; none when there is no model to write them. */
	private async further(request: SearchQuery, hits: readonly SearchHit[], signal: AbortSignal): Promise<string[]> {
		const { runtime, usage } = await this.models(); let model: Model<any> | undefined;
		for (const provider of WRITERS) if (model = [...await runtime.getAvailableOfType("chat", provider)]
			.sort((a, b) => a.cost.output - b.cost.output || b.id.localeCompare(a.id, "en", { numeric: true }))[0]) break;
		if (!model) return [];
		const result = await runtime.completeSimple(model, { systemPrompt: "You help an agent search its user's past conversations. You answer with JSON only.",
			messages: [{ role: "user", timestamp: Date.now(), content: followUp(request, hits) }] }, { signal, maxTokens: 400 });
		try { usage.record({ service: model.provider, operation: "further searches", cost: result.usage.cost.total, estimated: true }); } catch { /* The search matters more than its cost. */ }
		if (result.stopReason === "error" || result.stopReason === "aborted") throw Error(result.errorMessage ?? "The model wrote nothing.");
		const text = result.content.flatMap(block => block.type === "text" ? [block.text] : []).join(""), { searches } = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { searches?: unknown };
		return Array.isArray(searches) ? searches.filter((search): search is string => typeof search === "string" && !!search.trim()).map(search => search.replace(/\s+/g, " ").trim().slice(0, 200)).slice(0, 3) : [];
	}
}
interface Judged { hit: SearchHit; helps: number }
function take<T>(items: Iterable<T>, count: number): T[] {
	const taken: T[] = [];
	for (const item of items) { taken.push(item); if (taken.length >= count) break; }
	return taken;
}
function* fresh(hits: Iterable<SearchHit>, had: ReadonlySet<string>): Generator<SearchHit> {
	for (const hit of hits) if (!had.has(hit.reference)) yield hit;
}
