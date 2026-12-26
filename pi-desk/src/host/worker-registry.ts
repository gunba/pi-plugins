import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { SessionLease, SessionOwnedError } from "../../../pi-session-ownership/lease.ts";
import type { WorkerInit, WorkerMessage } from "../shared/protocol.ts";
import { WorkerChannel, type WorkerEndpointAddress } from "./worker-channel.ts";
import { WorkerConnectionError, WorkerUnresponsiveError } from "./worker-errors.ts";
import { ownNode } from "../../../pi-watch/own-node.ts";
import { piPackageDir, pointStableRuntime, runtimePin, stablePath } from "./stable-runtime.ts";
import { atomicJson } from "../../manage/store.ts";

/** The reason Node recorded for a worker that crashed while starting (--report-uncaught-exception), if any. */
function launchFailure(directory: string): string {
	try {
		const report = JSON.parse(readFileSync(join(directory, "failure.json"), "utf8")) as { javascriptStack?: { message?: string } };
		const message = report.javascriptStack?.message?.split("\n")[0]?.trim();
		return message ? `: ${message.slice(0, 300)}` : "";
	} catch { return ""; }
}
export interface WorkerBootstrap {
	version: 1;
	instance: string;
	secret: string;
	options: WorkerInit;
	pid?: number;
	/** Linux: the process start time in clock ticks since boot, so a reused PID is not mistaken for this worker. */
	started?: number;
	failed?: boolean;
	/** Set by the worker as it stops cleanly, just before it gives up its lease and exits. */
	exited?: boolean;
}
export interface WorkerRecord extends WorkerEndpointAddress {
	version: 1;
	pid: number;
	runtimeDirectory?: string;
}
export interface WorkerAttachment { channel: WorkerChannel; bootstrap: WorkerBootstrap; record: WorkerRecord; created: boolean }

export function workerDirectory(directory: string, key: string): string {
	if (!/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw new Error("Invalid worker key.");
	return join(directory, "workers", key);
}
export function writeWorkerFile(directory: string, name: "bootstrap.json" | "worker.json", value: WorkerBootstrap | WorkerRecord): void {
	atomicJson(join(directory, name), value, { compact: true, sync: true });
}
function read<T>(directory: string, name: string): T | undefined {
	// A stopping worker removes its record while the host polls for that, so a check-then-open could fail between
	// the two and abandon the restart with the old worker already stopped. Absence is the answer, not an error.
	let text: string;
	try { text = readFileSync(join(directory, name), "utf8"); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
	return JSON.parse(text) as T;
}
function identity(value: { version: number; instance: string; secret: string }): void {
	if (value.version !== 1 || !/^[a-f0-9-]{36}$/.test(value.instance) || !/^[a-f0-9]{64}$/.test(value.secret)) throw new Error("Invalid worker registry identity.");
}
export function readWorkerBootstrap(directory: string): WorkerBootstrap | undefined {
	const value = read<WorkerBootstrap>(directory, "bootstrap.json");
	if (!value) return;
	identity(value);
	if (!value.options || typeof value.options.cwd !== "string" || value.pid !== undefined && (!Number.isSafeInteger(value.pid) || value.pid <= 0)) throw new Error("Invalid worker bootstrap.");
	return value;
}
export function readWorkerRecord(directory: string): WorkerRecord | undefined {
	const value = read<WorkerRecord>(directory, "worker.json");
	if (!value) return;
	identity(value);
	if (!Number.isSafeInteger(value.pid) || value.pid <= 0 || !Number.isInteger(value.port) || value.port <= 0 || value.port > 65535) throw new Error("Invalid worker endpoint record.");
	return value;
}
export function removeWorkerRecord(directory: string, instance: string): void {
	if (readWorkerRecord(directory)?.instance === instance) unlinkSync(join(directory, "worker.json"));
}
export function workerLease(directory: string): SessionLease { return new SessionLease(join(directory, "actor")); }
function vacant(directory: string): boolean {
	try { const lease = workerLease(directory); lease.close(); return true; }
	catch (error) { if (error instanceof SessionOwnedError) return false; throw error; }
}
export function workerOccupied(directory: string): boolean { return !vacant(directory); }
function pidAbsent(pid: number): boolean {
	try { process.kill(pid, 0); return false; }
	catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}
/** Linux: when a process or thread started, in clock ticks since boot (field 22 of /proc/<pid>/stat). */
function processStart(pid: number): number | undefined {
	if (process.platform !== "linux") return undefined;
	try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]); }
	catch { return undefined; }
}
/**
 * Windows and macOS: the executable a running process has, null when no process has the PID, undefined when it could
 * not be read.
 */
