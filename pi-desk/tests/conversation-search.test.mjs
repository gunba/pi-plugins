import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SearchStore } from "../src/host/search-store.ts";
import { SearchScanner } from "../src/host/search-scanner.ts";
import { SEARCH_EMBEDDING_DIMENSIONS } from "../src/host/search-embedder.ts";
import { ConversationSearch } from "../src/host/conversation-search.ts";
import { SEARCH_SERVER, searchPassage, searchSource } from "../src/shared/conversation-search.ts";

const hash = text => createHash("sha256").update(text).digest("hex");

test("existing indexed forks follow the last branch, including its opening title, without rescanning the file", async () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-search-existing-")), index = join(directory, "index.sqlite");
	const file = join(directory, "chat.jsonl");
	const message = (id, parentId, role, content) => ({ type: "message", id, parentId, message: { role, content } });
	writeFileSync(file, [
		{ type: "session", version: 3, id: "chat", cwd: directory },
		message("old", null, "user", "discardedopening"),
		message("a", "old", "assistant", "discardedanswer"),
		message("new", null, "user", "retainedopening"),
		message("b", "new", "assistant", "retainedanswer"),
	].map(row => JSON.stringify(row) + "\n").join(""));
	let store = new SearchStore(index);
	const scanner = new SearchScanner(store, { roots: [directory], secondaryRoot: join(directory, "children"), files: [], exclude: [] }, () => {});
	try {
		await scanner.scan();
		await scanner.close();
		store.close();
		// The previous release kept the whole tree searchable and used the first message in the file as its title.
		const db = new DatabaseSync(index);
		db.exec("DROP TABLE IF EXISTS off_branch; DROP TABLE IF EXISTS branch_heads; DELETE FROM metadata WHERE key='branches'; UPDATE sources SET title='discardedopening'");
		db.close();
		store = new SearchStore(index);
		const scope = { local: true };
		const { hits } = store.search({ action: "search", query: "discardedopening discardedanswer retainedanswer",
			filters: { include_tools: true }, limit: 5, max_chars: 5000 }, scope, store.coverage(scope, "disabled"));
		assert.deepEqual(hits.map(hit => [hit.entry, hit.conversation]), [["b", "retainedopening"]]);
	} finally { await scanner.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("rewinding hides the abandoned branch locally and on the search host, even before the next message", async () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-search-rewind-")), file = join(directory, "chat.jsonl");
	const line = (id, parentId, role, content) => JSON.stringify({ type: "message", id, parentId, message: { role, content } }) + "\n";
	const history = JSON.stringify({ type: "session", version: 3, id: "chat", cwd: directory }) + "\n"
		+ line("start", null, "user", "commonroot") + line("keep", "start", "assistant", "keptanswer")
		+ JSON.stringify({ type: "custom", id: "mark", parentId: "keep" }) + "\n"
		+ line("discard", "mark", "user", "abandonedquestion") + line("tool", "discard", "toolResult", "abandonedtool")
		+ line("answer", "tool", "assistant", "abandonedanswer");
	writeFileSync(file, history);
	const local = new SearchStore(join(directory, "local.sqlite")), host = new SearchStore(join(directory, "host.sqlite"));
	const scanner = new SearchScanner(local, { roots: [directory], secondaryRoot: join(directory, "children"), files: [], exclude: [] }, () => {});
	const sync = () => {
		const source = searchSource(local.localSources()[0]);
		host.inventory("workspace", "pc", local.epoch, "scan", [source.id], 1);
		const after = host.offer("workspace", "pc", source);
		if (after < source.cursor) host.import("workspace", "pc", source, after, local.export(source.id, source.generation, after, source.cursor, 256, 512_000));
	};
	const vector = new Float32Array(SEARCH_EMBEDDING_DIMENSIONS); vector[0] = 1;
	const checks = [local, host].map(store => {
		const scope = store === host ? { remote: "workspace", local: false } : { local: true };
		const find = (query, embedding) => store.search({ action: "search", query, filters: { include_tools: true }, limit: 20, max_chars: 5000 },
			scope, store.coverage(scope, "ready"), embedding).hits;
		const read = reference => store.read({ action: "read", reference, before: 4, after: 4, max_chars: 5000 }, scope, store.coverage(scope, "ready")).hits;
		return { store, scope, find, read };
	});
	try {
		await scanner.scan(); sync();
		// An earlier installation can still have an identical copy when this one rewinds.
		const [old] = local.localSources();
		host.inventory("workspace", "old", "prior", "scan", [old.id], 1);
		const copy = { ...old, updated: old.updated - 1 };
		host.offer("workspace", "old", copy);
		host.import("workspace", "old", copy, 0, local.export(old.id, old.generation, 0, old.cursor, 256, 512_000));
		const reference = checks[0].find("abandonedanswer")[0].reference.slice(0, 16);
		const kept = checks[0].find("keptanswer")[0].reference;
		for (const { store, scope, read } of checks) {
			assert.equal(read(reference)[0].text, "abandonedanswer");
			const old = store.pending(scope).find(row => row.text === "abandonedanswer");
			store.putVectors([{ ...old, vector }]);
		}
		scanner.select(file, "mark"); sync();
		for (const { find, read } of checks) {
			assert.deepEqual(find("abandonedanswer abandonedquestion abandonedtool", vector), []);
			assert.throws(() => read(reference), /no longer retained/);
			assert.deepEqual(read(kept).map(hit => hit.entry), ["keep", "start"]);
		}
		appendFileSync(file, line("replacement", "mark", "user", "newquestion"));
		scanner.select(file, "replacement");
		await scanner.scan(); sync();
		for (const { find, read } of checks) {
			assert.deepEqual(find("abandonedanswer abandonedquestion abandonedtool", vector), []);
			assert.deepEqual(read(kept).map(hit => hit.entry), ["keep", "start", "replacement"]);
		}
		scanner.select(file, "answer"); sync();
		for (const { find, read } of checks) {
			assert.equal(read(reference)[0].text, "abandonedanswer");
			assert.deepEqual(find("newquestion"), []);
		}
		scanner.select(file, null); sync();
		for (const { find, read } of checks) {
			assert.throws(() => read(kept), /no longer retained/);
			assert.deepEqual(find("commonroot newquestion abandonedquestion"), []);
		}
		assert.equal(readFileSync(file, "utf8"), history + line("replacement", "mark", "user", "newquestion"));
	} finally { await scanner.close(); local.close(); host.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("recovery copies cannot become retention authorities under a broad custom session root", async () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-search-recovery-")), copies = join(directory, "desk", "teleport", "copies");
	mkdirSync(copies, { recursive: true });
	const cachedFile = join(copies, "cached.jsonl"), nativeFile = join(directory, "native.jsonl");
	const history = id => [
		{ type: "session", version: 3, id, cwd: directory },
		{ type: "message", id: "entry", message: { role: "user", content: `History from ${id}.` } },
	].map(row => JSON.stringify(row) + "\n").join("");
	writeFileSync(cachedFile, history("cached-copy")); writeFileSync(nativeFile, history("original"));
	const store = new SearchStore(join(directory, "index.sqlite"));
	const options = { roots: [directory], secondaryRoot: join(directory, "children"), files: [cachedFile], exclude: [] };
	const scanner = new SearchScanner(store, options, () => {});
	try {
		await scanner.scan();
		assert.deepEqual(store.localSources().map(source => source.session).sort(), ["cached-copy", "original"]);
		scanner.configure({ ...options, ignoreRoots: [copies] });
		await scanner.scan();
		assert.deepEqual(store.localSources().map(source => source.session), ["original"]);
		assert.deepEqual(store.pending({ local: true }).map(row => row.text), ["History from original."]);
		assert.equal(readFileSync(cachedFile, "utf8"), history("cached-copy"));
		await scanner.scan();
		assert.deepEqual(store.localSources().map(source => source.session), ["original"]);
	} finally { await scanner.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("history is captured on after its volume gets another device number, but kept when the volume is not mounted", async () => {
	// From 7 December, when CachyOS restarted, its Btrfs volume had device number 62 instead of 61, and nothing written
	// there since was searchable.
	const directory = mkdtempSync(join(tmpdir(), "desk-search-device-")), sessions = join(directory, "sessions"), index = join(directory, "index.sqlite");
	const line = (id, text) => JSON.stringify({ type: "message", id, message: { role: "user", content: text } }) + "\n";
	const history = (id, text) => JSON.stringify({ type: "session", version: 3, id, cwd: directory }) + "\n" + line("first", text);
	const older = join(sessions, "older.jsonl"), newer = join(sessions, "newer.jsonl");
	mkdirSync(sessions); writeFileSync(older, history("older", "Before the restart."));
	const scan = async () => {
		const store = new SearchStore(index), scanner = new SearchScanner(store, { roots: [sessions], secondaryRoot: join(directory, "children"), files: [], exclude: [] }, () => {});
		try { await scanner.scan(); return { texts: store.pending({ local: true }).map(row => row.text).sort(), warnings: scanner.status.warnings }; }
		finally { await scanner.close(); store.close(); }
	};
	/** As after a restart: what the index knows was on a device with another number. */
	const restart = () => {
		const db = new DatabaseSync(index);
		db.exec("UPDATE metadata SET value=CAST(value AS INTEGER)+1 WHERE key LIKE 'root:%'; UPDATE files SET stamp=json_set(stamp,'$.dev',json_extract(stamp,'$.dev')+1)");
		db.close();
	};
	try {
		assert.deepEqual(await scan(), { texts: ["Before the restart."], warnings: [] });
		restart(); appendFileSync(older, line("second", "After the restart.")); writeFileSync(newer, history("newer", "A new conversation."));
		assert.deepEqual(await scan(), { texts: ["A new conversation.", "After the restart.", "Before the restart."], warnings: [] });
		restart(); rmSync(older); rmSync(newer);
		const unmounted = await scan();
		assert.equal(unmounted.texts.length, 3);
		assert.match(unmounted.warnings.join(), /none of its indexed files are on it/);
	} finally { rmSync(directory, { recursive: true, force: true }); }
});

test("reading on from a passage of a long message gives the rest of it in order, then the messages after it", () => {
	// Qoria Calcs, 1 December: reading on from the third finding of a 21,562-character report skipped findings 4 to 12,
	// and gave the report's passages out of order: at most 8 of a message were read, nearest the requested one first.
	const directory = mkdtempSync(join(tmpdir(), "desk-search-read-")), store = new SearchStore(join(directory, "index.sqlite")), scope = { local: true };
	const file = { file: join(directory, "audit.jsonl"), id: "audit", stamp: "fixture", offset: 0, ordinal: 0, anchor: "", seen: "scan" };
	// A long message's passages hold 500 to 1,000 characters each (searchPieces).
	const findings = Array.from({ length: 14 }, (_, n) => `Finding ${n + 1}.`.padEnd(900, " Detail."));
	try {
		const source = store.registerFile(file, { id: "audit", session: "audit", title: "Audit", project: directory, kind: "primary", updated: 1 }, false);
		store.append({ ...file, offset: 100, ordinal: 4 }, source.generation, [
			{ id: "question", ordinal: 1, passages: [{ start: 0, role: "user", text: "Audit the workbook." }] },
			{ id: "report", parent: "question", ordinal: 2, passages: findings.map((text, n) => ({ start: n * 1000, role: "assistant", text })) },
			{ id: "thanks", parent: "report", ordinal: 3, passages: [{ start: 0, role: "user", text: "Thanks." }] },
		], { complete: true });
		const reference = store.db.prepare("SELECT ref FROM passages WHERE entry='report' AND start=3000").get().ref;
		const read = (before, max_chars = 100_000) => store.read({ action: "read", reference, before, after: 1, max_chars }, scope, store.coverage(scope, "ready")).hits.map(hit => hit.text);
		const following = [...findings.slice(4), "Thanks."];
		assert.deepEqual(read(0), [findings[3], ...following]);
		assert.deepEqual(read(1), [findings[3], "Audit the workbook.", ...findings.slice(0, 3), ...following]);
		assert.deepEqual(read(1, [findings[3], ...following].join("").length), [findings[3], ...following], "what came before is left out first");
	} finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("late embeddings cannot attach to replacement text or resurrect a deleted source", () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-search-vector-")), store = new SearchStore(join(directory, "index.sqlite"));
	const scope = { local: true }, vector = new Float32Array(SEARCH_EMBEDDING_DIMENSIONS); vector[0] = 1;
	const add = (id, text) => {
		const file = { file: join(directory, `${id}.jsonl`), id, stamp: "fixture", offset: 0, ordinal: 0, anchor: "", seen: "scan" };
		const source = store.registerFile(file, { id, session: id, title: id, project: directory, kind: "primary", updated: 1 }, false);
		store.append({ ...file, offset: 100, ordinal: 2 }, source.generation,
			[{ id: "entry", ordinal: 1, passages: [{ start: 0, role: "assistant", text }] }], { complete: true });
	};
	try {
		add("old", "The old source text.");
		const old = store.pending(scope)[0];
		store.removeFiles(["old"]);
		add("replacement", "Different replacement text.");
		const replacement = store.pending(scope)[0];

		store.putVectors([{ id: old.id, hash: hash(old.text), vector }]);
		assert.equal(store.coverage(scope, "indexing").embedded_passages, 0);
		assert.deepEqual(store.pending(scope).map(item => item.text), ["Different replacement text."]);

		store.putVectors([{ id: replacement.id, hash: hash(replacement.text), vector }]);
		assert.equal(store.coverage(scope, "ready").embedded_passages, 1);
		assert.deepEqual(store.pending(scope), []);

		store.removeFiles(["replacement"]);
		store.putVectors([{ id: replacement.id, hash: hash(replacement.text), vector }]);
		assert.equal(store.coverage(scope, "ready").passages, 0);
		assert.equal(store.coverage(scope, "ready").embedded_passages, 0);
	} finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a blank passage is never offered for embedding, so it cannot stall the passages after it", () => {
	// On the search server, one blank passage among the newest 16 failed every batch: nothing newer was embedded.
	const directory = mkdtempSync(join(tmpdir(), "desk-search-blank-")), store = new SearchStore(join(directory, "index.sqlite"));
	try {
		const file = { file: join(directory, "a.jsonl"), id: "a", stamp: "fixture", offset: 0, ordinal: 0, anchor: "", seen: "scan" };
		const source = store.registerFile(file, { id: "a", session: "a", title: "a", project: directory, kind: "primary", updated: 1 }, false);
		store.append({ ...file, offset: 100, ordinal: 3 }, source.generation, [
			{ id: "one", ordinal: 1, passages: [{ start: 0, role: "assistant", text: "Searchable text." }] },
			{ id: "two", ordinal: 2, passages: [{ start: 0, role: "assistant", text: "   " }] },
		], { complete: true });
		assert.deepEqual(store.pending({ local: true }).map(item => item.text), ["Searchable text."]);
		assert.equal(store.coverage({ local: true }, "indexing").semantic_passages, 1);
	} finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("tool output with NUL characters exports passages another computer accepts", async () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-search-nul-")), file = join(directory, "native.jsonl");
	// UTF-16 text read as bytes, and binary output that starts with NUL: SQLite text reads back only up to the first NUL.
	writeFileSync(file, [
		{ type: "session", version: 3, id: "binary", cwd: directory },
		{ type: "message", id: "utf16", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "c\0o\0m\0p\0a\0n\0y\0" }] } },
		{ type: "message", id: "binary", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "\0\0\0/Game/Data" }] } },
		{ type: "message", id: "padding", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "\0\0\0\0" }] } },
	].map(row => JSON.stringify(row) + "\n").join(""));
	const store = new SearchStore(join(directory, "index.sqlite"));
	const scanner = new SearchScanner(store, { roots: [directory], secondaryRoot: join(directory, "children"), files: [file], exclude: [] }, () => {});
	try {
		await scanner.scan();
		const [source] = store.localSources();
		const passages = store.export(source.id, source.generation, 0, source.cursor, 256, 512 * 1024);
		assert.deepEqual(passages.map(passage => [passage.entry, passage.text]), [["utf16", "c o m p a n y "], ["binary", "   /Game/Data"]]);
		for (const passage of passages) assert.deepEqual(searchPassage(passage), passage);
	} finally { await scanner.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("passages left blank by older indexes are accepted", () => {
	const passage = { sequence: 1, entry: "entry", ordinal: 0, start: 0, role: "tool", tool: "read", text: "" };
	assert.deepEqual(searchPassage(passage), passage);
});

test("another computer's answer to a read of more than 26,000 characters arrives", async () => {
	// Qoria Calcs, 1 December: reads through the computer that keeps the copies, with max_chars of 20,000 or more, got no
	// answer within 30 seconds, as answers over 26,000 characters of JSON were refused on arrival.
	const directory = mkdtempSync(join(tmpdir(), "desk-search-remote-")), store = new SearchStore(join(directory, "index.sqlite")), scope = { local: true };
	const file = { file: join(directory, "audit.jsonl"), id: "audit", stamp: "fixture", offset: 0, ordinal: 0, anchor: "", seen: "scan" };
	const search = new ConversationSearch({ directory: join(directory, "client"), scanner: () => ({ roots: [], secondaryRoot: join(directory, "children"), files: [], exclude: [] }),
		settings: () => ({ hold: false, send: false }), self: () => "self" });
	const sent = [];
	search.bind({ scope: "scope", computers: () => [{ id: "server", online: true, operations: [SEARCH_SERVER] }], send: async (_id, packet) => { sent.push(packet); }, flush: () => {} });
	try {
		const source = store.registerFile(file, { id: "audit", session: "audit", title: "Audit", project: directory, kind: "primary", updated: 1 }, false);
		store.append({ ...file, offset: 100, ordinal: 2 }, source.generation, [{ id: "report", ordinal: 1,
			passages: Array.from({ length: 40 }, (_, n) => ({ start: n * 1000, role: "assistant", text: `Finding ${n + 1}.`.padEnd(900, " Detail.") })) }], { complete: true });
		const reference = store.db.prepare("SELECT ref FROM passages WHERE start=0").get().ref;
		const request = { action: "read", reference, before: 0, after: 0, max_chars: 40_000 };
		const answer = store.read(request, scope, store.coverage(scope, "ready"));
		assert.ok(JSON.stringify(answer).length > 26_000);
		const asked = search.request(request, "server");
		await search.receive("server", { type: "search-result", id: sent[0].id, result: answer }, async () => {});
		assert.equal((await asked).hits.length, 40);
	} finally { await search.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a search packet that fails validation does not close the connection to its computer", async () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-search-packet-"));
	const search = new ConversationSearch({ directory, scanner: () => ({ roots: [], secondaryRoot: join(directory, "children"), files: [], exclude: [] }),
		settings: () => ({ hold: true, send: false }), self: () => "self" });
	search.bind({ scope: "scope", computers: () => [], send: async () => {}, flush: () => {} });
	try {
		// Rejecting closes the connection, and agent messages, settings and copies with it.
		assert.equal(await search.receive("peer", { type: "search-data", id: "fetch", source: "source", generation: "generation", after: 0, cursor: 1,
			passages: [{ sequence: 1, entry: "entry", ordinal: 0, start: 0, role: "narrator", text: "text" }] }, async () => {}), undefined);
	} finally { await search.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a computer's burst of search offers after its inventory does not close the connection", async () => {
	// 2783 conversations arrive as 87 offers in under a second; past 64 queued packets the server rejected them.
	const directory = mkdtempSync(join(tmpdir(), "desk-search-offers-"));
	const search = new ConversationSearch({ directory, scanner: () => ({ roots: [], secondaryRoot: join(directory, "children"), files: [], exclude: [] }),
		settings: () => ({ hold: true, send: false }), self: () => "self" });
	search.bind({ scope: "scope", computers: () => [], send: async () => {}, flush: () => {} });
	try {
		const offers = Array.from({ length: 100 }, (_, batch) => search.receive("peer", { type: "search-offer", epoch: "epoch",
			sources: Array.from({ length: 32 }, (_, index) => ({ id: `source-${batch}-${index}`, version: 1, generation: "generation", cursor: 1,
				complete: true, session: "session", file: "file", title: "", project: "", kind: "primary", updated: 1 })) }, async () => {}));
		const settled = await Promise.allSettled(offers);
		assert.deepEqual(settled.filter(result => result.status === "rejected").map(result => String(result.reason)), []);
	} finally { await search.close(); rmSync(directory, { recursive: true, force: true }); }
});
