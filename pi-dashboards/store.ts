import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { hostname, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import { groupKey } from "../pi-agents/groups.ts";
import { alive, errorText, launchRunner, runnerFolder, shellFor, sizeOf, stopTree, type WatchSpec } from "../pi-watch/common.ts";

/**
 * Dashboards are pages that agents serve on this computer for the user to look at, such as a benchmark's results. Each
 * is a command and the port of 127.0.0.1 it serves on.
 *
 * <agent folder>/dashboards has a file for each, <key>.json: what its agent gave, and whether it should run. What
 * belongs to its process is in dashboards/run: <key>.run names the process, and the process that runs watched commands
 * (pi-watch/runner.mjs) runs this one too and writes its output to <key>.log and how it ended to <key>.exit. Desk and
 * the agents' tool (index.ts) both work on these files. Either can start or stop a dashboard, and it runs on without them.
 */
export interface Dashboard {
	/** Names its files: its name in small letters, digits and dashes. */
	key: string;
	name: string;
	/** What it shows, in a sentence. */
	about?: string;
	command: string;
	cwd: string;
	port: number;
	/** The page to open, when it isn't the first one. */
	path?: string;
	/** The conversation that last set it up. */
	session?: string;
	/** It should run: Desk starts it again when it ends by itself or the computer restarts. */
	on: boolean;
}
/** A dashboard's process. Without `pid`, someone is starting it. */
export interface Run {
	at: number;
	boot?: string;
	/** Leads the process group of the command, except on Windows. */
	pid?: number;
}

/** A start that hasn't named its process by then was cut off. */
const STARTING_MS = 30_000;
/** How long a start waits for the page to answer, and a stop for the process to end by itself. */
const SERVING_MS = 20_000, ENDING_MS = 5_000;
/** A log longer than this is emptied, so that one written for months doesn't fill the disk. */
const LOG_BYTES = 5_000_000;

const folder = (agentDir: string) => join(agentDir, "dashboards");
const runs = (agentDir: string) => join(folder(agentDir), "run");
/** The folders whose files say what dashboards there are and which run. */
export const dashboardFolders = (agentDir: string): string[] => [folder(agentDir), runs(agentDir)];
const definition = (agentDir: string, key: string) => join(folder(agentDir), `${key}.json`);
const processFile = (agentDir: string, key: string, kind: "run" | "log" | "exit") => join(runs(agentDir), `${key}.${kind}`);
export const logFile = (agentDir: string, key: string): string => processFile(agentDir, key, "log");
/** Its picture, which Desk draws (pi-desk/src/host/pictures.ts). */
export const dashboardIconFile = (agentDir: string, key: string): string => join(folder(agentDir), `${key}.jpg`);
export const address = ({ port, path }: Pick<Dashboard, "port" | "path">): string => `http://127.0.0.1:${port}/${(path ?? "").replace(/^\/+/, "")}`;

function read<T>(file: string): T | undefined {
	try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return undefined; }
}
function write(file: string, value: unknown): void {
	const temporary = join(dirname(file), `.${basename(file)}.new`);
	writeFileSync(temporary, `${JSON.stringify(value, undefined, "\t")}\n`, { mode: 0o600 });
	renameSync(temporary, file);
}
/** Makes a change that no other process may make at the same time: Desk and an agent often act on the same news. */
async function locked<T>(agentDir: string, change: () => T): Promise<T> {
	mkdirSync(runs(agentDir), { recursive: true });
	const release = await lockfile.lock(folder(agentDir), { realpath: false, lockfilePath: join(folder(agentDir), ".lock"), stale: 10_000,
		retries: { retries: 50, minTimeout: 20, maxTimeout: 200 } });
	try { return change(); } finally { await release(); }
}
async function until(condition: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
	for (const end = Date.now() + ms; ;) {
		if (await condition()) return true;
		if (Date.now() >= end) return false;
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}

/** This computer's dashboards, by name. */
export function dashboards(agentDir: string): Dashboard[] {
	let files: string[];
	try { files = readdirSync(folder(agentDir)); } catch { return []; }
	return files.filter(file => file.endsWith(".json") && !file.startsWith(".")).flatMap(file => {
		const saved = read<Omit<Dashboard, "key">>(join(folder(agentDir), file));
		return saved ? [{ ...saved, key: file.slice(0, -".json".length) }] : [];
	}).sort((a, b) => a.name.localeCompare(b.name));
}
/** The dashboard of this name or key. Throws, naming those there are, when there is none. */
export function findDashboard(agentDir: string, name: string): Dashboard {
	const all = dashboards(agentDir), found = all.find(item => item.key === groupKey(name));
	if (!found) throw Error(`There is no dashboard ${JSON.stringify(name)} on this computer. ${all.length ? `There are: ${all.map(item => item.name).join(", ")}.` : "There are none yet."}`);
	return found;
}

/**
 * Adds a dashboard, which runs in `cwd` unless the change names a folder, or changes the one of this name, whose other
 * fields stay. Starting it is up to the caller; one that runs goes on as it was until then.
 */
export async function saveDashboard(agentDir: string, change: { name: string } & Partial<Omit<Dashboard, "key" | "on">>, cwd: string): Promise<Dashboard> {
	return locked(agentDir, () => {
		const key = groupKey(change.name), all = dashboards(agentDir);
		if (!key) throw Error("A dashboard's name needs a letter or a number.");
		const given = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
		const { key: _key, ...next } = { on: false, cwd, ...all.find(item => item.key === key), ...given } as Dashboard;
		if (!next.command?.trim() || !next.port) throw Error("A new dashboard needs the command that serves it and the port it serves on.");
		const other = all.find(item => item.key !== key && item.port === next.port);
		if (other) throw Error(`Port ${next.port} belongs to ${other.name}. Ports of dashboards here: ${all.map(item => item.port).sort((a, b) => a - b).join(", ")}.`);
		write(definition(agentDir, key), next);
		return { ...next, key };
	});
}
async function setOn(agentDir: string, key: string, on: boolean): Promise<void> {
	await locked(agentDir, () => {
		const { key: _key, ...saved } = findDashboard(agentDir, key);
		if (saved.on !== on) write(definition(agentDir, key), { ...saved, on });
	});
}

/** Tells one start of the computer from another. Only Linux says. */
const BOOT = (() => { try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { return undefined; } })();
/** A dashboard's last start, unless the computer has restarted since: its process ID may then be another program's. */
function lastRun(agentDir: string, key: string): Run | undefined {
	const run = read<Run>(processFile(agentDir, key, "run"));
	return run && (BOOT ? run.boot === BOOT : run.at > Date.now() - uptime() * 1000) ? run : undefined;
}
/** A dashboard's process, or undefined when it has none or that has ended. */
export function running(agentDir: string, key: string): Run | undefined {
	const run = lastRun(agentDir, key);
	if (!run || run.pid === undefined) return run && Date.now() - run.at < STARTING_MS ? run : undefined;
	return !existsSync(processFile(agentDir, key, "exit")) && alive(run.pid) ? run : undefined;
}
/**
 * The process of a dashboard's last start while anything of it is alive. A server can outlive the shell that ran it, and
 * holds the port. Once the command has ended, a living process with its ID is another program's; without one, what lives
 * in its group is its own.
 */
function remains(agentDir: string, key: string): number | undefined {
	const pid = lastRun(agentDir, key)?.pid, ended = existsSync(processFile(agentDir, key, "exit"));
	if (pid === undefined || ended && (process.platform === "win32" || alive(pid))) return undefined;
	return alive(process.platform === "win32" ? pid : -pid) ? pid : undefined;
}
/** Ends a process and everything it started: they are asked to end, then made to. */
async function endAll(pid: number): Promise<void> {
	const group = process.platform === "win32" ? pid : -pid, gone = () => !alive(group);
	const signal = (name: "SIGTERM" | "SIGKILL") => {
		if (process.platform === "win32") stopTree(pid);
		else try { process.kill(group, name); } catch { /* It has just ended. */ }
	};
	signal("SIGTERM");
	if (!await until(gone, ENDING_MS)) { signal("SIGKILL"); await until(gone, ENDING_MS); }
}
/** Whether a program accepts connections on this port of 127.0.0.1. */
export const answers = (port: number): Promise<boolean> => new Promise(resolve => {
	const socket = connect({ host: "127.0.0.1", port });
	const done = (open: boolean) => { socket.destroy(); resolve(open); };
	socket.setTimeout(2_000, () => done(false)).once("connect", () => done(true)).once("error", () => done(false));
});
/** Why a dashboard that should run doesn't: how it ended, with the last of its output. */
export function ending(agentDir: string, key: string): string {
	const how = read<{ code?: number | null; signal?: string | null; error?: string }>(processFile(agentDir, key, "exit"));
	if (how?.error) return how.error;
	let output = "";
	try { output = readFileSync(logFile(agentDir, key), "utf8").trim().slice(-2_000); } catch { /* It never started. */ }
	return [how?.signal ? `It was ended by ${how.signal}.` : typeof how?.code === "number" ? `It ended with exit code ${how.code}.` : "It ended.", output].filter(Boolean).join("\n");
}

/** The command isn't part of the conversation, or of Desk, that starts it. */
const environment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PI_/i.test(name)));

