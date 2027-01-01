import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { SessionLease, SessionOwnedError, sessionLockPath } from "../../pi-session-ownership/lease.ts";
import { assertFixtureJobMembers } from "./fixtures/windows-job-members.mjs";
import test from "node:test";
import { atomicJson, readState, runtimeIdentity, versionDirectory } from "../manage/store.ts";
import { runOperation, operationStatus } from "../manage/operations.ts";
import { saveInstallation } from "../manage/installation.ts";
import { probeHost, SHUTDOWN_WAIT_MS, stopHost } from "../src/host/lifecycle.ts";
import { SessionCatalog } from "../src/host/session-files.ts";
import { SessionWorker } from "../src/host/worker-client.ts";
import { attachWorker, waitWorkerStopped, readWorkerRecord, workerDirectory } from "../src/host/worker-registry.ts";
import { RELEASE } from "../src/shared/release.ts";
import { InputLedger } from "../src/host/inputs.ts";
import { LoginSupervisor, liveSupervisor, waitHandoffSelection } from "../src/host/login-supervisor.ts";
import { runLogin } from "../src/host/login.ts";
import { taskAction } from "../src/host/login-manager.ts";
import { controllerAction } from "../manage/windows-controller.ts";

const root = () => mkdtempSync(join(tmpdir(), "desk-supervisor-"));

test("the same login supervisor restarts only the host through its stable entry after verified selection", async () => {
	const directory = root(), home = join(directory, "runtime"), entry = join(directory, "launch.mjs");
	mkdirSync(home); writeFileSync(entry, "");
	const owner = randomUUID(), source = "a".repeat(64), target = "b".repeat(64);
	atomicJson(join(directory, "login.json"), { version: 1, owner, platform: process.platform,
		name: "pi-desk-0123456789abcdef", node: process.execPath, entry, directory, cwd: directory,
		arguments: ["--data-dir", directory], environment: {}, unit: join(directory, "fixture.service") });
	atomicJson(join(home, "state.json"), { format: 1, source: directory, active: source, pending: target });
	const ticket = { id: "handoff", source, target, state: "committed", created: Date.now(), workers: [] };
	const ledger = new InputLedger(directory); ledger.writeCheckpoint(ticket); ledger.close();
	let calls = 0, identity;
	try {
		await runLogin(directory, { runtime: () => ({ home }), start: async (data, cwd, args, options) => {
			calls++;
			assert.equal(data, directory); assert.equal(cwd, directory);
			assert.deepEqual(args, ["--data-dir", directory]); assert.equal(options.entry, entry);
			assert.equal(options.managed, true); assert.equal(options.waitForLaunch, SHUTDOWN_WAIT_MS);
			const supervisor = liveSupervisor(directory);
			assert.equal(supervisor.pid, process.pid);
			assert.equal(options.environment.PI_DESK_SUPERVISOR, supervisor.instance);
			if (calls === 1) {
				identity = supervisor.instance;
				atomicJson(join(home, "state.json"), { format: 1, source: directory, active: target, previous: source });
			} else assert.equal(supervisor.instance, identity, "the service/job wrapper never stopped");
			return { reused: false, host: { runtime: calls === 1 ? source : target }, exited: Promise.resolve(0) };
		} });
		assert.equal(calls, 2, "no handoff from the new host means explicit shutdown, not another restart");
		assert.equal(liveSupervisor(directory), undefined);
	} finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a handoff whose controller failed after the commit is finished from durable state, keeping actors and accepted work", async () => {
	// Work PC, 15 October: the controller's stop-for-update reply timed out after the host committed its checkpoint and
	// stopped. The controller gave up, the supervisor waited 60 s and exited, and no host started.
	const directory = root(), home = join(directory, "runtime"); mkdirSync(home);
	const source = "a".repeat(64), digest = "c".repeat(64), target = runtimeIdentity(digest, process.platform, process.arch, process.versions.modules);
	const release = versionDirectory(home, target), entries = join(release, "source", "pi-desk", "dist", "host");
	mkdirSync(entries, { recursive: true });
	for (const name of ["cli.js", "managed.js", "manage-cli.js"]) writeFileSync(join(entries, name), "");
	atomicJson(join(release, "runtime.json"), { format: 1, id: target, digest, platform: process.platform, arch: process.arch, node: process.versions.modules,
		source: directory, readyAt: new Date().toISOString(), plugins: "1.0.0", desk: "1.0.1", engine: "1.2.0" });
	const workers = [{ key: "conversation", instance: randomUUID() }];
	const ticket = { id: "handoff", source, target, state: "committed", created: 1, workers };
	const ledger = new InputLedger(directory);
	ledger.writeCheckpoint(ticket);
	const accepted = ledger.admit("conversation", { id: randomUUID(), activation: "activation", generation: "generation", command: { kind: "prompt", text: "Accepted before the update" } });
	ledger.close();
	const unchanged = () => {
		const after = new InputLedger(directory);
		try { assert.deepEqual(after.checkpoint().workers, workers, "the saved actors keep their identities"); assert.deepEqual(after.pending("conversation"), [accepted], "accepted work is neither lost nor queued twice"); }
		finally { after.close(); }
	};
	try {
		atomicJson(join(home, "state.json"), { format: 1, source: directory, active: source, pending: target, autoApply: target });
		const controller = new SessionLease(join(home, "operation"));
		try {
			await assert.rejects(waitHandoffSelection(home, directory, ticket, new AbortController().signal, 0), /selection is unconfirmed/,
				"a running controller still owns the selection");
		} finally { controller.close(); }
		assert.equal(readState(home).active, source);
		assert.equal(await waitHandoffSelection(home, directory, ticket, new AbortController().signal, 0), target, "the verified update goes ahead");
		assert.equal(readState(home).active, target); assert.equal(readState(home).previous, source);
		unchanged();

		atomicJson(join(home, "state.json"), { format: 1, source: directory, active: source });
		assert.equal(await waitHandoffSelection(home, directory, ticket, new AbortController().signal, 0), source, "with the update withdrawn, the previous runtime resumes");
		const marked = new InputLedger(directory);
		try { assert.equal(marked.checkpoint().resumeSource, true); } finally { marked.close(); }
		unchanged();
	} finally { rmSync(directory, { recursive: true, force: true }); }
});

