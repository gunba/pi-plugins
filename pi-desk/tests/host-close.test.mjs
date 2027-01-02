import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DeskHost } from "../src/host/server.ts";
import { API_HEADER, API_VERSION } from "../src/shared/release.ts";

test("host shutdown rejects agent startup waits without leaving their timeout alive", async () => {
	const dir = mkdtempSync(join(tmpdir(), "desk-startup-close-"));
	const host = new DeskHost({ cwd: dir, agentDir: dir, port: 0 });
	try {
		await host.start();
		host.sessions.set("starting", { view: { key: "starting", cwd: dir, created: Date.now(), state: "starting" } });
		const rejected = assert.rejects(host.waitForSession("starting"), /Desk stopped during agent startup/);
		await host.close(); await rejected;
		assert.equal(host.startupWaits.size, 0);
	} finally { await host.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("SSE reconnects during worker shutdown cannot keep the host lease alive", async () => {
	const dir = mkdtempSync(join(tmpdir(), "desk-close-"));
	const host = new DeskHost({ cwd: dir, agentDir: dir, dataDir: join(dir, "desk"), port: 0 });
	let release;
	const stopped = new Promise(resolve => { release = resolve; });
	let closing;
	try {
		const { origin } = await host.start();
		const token = JSON.parse(readFileSync(join(dir, "desk", "access.json"))).operator;
		host.sessions.set("probe", { view: { key: "probe", state: "ready", cwd: dir, created: Date.now() },
			worker: { close: () => stopped } });
		closing = host.close();
		const response = await fetch(`${origin}/api/events`, { headers: { Authorization: `Bearer ${token}`, [API_HEADER]: String(API_VERSION) } });
		assert.equal(response.status, 503);
		await response.text();
	} finally {
		release();
		host.server.closeAllConnections();
		await closing;
		await host.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("waiting for a watch must not disarm automatic continuation or discard native input", async () => {
	const { atRest } = await import("../src/host/sleep.ts");
	const { restartBlockers } = await import("../src/host/automatic-updates.ts");
	const { planPresentation } = await import("../../pi-plan/src/presentation.ts");
	const plan = { objective: "finish", phase: "active", autoContinue: true, activation: "armed", steps: [], roundsStarted: 0, maxRounds: 5, revision: 1 };
	const view = { state: "ready", cwd: process.cwd(), wakes: Date.now() + 3_600_000,
		snapshot: { activity: "idle", queue: { steering: { count: 0 }, followUp: { count: 0 } } },
		ui: { interactions: [], views: [{ id: "plan", ...planPresentation(plan) }] } };
	assert.equal(atRest(view, 0), false);
	assert.deepEqual(restartBlockers(view, false), ["has an automatic plan running"]);
	const legacy = structuredClone(view);
	delete legacy.ui.views[0].plan;
	assert.equal(atRest(legacy, 0), false, "a worker from the previous release has only the plan fields");
	view.ui.views[0].data.fields = [];
	assert.equal(atRest(view, 0), false, "the labels are not the source of truth");
	view.ui.views = [{ id: "plan", ...planPresentation({ ...plan, activation: "disarmed" }) }];
	assert.equal(atRest(view, 0), true);
	for (const group of Object.values(view.snapshot.queue)) {
		group.count = 1;
		assert.equal(atRest(view, 0), false);
		group.count = 0;
	}
});

test("a conversation whose process refuses an update's restart doesn't hold up the others", async t => {
	const { HostUpdates } = await import("../src/host/host-updates.ts");
	const { NOT_IDLE } = await import("../src/shared/controls.ts");
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
	t.mock.method(console, "error", () => {});
	const directory = mkdtempSync(join(tmpdir(), "pi-desk-updates-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const conversation = key => [key, { worker: { pid: process.pid }, view: { key, state: "ready", cwd: directory, workerRuntime: { version: "0.0.1" },
		snapshot: { activity: "idle", queue: { steering: { count: 0 }, followUp: { count: 0 } } }, ui: { interactions: [], views: [] } } }];
	const asked = [], sessions = new Map([conversation("refuses"), conversation("idle")]);
	const core = { options: { agentDir: directory }, directory, sessions, inputs: { pending: () => [] }, emit() {}, async waitForSession() {},
		async replaceWorker({ view }) {
			asked.push(view.key);
			if (view.key === "refuses") throw new Error(NOT_IDLE);
			sessions.delete(view.key);
		} };
	const updates = new HostUpdates(core, { runtime: () => undefined, runtimeHome: () => undefined, signingIn: () => false, screenInUse: () => false });
	const quiet = 10 * 60_000;
	await updates.maintain();
	assert.deepEqual(asked, [], "nothing has been quiet for long enough");
	t.mock.timers.tick(quiet); await updates.maintain();
	assert.deepEqual(asked, ["refuses", "idle"]);
	await updates.maintain();
	t.mock.timers.tick(quiet - 1); await updates.maintain();
	assert.deepEqual(asked, ["refuses", "idle"], "one that refused is left alone for another quiet period");
	t.mock.timers.tick(1); await updates.maintain();
	assert.deepEqual(asked, ["refuses", "idle", "refuses"]);
});

test("a stopped helper with a message left in its queue doesn't hold its conversation", async () => {
	const { atRest } = await import("../src/host/sleep.ts");
	const { restartBlockers } = await import("../src/host/automatic-updates.ts");
	const { waitsForUser } = await import("../src/shared/attention.ts");
	const conversation = helper => ({ state: "ready", cwd: process.cwd(),
		snapshot: { activity: "idle", queue: { steering: { count: 0 }, followUp: { count: 0 } } },
		ui: { interactions: [], views: [{ id: "agent:one", kind: "conversation", title: "Helper", data: helper }] } });
	const stopped = conversation({ active: false, queued: 1, status: "aborted" });
	assert.deepEqual(restartBlockers(stopped, false), []);
	assert.equal(atRest(stopped, 0), true);
	assert.equal(waitsForUser(stopped), true);
	const waiting = conversation({ active: true, queued: 1, status: "waiting" });
	assert.deepEqual(restartBlockers(waiting, false), ["has helpers working"]);
	assert.equal(atRest(waiting, 0), false);
	assert.equal(waitsForUser(waiting), false);
});
