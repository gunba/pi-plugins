import { join } from "node:path";
import { SEARCH_ORIGIN, type SearchCoverage, type SearchPassage, type SearchRequest, type SearchResponse, type SearchSource } from "../shared/conversation-search.ts";
import { SearchEmbedder } from "./search-embedder.ts";
import { SearchRanking } from "./search-rank.ts";
import { SearchScanner, type SearchScannerOptions } from "./search-scanner.ts";
import { SearchStore, type QueryScope } from "./search-store.ts";

export interface SearchWorkerOptions { directory: string; /** Pi's agent folder, whose sign-ins the ranking uses. */ agentDir?: string; modelDirectory?: string; proxy?: string; scanner: SearchScannerOptions }
export interface SearchWorkerConfig { computer?: string; scope?: string; capture: boolean; semantic: boolean; ranking: boolean; share: boolean; scanner: SearchScannerOptions }
export type SearchWorkerCommand =
	| { action: "configure"; config: SearchWorkerConfig }
	| { action: "state" }
	| { action: "scan" }
	| { action: "select"; branches: [string, string | null][] }
	| { action: "inventory"; scope: string; computer: string; epoch: string; snapshot: string; sources: string[]; scanned: number }
	| { action: "offer"; scope: string; computer: string; source: SearchSource }
	| { action: "import"; scope: string; computer: string; source: SearchSource; after: number; passages: SearchPassage[] }
	| { action: "export"; source: string; generation: string; after: number; through: number; maximum: number; bytes: number }
	| { action: "query"; request: SearchRequest; remote: boolean }
	| { action: "close" };
export interface SearchWorkerState {
	epoch: string;
	sources: SearchSource[];
	scanner: SearchScanner["status"];
	/** When the computers in scope last finished a scan. Full coverage counts every passage, too slow to send on every change. */
	lastScan?: number;
}

