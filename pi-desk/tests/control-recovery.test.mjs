import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import test from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { DeskHost } from "../src/host/server.ts";
import { SessionCatalog } from "../src/host/session-files.ts";
import { ReceiptConflict, StaleGeneration, WorkerConnectionError } from "../src/host/worker-errors.ts";
import { API_HEADER, API_VERSION } from "../src/shared/release.ts";

test("a background catalog failure keeps the host alive and explicit durability barriers fail", async t => {
	const root = mkdtempSync(join(tmpdir(), "desk-catalog-lock-"));
	const host = new DeskHost({ cwd: root, agentDir: root, dataDir: root, port: 0 });
	try {
		const { origin } = await host.start();
		const lock = Object.assign(new Error("fixture catalog publication is locked"), { code: "EPERM" });
		const writer = t.mock.method(host.catalog, "write", () => { throw lock; });
		let scheduled;
		const timer = t.mock.method(globalThis, "setTimeout", callback => { scheduled = callback; return 1; });
		t.mock.method(console, "error", () => {});
		host.persist();
		assert.doesNotThrow(() => scheduled());
		assert.match(host.state().storageError, /references.*not.*saved/i);
		assert.throws(() => host.persist(true), error => error === lock);
		const fork = t.mock.method(childProcess, "fork", () => { throw Error("An unsaved reference must not launch a worker"); });
		syncBuiltinESMExports();
		assert.throws(() => host.createSession(root), error => error === lock);
		assert.equal(fork.mock.callCount(), 0);
		assert.equal(host.sessions.size, 0, "a rejected initial save cannot strand a starting session");
		const key = randomUUID();
		host.sessions.set(key, { view: { key, state: "ready", cwd: root, created: 1 } });
		assert.doesNotThrow(() => host.workerEvent(key, { type: "control", control: { id: "done", kind: "compact", state: "completed" } }));
		host.sessions.clear();
		writer.mock.restore(); timer.mock.restore();
		const token = JSON.parse(readFileSync(join(root, "access.json"), "utf8")).operator;
		const response = await fetch(`${origin}/api/storage/retry`, { method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", [API_HEADER]: String(API_VERSION) }, body: "{}" });
		assert.equal(response.status, 200); assert.deepEqual(await response.json(), { saved: true });
		assert.equal(host.state().storageError, undefined);
	} finally { t.mock.restoreAll(); syncBuiltinESMExports(); await host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("worker loss and stale generations are not reported as definitive command rejection", async () => {
	const root = mkdtempSync(join(tmpdir(), "desk-control-"));
	const host = new DeskHost({ cwd: root, agentDir: root, dataDir: root, port: 0 });
	try {
		const { origin } = await host.start();
		const token = JSON.parse(readFileSync(join(root, "access.json"))).operator;
		const key = randomUUID();
		let failure = new WorkerConnectionError("Worker stopped before the outcome was confirmed.");
		host.sessions.set(key, { view: { key, state: "ready", cwd: root, created: Date.now() },
			worker: { command: async () => { throw failure; }, close: async () => {} } });
		const send = () => fetch(`${origin}/api/sessions/${key}/command`, {
			method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", [API_HEADER]: String(API_VERSION) },
			body: JSON.stringify({ id: randomUUID(), generation: "sample", command: { kind: "name", name: "Sample" } }),
		});
		let response = await send();
		assert.equal(response.status, 503); await response.text();
		failure = new StaleGeneration();
		response = await send();
		assert.equal(response.status, 409); await response.text();
		failure = new ReceiptConflict("Receipt expired");
		response = await send();
		assert.equal(response.status, 409); await response.text();
		const managed = host.sessions.get(key);
		managed.view.ui = { generation: "old", interactions: [{ id: "unanswerable", form: { kind: "confirm", title: "Continue?", message: "Sample" } }] };
		managed.view.snapshot = { activity: "waiting" };
		host.workerEvent(key, { type: "fatal", error: "Worker stopped" });
		assert.equal(managed.view.ui, undefined, "a stopped worker cannot leave a live question");
		assert.equal(managed.view.snapshot, undefined);
	} finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a conversation whose process leaves a read unanswered shows its saved messages and says so until it answers", async t => {
	const root = mkdtempSync(join(tmpdir(), "desk-unanswered-"));
	const host = new DeskHost({ cwd: root, agentDir: root, dataDir: root, port: 0 });
	try {
		const { origin } = await host.start();
		const token = JSON.parse(readFileSync(join(root, "access.json"))).operator;
		const key = randomUUID(), file = join(root, "saved.jsonl"), stamp = new Date().toISOString();
		writeFileSync(file, [{ type: "session", version: 3, id: randomUUID(), timestamp: stamp, cwd: root },
			{ type: "message", id: "a1b2c3d4", parentId: null, timestamp: stamp, message: { role: "user", content: "The saved question", timestamp: Date.now() } }]
			.map(entry => JSON.stringify(entry)).join("\n") + "\n");
		let answer;
		const worker = { command: () => new Promise(resolve => { answer = resolve; }), close: async () => {} };
		host.sessions.set(key, { view: { key, state: "ready", cwd: root, created: Date.now(), file, ui: { generation: "live", interactions: [], views: [] } }, worker });
		const view = () => host.sessions.get(key).view;
		// The five seconds a process is given to answer pass at once here.
		const timeout = globalThis.setTimeout;
		t.mock.method(globalThis, "setTimeout", (callback, ms, ...rest) => timeout(callback, ms === 5000 ? 20 : ms, ...rest));
		t.mock.method(console, "error", () => {});
		const read = async () => (await fetch(`${origin}/api/sessions/${key}/history`,
			{ headers: { Authorization: `Bearer ${token}`, [API_HEADER]: String(API_VERSION) } })).json();
		const asked = Date.now(), page = await read();
		assert.equal(page.messages.length, 1);
		assert.match(JSON.stringify(page.messages[0]), /The saved question/);
		assert.equal(page.generation, "live", "the app accepts a page only with the generation of the process it shows");
		assert.ok(view().unanswered >= asked && view().unanswered <= Date.now(), "the conversation says since when");
		answer({ messages: [], revision: 7, generation: "live" });
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(view().unanswered, undefined, "an answer, however late, takes it back");
		worker.command = async () => ({ messages: [], revision: 8, generation: "live" });
		assert.deepEqual(await read(), { messages: [], revision: 8, generation: "live" });
		assert.equal(view().unanswered, undefined);
		// Nothing saved yet, as before a new conversation's first reply: no messages, not an error.
		worker.command = () => new Promise(() => {});
		rmSync(file);
		assert.deepEqual(await read(), { messages: [], revision: 0, generation: "live" });
		assert.equal(typeof view().unanswered, "number");
		// Stopping it at the user's request: the process is let go before it is stopped, then the conversation opens again.
		const managed = host.sessions.get(key);
		let detached = false;
		worker.detach = async () => { detached = true; };
		mkdirSync(join(root, "workers", key), { recursive: true }); // Where a real process keeps its record; this one has none.
		const reopened = t.mock.method(host, "createSession", () => key);
		const stop = await fetch(`${origin}/api/sessions/${key}/restart`, { method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", [API_HEADER]: String(API_VERSION) },
			body: JSON.stringify({ takeover: true, stop: true }) });
		assert.equal(stop.status, 202); assert.deepEqual(await stop.json(), { key });
		assert.equal(managed.worker, undefined);
		assert.equal(detached, true);
		assert.deepEqual(reopened.mock.calls.map(call => call.arguments.slice(0, 4)), [[root, file, managed, true]]);
	} finally { t.mock.restoreAll(); await host.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const [type, kind] of [["detached", "close"], ["fatal", "compact"]]) {
	test(`a worker lost during ${kind} interrupts the control without waiting for Resume`, async () => {
		const root = mkdtempSync(join(tmpdir(), "desk-control-loss-"));
		const host = new DeskHost({ cwd: root, agentDir: root, dataDir: root, port: 0 });
		try {
			await host.start();
			const key = randomUUID(), id = randomUUID();
			const worker = { instance: randomUUID(), close: async () => {} };
			const managed = { worker, initialized: true, view: { key, state: "ready", cwd: root, created: 1 } };
			host.sessions.set(key, managed);
			host.workerEvent(key, { type: "control", control: { id, kind, state: "running", generation: "", started: 1 } });
			let failure;
			if (kind === "close") void host.waitForControl(key, id).catch(error => { failure = error; });
			host.workerEvent(key, { type, error: "Worker stopped" });
			assert.equal(managed.view.state, "failed");
			const [control] = managed.view.controls;
			assert.equal(control.id, id);
			assert.equal(control.state, "interrupted");
			assert.match(control.error, /not replayed/);
			if (kind === "close") {
				await Promise.resolve();
				assert.equal(failure?.message, control.error);
			}
		} finally { await host.close(); rmSync(root, { recursive: true, force: true }); }
	});
}

test("host recovery preserves an unfinished control as uncertain without replaying it", () => {
	const root = mkdtempSync(join(tmpdir(), "desk-control-catalog-"));
	try {
		const catalog = new SessionCatalog(root);
		catalog.write([{ key: "sample", state: "ready", cwd: root, created: 1, controls: [{
			id: "control", kind: "compact", generation: "before", started: 1, state: "running",
		}] }]);
		const restored = catalog.read()[0];
		assert.equal(restored.state, "closed");
		assert.equal(restored.controls[0].state, "interrupted");
		assert.match(restored.controls[0].error, /not replayed/);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