/**
 * Starts the command of a dashboard that is on, unless it runs or someone else is starting it. Settles once the command has started,
 * which is before its page answers. Throws why it couldn't, and leaves that for ending() too.
 */
export async function launchDashboard(agentDir: string, key: string): Promise<void> {
	const run: Run = { at: Date.now(), ...(BOOT ? { boot: BOOT } : {}) }, runFile = processFile(agentDir, key, "run");
	const claimed = await locked(agentDir, () => {
		const dashboard = findDashboard(agentDir, key), left = remains(agentDir, key);
		if (!dashboard.on || running(agentDir, key)) return undefined;
		write(runFile, run);
		return { ...dashboard, left };
	});
	if (!claimed) return;
	try {
		const { command, cwd, port, left } = claimed;
		if (left !== undefined) await endAll(left);
		if (!existsSync(cwd)) throw Error(`Its folder is gone: ${cwd}`);
		if (await answers(port)) throw Error(`Another program is using port ${port}.`);
		const spec: WatchSpec = { id: key, mode: "output", command, cwd, created: run.at, computer: hostname() };
		await launchRunner(spec, runs(agentDir), shellFor(cwd, agentDir, false), { runners: runnerFolder(agentDir), env: environment(), normal: true });
		write(runFile, { ...run, pid: spec.child ?? spec.pid });
	} catch (error) {
		write(processFile(agentDir, key, "exit"), { error: errorText(error) });
		rmSync(runFile, { force: true });
		throw error;
	}
}
/** Waits until a started dashboard's page answers. Throws when it ended first, or doesn't answer in time. */
export async function serving(agentDir: string, key: string): Promise<void> {
	const { port } = findDashboard(agentDir, key);
	let ended = false;
	const up = await until(async () => await answers(port) || (ended = !running(agentDir, key)), SERVING_MS);
	if (ended) throw Error(ending(agentDir, key));
	if (!up) throw Error(`It runs, but nothing answers on 127.0.0.1:${port} after ${SERVING_MS / 1000} seconds. Its output: ${logFile(agentDir, key)}`);
}
/** The header with which a page's server keeps Desk from showing it in its frame, if it sends one. */
export async function frameRefusal(page: Pick<Dashboard, "port" | "path">): Promise<string | undefined> {
	let headers: Headers;
	try {
		const response = await fetch(address(page), { signal: AbortSignal.timeout(5_000) });
		({ headers } = response);
		await response.body?.cancel();
	} catch { return undefined; }
	const ancestors = /frame-ancestors[^;]*/i.exec(headers.get("content-security-policy") ?? "")?.[0].trim();
	// With frame-ancestors, browsers ignore X-Frame-Options. One that names another site is taken to name Desk's.
	if (ancestors) return /^frame-ancestors(\s+'(none|self)')*$/i.test(ancestors) ? `Content-Security-Policy: ${ancestors}` : undefined;
	const options = headers.get("x-frame-options");
	return options ? `X-Frame-Options: ${options}` : undefined;
}

