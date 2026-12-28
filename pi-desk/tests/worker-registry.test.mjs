import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { serveWorker } from "../src/host/worker-runtime.ts";
import { WorkerChannel } from "../src/host/worker-channel.ts";
import { attachWorker, readWorkerBootstrap, readWorkerRecord, waitWorkerStopped, workerLease, writeWorkerFile } from "../src/host/worker-registry.ts";

const source = name => new URL(`../src/host/${name}.ts`, import.meta.url).href;
async function waitFixtureExit(pid) {
	const deadline = Date.now() + 10000;
	while (Date.now() < deadline) {
		try { process.kill(pid, 0); }
		catch (error) { if (error.code === "ESRCH") return; throw error; }
		await delay(10);
	}
	assert.fail("The owned worker fixture did not exit.");
}
function inbox() {
	const waiting = new Map(), values = new Map();
	return {
		receive(message) {
			const yes = waiting.get(message.id)?.shift();
			if (yes) yes(message);
			else { const queue = values.get(message.id) ?? []; queue.push(message); values.set(message.id, queue); }
		},
		wait(id) {
			const value = values.get(id)?.shift();
			if (value) return Promise.resolve(value);
			return new Promise(resolve => { const queue = waiting.get(id) ?? []; queue.push(resolve); waiting.set(id, queue); });
		},
	};
}

test("a detached worker and its child survive host-process exit and keep their runtime and receipt", { timeout: 15000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-registry-")), directory = join(root, "actor");
	const fixture = join(root, "worker.mjs"), hostFixture = join(root, "host.mjs");
	await writeFile(fixture, `
import { serveWorker } from ${JSON.stringify(source("worker-runtime"))};
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const runtime = await serveWorker(process.argv[2], async send => {
 const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
 await once(child, 'spawn');
 let writes = 0, pin;
 const snapshot = () => ({ id: 'fixture-native-id', ui: { generation: 'fixture-generation' }, accounts: { codex: 'fixture-account' }, writes, pid: process.pid, child: child.pid, pin });
 return {
  async start(options) { pin = options.runtimeDirectory; return snapshot(); },
  snapshot,
  async command(_generation, command) {
   if (command.kind === 'snapshot') return snapshot();
   send({ type: 'event', event: { type: 'fixture-accepted' } });
   await new Promise(resolve => setTimeout(resolve, 250));
   return { ...snapshot(), writes: ++writes };
  },
  async close() { const exit = once(child, 'exit'); child.kill(); await exit; }
 };
});
process.on('SIGTERM', () => void runtime.stop());
// Like a real worker, exit a little after the record and lease are released.
runtime.closed.then(() => setTimeout(() => process.exit(0), 300), () => process.exit(1));
`);
	await writeFile(hostFixture, `
import { attachWorker } from ${JSON.stringify(source("worker-registry"))};
const connection = await attachWorker(process.argv[2], { cwd: process.cwd(), runtimeDirectory: '/caller-override' },
 message => { if (message.type === 'event' && message.event.type === 'fixture-accepted') process.exit(0); }, () => {});
connection.channel.send({ type: 'command', id: 'accepted-work', generation: 'fixture-generation', command: { kind: 'name', name: 'Delayed' } });
`);
	const firstInbox = inbox();
	const first = await attachWorker(directory, { cwd: root, runtimeDirectory: "/caller-override" }, firstInbox.receive, () => {},
		{ module: fixture, runtimeDirectory: "/fixture/immutable-runtime" });
	assert.equal(first.created, true);
	let stopped = false;
	t.after(async () => {
		if (!stopped) {
			const rescueInbox = inbox();
			const rescue = await attachWorker(directory, { cwd: root }, rescueInbox.receive, () => {});
			rescue.channel.send({ type: "shutdown", id: "fixture-cleanup" });
			await rescueInbox.wait("fixture-cleanup");
			await waitWorkerStopped(directory, rescue.record.instance);
		}
		await waitFixtureExit(first.record.pid);
		await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
	});
	assert.equal(first.bootstrap.options.runtimeDirectory, "/fixture/immutable-runtime");
	first.channel.send({ type: "init", id: `init:${first.record.instance}`, options: first.bootstrap.options });
	const initialized = (await firstInbox.wait(`init:${first.record.instance}`)).value;
	assert.equal(initialized.pin, "/fixture/immutable-runtime");
	await first.channel.detach();
	const host = spawn(process.execPath, [hostFixture, directory], { stdio: "ignore" });
	const [code, signal] = await once(host, "exit");
	assert.equal(code, 0);
	assert.equal(signal, null);
	const nextInbox = inbox();
	const next = await attachWorker(directory, { cwd: root, runtimeDirectory: "/new-default" }, nextInbox.receive, () => {},
		{ module: fixture, runtimeDirectory: "/new-default" });
	assert.equal(next.created, false);
	assert.equal(next.record.pid, first.record.pid);
	assert.equal(next.record.instance, first.record.instance);
	assert.equal(next.record.runtimeDirectory, "/fixture/immutable-runtime");
	process.kill(initialized.pid, 0);
	process.kill(initialized.child, 0);
	next.channel.send({ type: "command", id: "accepted-work", generation: "fixture-generation", command: { kind: "name", name: "Delayed" } });
	const recovered = (await nextInbox.wait("accepted-work")).value;
	assert.equal(recovered.writes, 1);
	assert.equal(recovered.pid, initialized.pid);
	assert.equal(recovered.child, initialized.child);
	assert.equal(recovered.pin, initialized.pin);
	next.channel.send({ type: "command", id: "snapshot", generation: "fixture-generation", command: { kind: "snapshot" } });
	assert.equal((await nextInbox.wait("snapshot")).value.writes, 1);
	next.channel.send({ type: "shutdown", id: "shutdown" });
	assert.equal((await nextInbox.wait("shutdown")).error, undefined);
	await waitWorkerStopped(directory, next.record.instance);
	stopped = true;
	assert.equal(readWorkerRecord(directory), undefined);
	// Restart relaunches immediately; the launch guard refuses while this process still exists.
	assert.throws(() => process.kill(initialized.pid, 0), { code: "ESRCH" });
	await next.channel.detach();
});