// A child process of the host, so that native inference cannot take the host down and runs at the lowest priority.
const send = process.send?.bind(process);
if (!send) throw Error("Conversation search must run in its dedicated worker.");
const port = { postMessage: (message: unknown) => { if (process.connected) send(message); } };
// The host sends the options first; commands that arrive before setup finishes wait their turn.
const early: unknown[] = [];
let receive = (message: unknown) => { early.push(message); };
process.on("message", message => receive(message));
const options = await new Promise<SearchWorkerOptions>(resolve => { receive = message => { receive = later => { early.push(later); }; resolve(message as SearchWorkerOptions); }; });
const store = new SearchStore(join(options.directory, "index.sqlite"));
const ranking = options.agentDir ? new SearchRanking(options.agentDir) : undefined;
let config: SearchWorkerConfig = { capture: false, semantic: false, ranking: false, share: true, scanner: options.scanner };
let revision = 0, closing = false, embedding = false, backgroundError: string | undefined;
/** Nothing in scope waits for an embedding. Messages out of scope can, so an empty queue wouldn't tell. */
let embedded = false;
let notification: ReturnType<typeof setTimeout> | undefined, maintenance: ReturnType<typeof setInterval>;
let localChanged = false;
const changed = (local = false) => {
	localChanged ||= local;
	if (notification || closing) return;
	notification = setTimeout(() => { notification = undefined; port.postMessage({ type: "changed", local: localChanged }); localChanged = false; kick(); }, 250); notification.unref();
};
let scanner = new SearchScanner(store, options.scanner, () => changed(true));
const createEmbedder = () => new SearchEmbedder(options.modelDirectory ?? join(options.directory, "models"), { proxy: options.proxy, changed: () => changed() });
let embedder = createEmbedder();
const scope = (remote = false): QueryScope => ({ ...(config.scope ? { remote: config.scope } : {}), local: !remote || config.share, localComputer: config.computer });
function coverage(remote = false): SearchCoverage {
	const value = store.coverage(scope(remote), config.semantic ? embedder.error ? "error" : !embedder.ready ? "preparing" : "indexing" : "disabled", embedder.error ?? backgroundError);
	if (value.semantic === "indexing" && embedded) { value.semantic = "ready"; value.semantic_passages = value.embedded_passages; }
	value.scanning = config.capture && (!scanner.status.ready || scanner.status.scanning);
	value.warnings += scanner.status.warnings.length;
	return value;
}
function kick(): void {
	if (closing || embedding || backgroundError || !config.semantic) return;
	// A complete persisted index still needs the model to embed queries after a restart.
	if (!embedder.ready) { if (store.hasSemanticText(scope())) embedder.prepare(); return; }
	// One at a time: a question waits for the message being embedded, and on a processor 16 together took half as long again.
	const [next] = store.pending(scope(), 1);
	embedded = !next;
	if (!next) return;
	embedding = true;
	void embedder.embed([next.text]).then(([vector]) => {
		if (!closing) { store.putVectors([{ id: next.id, hash: next.hash, vector: vector! }]); backgroundError = undefined; changed(); }
	}).catch(error => { backgroundError = error instanceof Error ? error.message : String(error); changed(); })
		.finally(() => { embedding = false; if (!closing && !backgroundError) setImmediate(kick); });
}
async function query(request: SearchRequest, remote: boolean): Promise<SearchResponse> {
	const before = revision; let error: string | undefined;
	const unchanged = () => { if (closing || revision !== before) throw Error("The search workspace changed while the request was running."); };
	const embed = async (questions: string[]) => {
		if (!config.semantic || !embedder.ready) return [];
		try { return await embedder.embed(questions, true); } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); return []; }
		finally { unchanged(); }
	};
	const counted = () => { const value = coverage(remote); if (error) value.semantic_error = error.slice(0, 300); return value; };
	if (request.action === "search") {
		// Without a classifier, or when it fails or is late, the results are in the search's own order.
		if (ranking && config.ranking) try { const ranked = await ranking.search(store, request, scope(remote), coverage(remote), embed); if (ranked) { unchanged(); return ranked; } }
		catch (cause) { unchanged(); console.error("Conversation search results are not ranked:", cause instanceof Error ? cause.message : cause); }
		const [vector] = await embed([request.query]);
		return store.search(request, scope(remote), counted(), vector);
	}
	const current = counted();
	if (request.action === "read") return store.read(request, scope(remote), current);
	return { origin: SEARCH_ORIGIN, mode: "status", coverage: current, hits: [], truncated: false, issues: [...scanner.status.warnings, ...store.issues(scope(remote))].slice(0, 10),
		warning: "Coverage includes only retained, synchronized, non-excluded history. Offline computers may have newer changes that have not arrived." };
}
async function handle(command: SearchWorkerCommand): Promise<unknown> {
	if (closing && command.action !== "close") throw Error("Conversation search is closing.");
	switch (command.action) {
		case "configure": {
			const previous = config; config = command.config; revision++;
			if (previous.scope !== config.scope || !config.semantic) store.dropVectorCache();
			if (previous.semantic && !config.semantic) { await embedder.close(); embedder = createEmbedder(); backgroundError = undefined; }
			if (!config.capture && previous.capture) { await scanner.close(); scanner = new SearchScanner(store, config.scanner, () => changed(true)); }
			scanner.configure(config.scanner, config.capture);
			if (config.capture) scanner.start();
			if (config.semantic) setImmediate(() => { if (!closing) try { store.vectorIndex(); } catch (error) { backgroundError = error instanceof Error ? error.message : String(error); changed(); } });
			changed(true); kick(); return;
		}
		case "scan": await scanner.scan(); return;
		case "select": return { epoch: store.epoch, sources: command.branches.flatMap(([file, leaf]) => scanner.select(file, leaf) ?? []) };
		case "state": { const lastScan = store.lastScan(scope()); return { epoch: store.epoch, sources: store.localSources(), scanner: scanner.status, ...(lastScan !== undefined ? { lastScan } : {}) } satisfies SearchWorkerState; }
		case "inventory": store.inventory(command.scope, command.computer, command.epoch, command.snapshot, command.sources, command.scanned); changed(); return;
		case "offer": { const result = store.offer(command.scope, command.computer, command.source); changed(); return result; }
		case "import": { const result = store.import(command.scope, command.computer, command.source, command.after, command.passages); changed(); kick(); return result; }
		case "export": return store.export(command.source, command.generation, command.after, command.through, command.maximum, command.bytes);
		case "query": return query(command.request, command.remote);
		case "close":
			if (closing) return;
			closing = true; clearInterval(maintenance); if (notification) clearTimeout(notification);
			await scanner.close(); await embedder.close(); store.close(); return;
	}
}
maintenance = setInterval(() => {
	try { store.maintenance(); backgroundError = undefined; kick(); changed(true); }
	catch (error) { backgroundError = error instanceof Error ? error.message : String(error); changed(); }
}, 60_000); maintenance.unref();
receive = raw => {
	const message = raw as { id: number; command: SearchWorkerCommand };
	void handle(message.command).then(result => {
		port.postMessage({ id: message.id, result }); if (message.command.action === "close") process.disconnect();
	}, error => { port.postMessage({ id: message.id, error: error instanceof Error ? error.message : String(error) }); });
};
for (const message of early.splice(0)) receive(message);
// Without the host there is nobody to answer; leave rather than keep indexing.
process.once("disconnect", () => { void handle({ action: "close" }).catch(() => {}).finally(() => process.exit(0)); });
port.postMessage({ type: "ready" });
