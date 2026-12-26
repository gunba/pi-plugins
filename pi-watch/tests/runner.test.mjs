import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { alive, discardedErrors, judgement, lastLine, launchRunner, parseTime, runnerFolder, shellFor, stopCommand } from "../common.ts";

/** Commands are JavaScript run by Node, so they read the same on every platform. */
const node = { shell: process.execPath, args: ["-e"] };
const spec = (id, mode, command, extra = {}) => ({ id, mode, command, cwd: process.cwd(), created: Date.now(), computer: "test", ...extra });
const mark = (file, text) => `require("node:fs").appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(text + "\n")})`;

/** Polls `check` until it returns something, and fails after `ms`. */
async function until(check, what, ms = 15_000) {
	for (const end = Date.now() + ms; ;) {
		const value = check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}
const json = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } };
const exit = watch => until(() => json(watch.exit), `${watch.id}'s exit status`);

/** Removes the agent folder; its runner process leaves once the folder is gone. */
async function remove(dir, pid) {
	rmSync(dir, { recursive: true, force: true });
	if (pid) await until(() => !alive(pid), "the runner process to leave");
}

test("commands started by separate calls run in one runner process, and each stops on its own", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-runner-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const quick = spec("w1", "output", "console.log('done')");
	const endless = spec("w2", "output", "console.log('up'); setInterval(() => {}, 1000)");
	const repeated = spec("w3", "change", "console.log('same')", { every: 1 });
	try {
		for (const watch of [quick, endless, repeated]) await launchRunner(watch, folder, node, { runners });
		assert.deepEqual([endless.pid, repeated.pid], [quick.pid, quick.pid]);
		assert.equal(new Set([quick.run, endless.run, repeated.run]).size, 3);
		const ended = await exit(quick);
		assert.deepEqual([ended.code, ended.signal], [0, null]);
		assert.equal(readFileSync(quick.log, "utf8"), "done\n");
		await until(() => readFileSync(endless.log, "utf8") === "up\n", "w2's output");
		const change = await until(() => json(repeated.change), "w3's first change");
		assert.deepEqual([change.number, change.output, change.first], [1, "same", true]);
		stopCommand(endless);
		assert.equal((await exit(endless)).stopped, "stopped");
		assert.equal(existsSync(repeated.exit), false, "stopping one command leaves the others running");
		stopCommand(repeated);
		assert.equal((await exit(repeated)).stopped, "stopped");
		assert.equal(alive(quick.pid), true, "the runner process waits for more jobs");
	} finally { await remove(dir, quick.pid); }
});

test("a change carries the output before it, and the wake check puts both beside the condition", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-runner-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const count = join(dir, "count");
	writeFileSync(count, "0");
	const watch = spec("w4", "change", `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(count)}, "utf8"))`, { every: 1 });
	try {
		await launchRunner(watch, folder, node, { runners });
		await until(() => json(watch.change)?.number === 1, "w4's first change");
		writeFileSync(count, "1");
		const change = await until(() => { const next = json(watch.change); return next?.number === 2 && next; }, "w4's second change");
		assert.deepEqual([change.output, change.before], ["1", "0"]);
		// A bare count was judged on its own, without the condition beside it, and "1" failed "output != '0'".
		assert.deepEqual(judgement(watch, "output != '0'", change.output, change.before).state,
			{ command: watch.command, condition: "output != '0'", "previous output": "0", "output now": "1" });
		stopCommand(watch);
		await exit(watch);
	} finally { await remove(dir, watch.pid); }
});

test("a quiet command's change from failure to success is recorded with its exit code", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-runner-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const flag = join(dir, "flag");
	// Like grep -q: prints nothing, and its status says whether the thing is there.
	const watch = spec("w6", "change", `process.exit(require("node:fs").existsSync(${JSON.stringify(flag)}) ? 0 : 1)`, { every: 1 });
	try {
		await launchRunner(watch, folder, node, { runners });
		await until(() => json(watch.change)?.number === 1, "w6's first change");
		writeFileSync(flag, "");
		const change = await until(() => { const next = json(watch.change); return next?.number === 2 && next; }, "w6's second change");
		assert.deepEqual([change.output, change.before], ["(exit code 0)", "(exit code 1)"]);
		stopCommand(watch);
		await exit(watch);
	} finally { await remove(dir, watch.pid); }
});

test("a shell command's text is in no process's arguments, where pgrep -f in it would match its own shell", async () => {
	// Benchmark Agent, 14 November: a watch's `pgrep -f "bundle 80ac25a" >/dev/null && echo running || echo done` went on
	// printing "running" after the process had ended, and `pkill -f "guard.py"` killed the shell that ran it.
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-runner-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const shell = shellFor(process.cwd(), dir, false);
	const whole = spec("w1", "output", "printf '%s\\n' \"it's\" 'two  words' \"${PI_WATCH_COMMAND-unset}\"\nexit 7");
	try {
		await launchRunner(whole, folder, shell, { runners });
		assert.equal((await exit(whole)).code, 7);
		assert.equal(readFileSync(whole.log, "utf8"), "it's\ntwo  words\nunset\n");
		// The shell's own arguments are read from /proc/<pid>/cmdline, which is Linux's.
		if (process.platform !== "linux") return;
		const own = spec("w2", "output", "tr '\\0' ' ' < /proc/$$/cmdline");
		await launchRunner(own, folder, shell, { runners });
		assert.equal((await exit(own)).code, 0);
		const started = `${shell.shell} ${shell.args.join(" ")} `;
		assert.equal(readFileSync(own.log, "utf8").slice(0, started.length), started);
		assert.doesNotMatch(readFileSync(own.log, "utf8"), /cmdline/);
		assert.doesNotMatch(await lastLine(shell, "tr '\\0' ' ' < /proc/$$/cmdline", process.cwd()), /cmdline/);
	} finally { await remove(dir, whole.pid); }
});