test("cold engine loading starts only after authenticated initialization", { timeout: 20000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-cold-")), directory = join(root, "actor");
	const fixture = join(root, "worker.mjs"), started = join(root, "engine-started");
	await writeFile(fixture, `
import { serveWorker } from ${JSON.stringify(source("worker-runtime"))};
import { writeFileSync } from 'node:fs';
const runtime = await serveWorker(process.argv[2], async () => {
 writeFileSync(${JSON.stringify(started)}, 'started');
 const until = Date.now() + 6000;
 while (Date.now() < until) {}
 const snapshot = () => ({ id: 'cold-native-id', ui: { generation: 'cold-generation' } });
 return { async start() { return snapshot(); }, snapshot, async command() {}, async close() {} };
});
runtime.closed.then(() => process.exit(0), () => process.exit(1));
`);
	let stopped = false, pid;
	t.after(async () => {
		if (!stopped && readWorkerRecord(directory)) {
			const rescueInbox = inbox();
			const rescue = await attachWorker(directory, { cwd: root }, rescueInbox.receive, () => {}, { adoptOnly: true });
			pid = rescue.record.pid;
			rescue.channel.send({ type: "shutdown", id: "cold-cleanup", force: true });
			await rescueInbox.wait("cold-cleanup");
			await waitWorkerStopped(directory, rescue.record.instance);
		}
		if (pid) await waitFixtureExit(pid);
		await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
	});
	const messages = inbox();
	const connection = await attachWorker(directory, { cwd: root }, messages.receive, () => {}, { module: fixture });
	pid = connection.record.pid;
	assert.equal(existsSync(started), false);
	connection.channel.send({ type: "describe", id: "before-init" });
	assert.equal((await messages.wait("before-init")).value.snapshot, undefined);
	assert.equal(existsSync(started), false);
	connection.channel.send({ type: "init", id: "cold-init", options: connection.bootstrap.options });
	assert.equal((await messages.wait("cold-init")).value.id, "cold-native-id");
	assert.equal(existsSync(started), true);
	connection.channel.send({ type: "shutdown", id: "cold-shutdown" });
	await messages.wait("cold-shutdown");
	await waitWorkerStopped(directory, connection.record.instance);
	stopped = true;
	await connection.channel.detach();
});