test("supervisor identity is lease-backed and concurrent wrappers cannot replace it", () => {
	const directory = root();
	const supervisor = new LoginSupervisor(directory, randomUUID(), process.execPath, join(directory, "launch.mjs"));
	try {
		assert.equal(liveSupervisor(directory).instance, supervisor.record.instance);
		assert.throws(() => new LoginSupervisor(directory, randomUUID(), process.execPath, join(directory, "launch.mjs")), /already open/);
		assert.equal(liveSupervisor(directory).instance, supervisor.record.instance);
	} finally { supervisor.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("status probes do not contend for the host writer during launch admission", async () => {
	const directory = root(), launch = new SessionLease(join(directory, "launch"));
	const hostLock = sessionLockPath(join(directory, "host"));
	try {
		assert.equal(existsSync(hostLock), false);
		const status = await probeHost(directory);
		assert.equal(existsSync(hostLock), false, "a status reader must not open the host writer lock while launch owns admission");
		assert.equal(status.state, "unresponsive");
		assert.match(status.error, /launch|management/i);
	} finally { launch.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("a real managed wrapper survives public host replacement with the same busy actor and OS child", { timeout: 120000 }, async t => {
	const directory = root(), data = join(directory, "desk"), home = join(directory, "runtime");
	mkdirSync(data); mkdirSync(home);
	const fixture = fileURLToPath(new URL("./fixtures/supervised-host.mjs", import.meta.url));
	const module = fileURLToPath(new URL("./fixtures/persistent-worker.mjs", import.meta.url));
	const ready = (digest, desk) => {
		const id = runtimeIdentity(digest, process.platform, process.arch, process.versions.modules);
		const entry = join(versionDirectory(home, id), "source", "pi-desk", "dist", "host"); mkdirSync(entry, { recursive: true });
		writeFileSync(join(entry, "package.json"), JSON.stringify({ type: "module" }));
		const code = `await import(${JSON.stringify(new URL("./fixtures/supervised-host.mjs", import.meta.url).href)});`;
		for (const name of ["cli.js", "managed.js", "manage-cli.js"]) writeFileSync(join(entry, name), code);
		atomicJson(join(versionDirectory(home, id), "runtime.json"), { format: 1, id, digest, source: directory,
			platform: process.platform, arch: process.arch, node: process.versions.modules,
			plugins: "0.29.3", desk, engine: RELEASE.engine, readyAt: new Date().toISOString() });
		return id;
	};
	const source = ready("a".repeat(64), "0.5.23"), target = ready("b".repeat(64), "0.5.24"), pin = versionDirectory(home, source);
	atomicJson(join(home, "state.json"), { format: 1, source: directory, active: source, pending: target, autoApply: target });
	saveInstallation(home, { format: 1, directory: data, cwd: directory, agentDir: directory, port: 0 });
	atomicJson(join(data, "login.json"), { version: 1, owner: randomUUID(), platform: process.platform,
		name: "pi-desk-0123456789abcdef", node: process.execPath, entry: join(home, "launch.mjs"), directory: data,
		cwd: directory, arguments: [], environment: { PI_OFFLINE: "1" }, unit: join(directory, "unregistered.service") });
	const key = randomUUID(), activation = randomUUID(), file = join(directory, "native.jsonl"), input = randomUUID();
	writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", cwd: directory, timestamp: new Date().toISOString() }) + "\n");
	const prefix = readFileSync(file);
	let entered, actorPid;
	const accepted = new Promise(resolve => { entered = resolve; });
	const worker = new SessionWorker({ cwd: directory, agentDir: directory, sessionFile: file }, event => {
		if (event.type === "event") entered();
	}, { directory: data, key, module }, { attach: async (...args) => {
		const connection = await attachWorker(...args.slice(0, 4), { ...args[4], runtimeDirectory: pin });
		actorPid = connection.record.pid;
		return connection;
	}, waitStopped: waitWorkerStopped });
	let wrapper, exit;
	t.after(async () => {
		try {
			if (wrapper && wrapper.exitCode === null) await stopHost(data);
			if (exit) await Promise.race([exit, delay(10000, undefined, { ref: false }).then(() => { throw new Error("Fixture wrapper did not stop"); })]);
		} finally {
			const record = readWorkerRecord(workerDirectory(data, key));
			if (record) {
				assert.equal(record.instance, worker.instance);
				const cleanup = new SessionWorker({ cwd: directory, agentDir: directory, sessionFile: file }, () => {},
					{ directory: data, key, adopt: record.instance });
				await cleanup.close();
			}
			await worker.detach();
			const until = Date.now() + 15_000;
			while (actorPid) {
				try { process.kill(actorPid, 0); }
				catch (error) { if (error.code === "ESRCH") break; throw error; }
				assert.ok(Date.now() < until, `Fixture actor ${actorPid} did not exit`);
				await delay(25);
			}
			await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
		}
	});
	const snapshot = await worker.start();
	new SessionCatalog(data).write([{ key, activation, cwd: directory, created: Date.now(), state: "ready", file, snapshot }]);
	const ledger = new InputLedger(data);
	ledger.admit(key, { id: input, activation, generation: snapshot.ui.generation, command: { kind: "prompt", text: "Held during update" } });
	ledger.settle(key, input, "sending"); ledger.close();
	const pending = worker.command({ kind: "prompt", text: "Held during update" }, snapshot.ui.generation, input).catch(() => {});
	await accepted; await worker.detach(); await pending;
	const env = { ...process.env, PI_OFFLINE: "1" };
	for (const name of Object.keys(env)) if (name.startsWith("PI_") && name !== "PI_OFFLINE") delete env[name];
	wrapper = spawn(process.execPath, [fixture, "wrapper", data, home], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
	let output = ""; wrapper.stdout.on("data", data => { output += data; }); wrapper.stderr.on("data", data => { output += data; });
	exit = new Promise((resolve, reject) => { wrapper.once("exit", code => resolve(code)); wrapper.once("error", reject); });
	const until = Date.now() + 90000;
	const waitHost = async runtime => {
		let lastProbe, launchError;
		while (Date.now() < until) {
			assert.equal(wrapper.exitCode, null, output);
			const state = await probeHost(data);
			lastProbe = { state: state.state, error: state.error, pid: state.host?.pid, runtime: state.host?.runtime,
				restore: state.host?.restore, sessions: state.host?.sessions };
			if (state.state === "running" && state.host.runtime === runtime && state.host.restore?.pending !== true && state.host.sessions.working === 1) {
				// HTTP readiness can precede the wrapper acknowledgement that releases startup admission.
				try { const launch = new SessionLease(join(data, "launch")); launch.close(); return state.host; }
				catch (error) { if (!(error instanceof SessionOwnedError)) throw error; launchError = error.message; }
			}
			await delay(25);
		}
		assert.fail(`Fixture host did not become ready: ${JSON.stringify({ expectedRuntime: runtime, lastProbe, launchError })}\n${output}`);
	};
	const first = await waitHost(source), supervisor = liveSupervisor(data);
	assert.equal(supervisor.pid, wrapper.pid); assert.equal(first.supervisor, supervisor.instance);
	await assertFixtureJobMembers([wrapper.pid, first.pid, snapshot.pid, snapshot.child], "managed-before");
	process.kill(snapshot.pid, 0); process.kill(snapshot.child, 0);
	let operation, operationError;
	try {
		operation = await runOperation({ home, source: directory, agentDir: directory, cwd: directory,
			directory: data, action: "apply-now", prepared: target });
	} catch (error) { operationError = error; }
	const next = await waitHost(target);
	assert.ifError(operationError);
	assert.equal(operation.phase, "complete");
	assert.equal(operationStatus(home).phase, "complete");
	assert.equal(existsSync(join(data, "competing-launch")), false, "the controller must not compete with the verified supervisor");
	assert.notEqual(next.instance, first.instance); assert.notEqual(next.pid, first.pid);
	assert.equal(next.supervisor, supervisor.instance); assert.equal(liveSupervisor(data).pid, wrapper.pid);
	assert.equal(wrapper.exitCode, null);
	await assertFixtureJobMembers([wrapper.pid, next.pid, snapshot.pid, snapshot.child], "managed-after");
	assert.equal(readState(home).previous, source);
	process.kill(snapshot.pid, 0); process.kill(snapshot.child, 0);
	const token = JSON.parse(readFileSync(join(data, "access.json"), "utf8")).operator;
	const view = async () => {
		const response = await fetch(`${next.origin}/api/state`, { signal: AbortSignal.timeout(5000),
			headers: { Authorization: `Bearer ${token}`, "X-Pi-Desk-API": String(RELEASE.api) } });
		assert.equal(response.status, 200);
		return (await response.json()).sessions.find(view => view.key === key);
	};
	const owned = await view(), busy = owned.snapshot;
	assert.equal(owned.activation, activation); assert.equal(busy.runtimePin, pin);
	assert.equal(busy.activity, "running"); assert.equal(busy.writes, 0);
	assert.equal(busy.pid, snapshot.pid); assert.equal(busy.child, snapshot.child);
	assert.deepEqual(busy.accounts, snapshot.accounts);
	writeFileSync(join(directory, "allow-finish"), "");
	let current;
	for (;;) {
		current = (await view()).snapshot;
		if (current.activity === "idle") break;
		assert(Date.now() < until); await delay(25);
	}
	assert.equal(current.writes, 1);
	assert.deepEqual(readFileSync(file), prefix);
	const retained = new InputLedger(data);
	try {
		while (retained.read(key, input).status.state === "sending") {
			assert(Date.now() < until, "the replacement host must recover the original input receipt"); await delay(25);
		}
		assert.equal(retained.read(key, input).status.state, "accepted");
		assert.equal(retained.checkpoint().state, "complete");
	} finally { retained.close(); }
});

/**
 * Starts a scheduled task's action as Task Scheduler does, with the argument string as written and no standard handles,
 * which conhost would take for a terminal's. Returns when that program ends, whatever it leaves running.
 */
function runAction({ execute, arguments: line }) {
	const literal = value => "'" + value.replaceAll("'", "''") + "'";
	execFileSync(win32.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand",
		Buffer.from("(Start-Process -FilePath " + literal(execute) + " -ArgumentList " + literal(line) + " -PassThru).WaitForExit()", "utf16le").toString("base64")],
		{ windowsHide: true, stdio: "ignore", timeout: 90000 });
}

// Work PC, 13 November: the login-start task ran its wrapper in a "hidden" PowerShell window, which Windows Terminal
// showed; closing it ended Desk. The task now starts the wrapper through conhost --headless, which rebuilds the
// wrapper's command line itself: a path it split or unquoted would leave Desk not starting at sign-in.
test("the Windows login-start task's action starts the wrapper with the saved paths intact", {
	skip: process.platform !== "win32" && "conhost and its console without a window exist only on Windows", timeout: 120000,
}, t => {
	const directory = mkdtempSync(join(tmpdir(), "desk login's ")), entry = join(directory, "launch file.mjs");
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	writeFileSync(entry, 'import { writeFileSync } from "node:fs";\nwriteFileSync(new URL("./argv.json", import.meta.url), JSON.stringify(process.argv.slice(2)));\n');
	runAction(taskAction({ version: 1, owner: randomUUID(), platform: "win32", name: "pi-desk-0123456789abcdef",
		node: process.execPath, entry, directory, cwd: directory, arguments: [], environment: {} }));
	assert.deepEqual(JSON.parse(readFileSync(join(directory, "argv.json"), "utf8")), ["login-run", "--data-dir", directory]);
});

// Work PC, December 2026: every update's PowerShell window and task stayed for as long as the host that it had started.
test("the task of an update on Windows ends with the update, and the host that it started runs on", {
	skip: process.platform !== "win32" && "conhost and its console without a window exist only on Windows", timeout: 120000,
}, t => {
	const home = mkdtempSync(join(tmpdir(), "desk update's ")), entry = join(home, "controller.mjs"), launch = randomUUID();
	let host;
	t.after(async () => {
		if (host) process.kill(host);
		// Windows keeps the folder busy until the host is gone. rmSync gives up on a busy folder at once, whatever its retries.
		await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	mkdirSync(join(home, "controllers"));
	writeFileSync(entry, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const host = spawn(process.execPath, ["-e", "setTimeout(() => {}, 100000)"], { detached: true, windowsHide: true, stdio: "ignore" });
host.unref();
writeFileSync(new URL("./started.json", import.meta.url), JSON.stringify({ host: host.pid, args: process.argv.slice(2) }));
console.log("Done."); process.exitCode = 3;
`);
	runAction(controllerAction({ home, cwd: home, node: process.execPath, entry, args: [home, "update-now"], launch }));
	const started = JSON.parse(readFileSync(join(home, "started.json"), "utf8")); host = started.host;
	process.kill(host, 0);
	assert.deepEqual(started.args, [home, "update-now", "--launch", launch]);
	assert.match(readFileSync(join(home, "operation.log"), "utf8"), new RegExp("Done\\.[^]*Controller " + launch + " exited 3"));
	assert.deepEqual(readdirSync(join(home, "controllers")), []);
});