/** Starts a dashboard, or starts it again when it runs, and keeps it on. Settles as launchDashboard does. */
export async function startDashboard(agentDir: string, key: string): Promise<void> {
	// Off until what ran before has ended: Desk starts one that is on as soon as it doesn't run.
	await stopDashboard(agentDir, key);
	await setOn(agentDir, key, true);
	await launchDashboard(agentDir, key);
}
export async function stopDashboard(agentDir: string, key: string): Promise<void> {
	await setOn(agentDir, key, false);
	const at = lastRun(agentDir, key)?.at;
	if (at === undefined) return;
	await until(() => { const run = running(agentDir, key); return !run || run.pid !== undefined; }, STARTING_MS);
	const pid = remains(agentDir, key);
	if (pid !== undefined) {
		await endAll(pid);
		// The runner writes how it ended just after. Written once the next start is under way, it would read as that one's end.
		await until(() => existsSync(processFile(agentDir, key, "exit")), 1_000);
	}
	// Someone else may have started it again meanwhile.
	await locked(agentDir, () => { if (lastRun(agentDir, key)?.at === at) rmSync(processFile(agentDir, key, "run"), { force: true }); });
}
/** Stops a dashboard and takes it off the list. The files it serves stay. */
export async function removeDashboard(agentDir: string, key: string): Promise<void> {
	await stopDashboard(agentDir, key);
	await locked(agentDir, () => { for (const file of [definition(agentDir, key), dashboardIconFile(agentDir, key), logFile(agentDir, key), processFile(agentDir, key, "exit")]) rmSync(file, { force: true }); });
}
/** Empties a log that has grown too long. Not on Windows, where the command would write on from its old position. */
export function trimLog(agentDir: string, key: string): void {
	const log = logFile(agentDir, key);
	if (process.platform !== "win32" && sizeOf(log) > LOG_BYTES) truncateSync(log);
}