test("an unopened worker can shut down without loading the engine", async t => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-unopened-"));
	writeWorkerFile(root, "bootstrap.json", { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex"), options: { cwd: root } });
	let loads = 0;
	const runtime = await serveWorker(root, async () => { loads++; throw new Error("Native loading was not requested."); });
	t.after(async () => { await runtime.stop(); await rm(root, { recursive: true, force: true }); });
	const messages = inbox();
	const channel = await WorkerChannel.connect(runtime.endpoint.address, messages.receive, () => {});
	channel.send({ type: "shutdown", id: "unopened-shutdown" });
	assert.equal((await messages.wait("unopened-shutdown")).error, undefined);
	await runtime.closed;
	assert.equal(loads, 0);
	assert.equal(readWorkerRecord(root), undefined);
	await channel.detach();
});

test("worker failures retain a diagnostic without environment variables or network details", { timeout: 20000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-diagnostic-"));
	const fixture = join(root, "worker.mjs");
	await writeFile(fixture, `
import { serveWorker } from ${JSON.stringify(source("worker-runtime"))};
const runtime = await serveWorker(process.argv[2], async () => {
 const snapshot = () => ({ id: 'diagnostic-native-id', ui: { generation: 'diagnostic-generation' } });
 return { async start(options) { if (options.sessionFile === 'startup-failure') throw new Error('fixture initialization failed'); return snapshot(); }, snapshot,
  async command() { setImmediate(() => { throw new Error('fixture uncaught failure'); }); },
  async close() {} };
});
runtime.closed.then(() => process.exit(0), () => process.exit(1));
`);
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }));
	for (const startup of [false, true]) await t.test(startup ? "initialization failure" : "uncaught failure", async t => {
		const directory = join(root, startup ? "startup" : "uncaught"), messages = inbox();
		let disconnected, detached = false; const closed = new Promise(resolve => { disconnected = resolve; });
		const connection = await attachWorker(directory, { cwd: root, ...(startup ? { sessionFile: "startup-failure" } : {}) },
			messages.receive, () => { detached = true; disconnected(); }, { module: fixture });
		t.after(async () => {
			if (!detached) connection.channel.send({ type: "shutdown", id: "cleanup", force: true });
			await closed;
			await connection.channel.detach();
			// Channel closure precedes process exit, which releases its Windows cwd handle.
			await waitFixtureExit(connection.record.pid);
		});
		connection.channel.send({ type: "init", id: "init", options: connection.bootstrap.options });
		const initialized = await messages.wait("init");
		if (startup) {
			assert.match(initialized.error, /fixture initialization failed/);
			connection.channel.send({ type: "shutdown", id: "shutdown", force: true });
			await closed;
		} else {
			assert.equal(initialized.value.id, "diagnostic-native-id");
			connection.channel.send({ type: "command", id: "crash", generation: "diagnostic-generation", command: { kind: "name", name: "fixture" } });
			await closed;
		}
		const report = JSON.parse(await readFile(join(directory, "failure.json"), "utf8"));
		assert.equal(report.header.processId, connection.record.pid);
		assert.match(report.javascriptStack.message, startup ? /fixture initialization failed/ : /fixture uncaught failure/);
		assert.equal(report.environmentVariables, undefined);
		assert.equal(report.header.networkInterfaces, undefined);
		assert(report.javascriptHeap.memoryLimit > 0);
	});
});