function processImage(pid: number): string | null | undefined {
	try {
		if (process.platform === "win32") {
			const row = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim();
			// One CSV row starting with the image name, or a (localised) note that nothing matched.
			return /^"([^"]+)"/.exec(row)?.[1] ?? null;
		}
		return execFileSync("ps", ["-p", String(pid), "-o", "comm="], { encoding: "utf8", timeout: 10_000 }).trim() || null;
	} catch { return undefined; }
}
/**
 * Whether a recorded worker process has certainly exited. Its PID can later belong to something else: PIDs start low
 * again after a reboot, and on Linux kill(pid, 0) also answers for a thread inside another process.
 */
function workerGone(directory: string, pid: number, file: "bootstrap.json" | "worker.json", started?: number): boolean {
	if (pidAbsent(pid)) return true;
	// Recorded before this boot: that process ended with the restart, whatever has its number now.
	try { if (statSync(join(directory, file)).mtimeMs < Date.now() - uptime() * 1000 - 60_000) return true; } catch { /* no record */ }
	if (process.platform !== "linux") {
		// Workers run the host's own Node executable; any other program now has this PID.
		const image = processImage(pid);
		return image === null || image !== undefined && basename(image).toLowerCase() !== basename(process.execPath).toLowerCase();
	}
	const now = processStart(pid);
	if (now === undefined) return true;
	// The same PID with another start time is a different process or thread. An exiting worker keeps its start time.
	if (started !== undefined) return now !== started;
	// Records from before start times were kept: a live process names this worker directory on its command line;
	// an exiting one briefly shows an empty command line and still counts as present.
	try { const command = readFileSync(`/proc/${pid}/cmdline`, "utf8"); return command !== "" && !command.split("\0").includes(directory); }
	catch { return true; }
}

/**
 * When a recorded worker has certainly stopped, whatever process has its PID now: Windows gives a stopped worker's PID
 * to other Node processes within hours, often another conversation's worker, which processImage can't tell apart.
 * A worker takes its actor lease as it starts and keeps it until it stops, so with the lease free, one launched or
 * recorded STARTING_MS ago has stopped; one that marked its launch record as it stopped cleanly has exited EXIT_MS
 * later. Until then its PID is still checked, so a relaunch waits for the process to end.
 */
const STARTING_MS = 10 * 60_000, EXIT_MS = 30_000;
function olderThan(directory: string, file: "bootstrap.json" | "worker.json", ms: number): boolean {
	try { return statSync(join(directory, file)).mtimeMs < Date.now() - ms; } catch { return false; }
}

/** One launch or authenticated adoption under an OS-backed launch lease. */
export async function attachWorker(directory: string, options: WorkerInit, receive: (message: WorkerMessage) => void,
	disconnected: (error?: WorkerConnectionError) => void, settings: { module?: string; runtimeDirectory?: string; timeout?: number; adoptOnly?: boolean; expectedInstance?: string } = {}): Promise<WorkerAttachment> {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	let launch: SessionLease;
	try { launch = new SessionLease(join(directory, "launch")); }
	catch (error) { if (error instanceof SessionOwnedError) throw new WorkerConnectionError("A worker launch is already in progress; no second worker was started."); throw error; }
	try {
		const previous = readWorkerRecord(directory);
		if (previous) {
			if (settings.expectedInstance && previous.instance !== settings.expectedInstance) throw new WorkerConnectionError("The worker instance changed; it was not adopted.");
			const bootstrap = readWorkerBootstrap(directory);
			if (!bootstrap || bootstrap.instance !== previous.instance || bootstrap.secret !== previous.secret) throw new Error("Worker registry records disagree.");
			try {
				const channel = await WorkerChannel.connect(previous, receive, disconnected);
				return { channel, bootstrap, record: previous, created: false };
			} catch (error) {
				if (!vacant(directory)) throw new WorkerUnresponsiveError(`Its earlier process is still running but did not answer (${
					(error instanceof Error ? error.message : String(error)).replace(/\.$/, "").replace(/^[A-Z](?=[a-z])/, letter => letter.toLowerCase())}), so Desk did not start another beside it.`);
				if (settings.adoptOnly) throw new WorkerConnectionError("The existing worker could not be adopted; no replacement was started.");
				if (!olderThan(directory, "worker.json", STARTING_MS) && !workerGone(directory, previous.pid, "worker.json", bootstrap.started))
					throw new WorkerConnectionError("The previous worker process is still present; no replacement was started.");
				removeWorkerRecord(directory, previous.instance);
			}
		}
		if (settings.adoptOnly) throw new WorkerConnectionError("No existing worker endpoint was found; no worker was started.");
		const pending = readWorkerBootstrap(directory);
		const stopped = pending && olderThan(directory, "bootstrap.json", pending.exited ? EXIT_MS : STARTING_MS);
		if (!vacant(directory) || pending && !pending.failed && !stopped && (!pending.pid || !workerGone(directory, pending.pid, "bootstrap.json", pending.started)))
			throw new WorkerConnectionError("The previous worker launch is still unconfirmed; it was not repeated.");
		const bootstrap: WorkerBootstrap = { version: 1, instance: randomUUID(), secret: randomBytes(32).toString("hex"),
			options: { ...options, runtimeDirectory: settings.runtimeDirectory } };
		writeWorkerFile(directory, "bootstrap.json", bootstrap);
		const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("PI_DESK_")));
		// Pi's documentation through runtime/current, so codemode's description and the prompt read the same in every version.
		try {
			const pin = runtimePin(settings.runtimeDirectory), pi = piPackageDir();
			if (pin && pi) { pointStableRuntime(pin); environment.PI_PACKAGE_DIR = stablePath(pin, realpathSync(pi)); }
		} catch { /* The version's own path, as before. */ }
		const child = spawn(ownNode(dirname(dirname(directory)), "pi-desk"), ["--report-on-fatalerror", "--report-uncaught-exception",
			"--report-exclude-env", "--report-exclude-network", `--report-filename=${join(directory, "failure.json")}`,
			settings.module ?? fileURLToPath(new URL("./worker.js", import.meta.url)), directory], {
			cwd: options.cwd, detached: true, windowsHide: true, stdio: "ignore",
			// Conversations here are paced by a person, so pauses often outlast a 5-minute prompt cache and the
			// whole context is written again; a 1-hour cache costs more per write but avoids most of those.
			env: { PI_CACHE_RETENTION: "long", ...environment, PI_DESK_DATA_DIR: dirname(dirname(directory)),
				...(options.agentDir ? { PI_CODING_AGENT_DIR: options.agentDir } : {}) },
		});
		let spawnError: Error | undefined;
		child.once("error", error => {
			spawnError = error;
			if (!child.pid) { bootstrap.failed = true; writeWorkerFile(directory, "bootstrap.json", bootstrap); }
		});
		child.unref();
		if (child.pid) { bootstrap.pid = child.pid; bootstrap.started = processStart(child.pid); writeWorkerFile(directory, "bootstrap.json", bootstrap); }
		const until = Date.now() + (settings.timeout ?? 30_000);
		while (Date.now() < until) {
			if (spawnError) throw spawnError;
			if (child.exitCode !== null) throw new WorkerConnectionError(`Worker stopped during launch (${child.exitCode})${launchFailure(directory)}; no retry was made.`);
			const record = readWorkerRecord(directory);
			if (record) {
				if (record.instance !== bootstrap.instance || record.secret !== bootstrap.secret) throw new Error("Worker launch identity changed.");
				const channel = await WorkerChannel.connect(record, receive, disconnected);
				return { channel, bootstrap, record, created: true };
			}
			await delay(25);
		}
		throw new WorkerConnectionError("Worker startup is unconfirmed. Inspect its registry before retrying; the process was not killed.");
	} finally { launch.close(); }
}