// 26 December 2026: `gh run list … 2>/dev/null | grep ended || echo waiting` failed on every run and read "waiting".
test("the errors a re-run command throws away are found when it starts", async () => {
	const shell = shellFor(process.cwd(), tmpdir(), false), check = "ls ./no-such-folder";
	assert.match(await discardedErrors(spec("w1", "change", `${check} 2>/dev/null | grep ended || echo waiting`), shell), /no-such-folder/);
	assert.equal(await discardedErrors(spec("w2", "change", `${check} | grep ended || echo waiting`), shell), "", "its reading shows them");
});

test("until refuses text that isn't a time rather than reading a date into it", () => {
	assert.throws(() => parseTime("output != '0'"), /output != '0' is not a time/);
	assert.equal(parseTime("2030-01-02T03:04:05Z"), Date.parse("2030-01-02T03:04:05Z"));
	assert.equal(parseTime("5m", 1_000), 301_000);
});

test("each command runs once when several calls start runner processes at the same time", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-runner-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const marks = join(dir, "marks"), watches = Array.from({ length: 6 }, (_, n) => spec(`w${n + 1}`, "output", mark(marks, String(n))));
	try {
		await Promise.all(watches.map(watch => launchRunner(watch, folder, node, { runners })));
		for (const watch of watches) assert.equal((await exit(watch)).code, 0);
		assert.deepEqual(readFileSync(marks, "utf8").split("\n").filter(Boolean).sort(), ["0", "1", "2", "3", "4", "5"]);
		assert.equal(new Set(watches.map(watch => watch.pid)).size, 1, "one runner process took every job");
	} finally { await remove(dir, watches[0].pid); }
});

test("a command no runner process takes runs under a runner of its own, and only there", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-runner-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const marks = join(dir, "marks"), alone = spec("w1", "output", mark(marks, "alone")), later = spec("w2", "output", mark(marks, "later"));
	try {
		// A record of a running runner process that isn't one: nothing starts or takes the job.
		mkdirSync(runners, { recursive: true });
		writeFileSync(join(runners, "service.json"), JSON.stringify({ pid: process.pid }));
		await launchRunner(alone, folder, node, { runners, takeMs: 300 });
		assert.equal(alone.run, undefined);
		assert.notEqual(alone.pid, process.pid);
		assert.equal((await exit(alone)).code, 0);
		assert.deepEqual(readdirSync(join(runners, "jobs")), [], "the job was taken back");
		rmSync(join(runners, "service.json"));
		await launchRunner(later, folder, node, { runners });
		assert.equal((await exit(later)).code, 0);
		assert.deepEqual(readFileSync(marks, "utf8").split("\n").filter(Boolean), ["alone", "later"]);
	} finally { await remove(dir, later.pid); }
});

for (const mode of ["output", "change"]) test(`environment-carried commands reach the runner intact without an argv copy (${mode})`, async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-watch-env-")), runners = runnerFolder(dir), folder = join(dir, "watch", "conversation");
	const variable = piSdk.SHELL_COMMAND_ENV_VAR ?? "PI_BASH_COMMAND";
	const bootstrap = `if(process.argv.length!==1)throw Error("command leaked into argv");const command=process.env[${JSON.stringify(variable)}];if(!command)throw Error("missing environment command");delete process.env[${JSON.stringify(variable)}];(0,eval)(command)`;
	const shell = { shell: process.execPath, args: ["-e", bootstrap], commandTransport: "env" };
	const text = "x".repeat(9000) + "\n'\"Ω end";
	const command = `const text = ${JSON.stringify(text)};\nprocess.stdout.write(JSON.stringify({text})+"\\n")`;
	const watch = spec("w1", mode, command, mode === "change" ? { every: 1 } : {});
	try {
		await launchRunner(watch, folder, shell, { runners });
		if (mode === "change") {
			const change = await until(() => json(watch.change), "environment command's output");
			assert.equal(change.output, JSON.stringify({ text }));
			stopCommand(watch); await exit(watch);
		} else {
			assert.equal((await exit(watch)).code, 0, readFileSync(watch.log, "utf8"));
			assert.equal(readFileSync(watch.log, "utf8"), JSON.stringify({ text }) + "\n");
			assert.equal(await lastLine(shell, "console.log('env progress')", process.cwd()), "env progress");
		}
	} finally { stopCommand(watch); await remove(dir, watch.pid); }
});