test("an occupied actor lease or unresolved launch cannot create a second worker", async () => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-occupied-"));
	const lease = workerLease(root);
	try {
		await assert.rejects(attachWorker(root, { cwd: root }, () => {}, () => {}, { module: "/not-launched.mjs" }), /unconfirmed/);
	} finally { lease.close(); }
	writeWorkerFile(root, "bootstrap.json", { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex"), options: { cwd: root } });
	try {
		await assert.rejects(attachWorker(root, { cwd: root }, () => {}, () => {}, { module: "/not-launched.mjs" }), /unconfirmed/);
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("a recorded worker PID now used by an unrelated process does not block a relaunch", { skip: process.platform !== "linux" }, async () => {
	// After a crash and reboot the old PID belonged to a thread inside Chrome, so the conversation could never resume.
	const root = await mkdtemp(join(tmpdir(), "desk-worker-reused-pid-"));
	try {
		const identity = { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex") };
		const free = await new Promise(resolve => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
		// This test process is alive but is not a worker for this directory.
		writeWorkerFile(root, "bootstrap.json", { ...identity, options: { cwd: root }, pid: process.pid });
		writeWorkerFile(root, "worker.json", { ...identity, pid: process.pid, port: free });
		await assert.rejects(attachWorker(root, { cwd: root }, () => {}, () => {}, { module: join(root, "missing-worker.mjs"), timeout: 5000 }),
			error => !/still present/.test(error.message) && /stopped during launch/.test(error.message));
		assert.equal(readWorkerRecord(root), undefined, "the stale record is cleared before the relaunch");
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("a launch PID now held by another program does not block a relaunch", { timeout: 20000 }, async () => {
	// On Windows the PID of a worker launch that never reported in went to msedgewebview2.exe, and the conversation
	// stayed Unavailable: "The previous worker launch is still unconfirmed".
	const root = await mkdtemp(join(tmpdir(), "desk-worker-foreign-pid-"));
	const other = process.platform === "win32" ? spawn("ping", ["-n", "30", "127.0.0.1"], { stdio: "ignore", windowsHide: true }) : spawn("sleep", ["30"], { stdio: "ignore" });
	try {
		writeWorkerFile(root, "bootstrap.json", { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex"), options: { cwd: root }, pid: other.pid });
		await assert.rejects(attachWorker(root, { cwd: root }, () => {}, () => {}, { module: join(root, "missing-worker.mjs"), timeout: 5000 }),
			error => !/unconfirmed/.test(error.message) && /stopped during launch/.test(error.message));
	} finally { other.kill(); await rm(root, { recursive: true, force: true }); }
});

test("a stopped worker's PID now held by another Node process does not block reopening", { timeout: 20000 }, async t => {
	// On Windows a closed conversation's worker PID went to another conversation's worker, and the conversation could
	// not be reopened: "The previous worker launch is still unconfirmed".
	const root = await mkdtemp(join(tmpdir(), "desk-worker-stopped-pid-"));
	const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
	t.after(async () => { other.kill(); await rm(root, { recursive: true, force: true }); });
	writeWorkerFile(root, "bootstrap.json", { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex"), options: { cwd: root }, pid: other.pid });
	const runtime = await serveWorker(root, async () => { throw new Error("Native loading was not requested."); });
	await runtime.stop();
	assert.equal(readWorkerBootstrap(root)?.exited, true);
	// As the worker would have exited by now.
	const past = new Date(Date.now() - 60_000);
	await utimes(join(root, "bootstrap.json"), past, past);
	await assert.rejects(attachWorker(root, { cwd: root }, () => {}, () => {}, { module: join(root, "missing-worker.mjs"), timeout: 5000 }),
		error => !/unconfirmed/.test(error.message) && /stopped during launch/.test(error.message));
});

test("a worker reports in before it loads the Pi SDK", async () => {
	// The worker's start-up path loaded the Pi SDK's 1,600 modules before writing its record: a busy Windows computer
	// missed the 30-second start-up window, and its conversations would not start.
	const script = `import { registerHooks } from "node:module";
		const loaded = []; registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
		await import(${JSON.stringify(new URL("../src/host/worker-runtime.ts", import.meta.url).href)});
		console.log(JSON.stringify(loaded.filter(url => url.includes("pi-coding-agent"))));`;
	const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
	let output = ""; child.stdout.on("data", chunk => { output += chunk; });
	const [code] = await once(child, "exit");
	assert.equal(code, 0);
	assert.deepEqual(JSON.parse(output), []);
});

// Work PC, December 2026: helpers that run watch programs stayed for days after Windows had cut their host's connection.
test("a worker that only its host uses ends with that host's connection", { timeout: 30000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-ephemeral-")), fixture = join(root, "worker.mjs");
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	await writeFile(fixture, `
import { serveWorker } from ${JSON.stringify(source("worker-runtime"))};
const runtime = await serveWorker(process.argv[2], async () => { throw new Error("Native loading was not requested."); });
runtime.closed.then(() => process.exit(0), () => process.exit(1));
`);
	const { channel, record } = await attachWorker(join(root, "actor"), { cwd: root, ephemeral: true }, () => {}, () => {}, { module: fixture });
	process.kill(record.pid, 0);
	await channel.detach();
	await waitFixtureExit(record.pid);
});

test("a worker that only its host uses ends when that host never attaches", { timeout: 15000 }, async t => {
	const root = await mkdtemp(join(tmpdir(), "desk-worker-unattached-"));
	t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	writeWorkerFile(root, "bootstrap.json", { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex"), options: { cwd: root, ephemeral: true } });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const runtime = await serveWorker(root, async () => { throw new Error("Native loading was not requested."); });
	t.mock.timers.tick(59_999);
	assert.ok(readWorkerRecord(root), "it still waits for its host");
	t.mock.timers.tick(1);
	await runtime.closed;
	assert.equal(readWorkerRecord(root), undefined);
});