/** A running process's command line, or undefined when it can't be read. */
function commandLine(pid: number): string | undefined {
	try {
		if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() || undefined;
		if (process.platform === "win32") return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
			`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim() || undefined;
		return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 10_000 }).trim() || undefined;
	} catch { return undefined; }
}

/**
 * Stops, at the user's request, the worker that holds a conversation without answering, and returns once the
 * conversation is free. Only the process the worker record names is stopped, and only while it is still that worker:
 * the same start time on Linux, the host's Node executable elsewhere, and a command line naming the worker directory.
 * Asked to stop first, it is killed if it hasn't after 10 seconds; a blocked worker can't run its shutdown.
 */
export async function stopUnresponsiveWorker(directory: string): Promise<void> {
	if (vacant(directory)) return;
	const record = readWorkerRecord(directory), bootstrap = readWorkerBootstrap(directory);
	if (!record || bootstrap?.instance !== record.instance) throw new WorkerConnectionError("Desk has no record of the process holding this conversation, so nothing was stopped.");
	const runs = () => !workerGone(directory, record.pid, "worker.json", bootstrap.started) && !!commandLine(record.pid)?.includes(directory);
	let signalled = false;
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (!runs()) break;
		try { process.kill(record.pid, signal); signalled = true; }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
		for (const until = Date.now() + 10_000; Date.now() < until; await delay(100)) if (vacant(directory)) return;
	}
	if (vacant(directory)) return;
	throw new WorkerConnectionError(signalled ? "The earlier process did not stop."
		: "What holds this conversation is not the process Desk recorded for it, so nothing was stopped.");
}

export async function waitWorkerStopped(directory: string, instance: string, timeout = 30_000): Promise<void> {
	const until = Date.now() + timeout;
	while (Date.now() < until) {
		const record = readWorkerRecord(directory), bootstrap = readWorkerBootstrap(directory);
		// A relaunch is refused while the previous worker's process exists, so stopping includes its exit.
		const exiting = bootstrap?.instance === instance && bootstrap.pid !== undefined && !workerGone(directory, bootstrap.pid, "bootstrap.json", bootstrap.started);
		if ((!record || record.instance !== instance) && vacant(directory) && !exiting) return;
		await delay(25);
	}
	throw new WorkerConnectionError("Worker shutdown is still unconfirmed. No process was force-killed.");
}
