import { mkdirSync, watch, type FSWatcher } from "node:fs";
import { address, answers, dashboardFolders, dashboards, ending, launchDashboard, removeDashboard, running, startDashboard, stopDashboard, trimLog } from "../../../pi-dashboards/store.ts";
import type { DashboardAnswer, DashboardRequest, DashboardView } from "../shared/dashboards.ts";
import { requestDashboard } from "./dashboard-request.ts";

/** One that ends by itself is started again at once, then after this long, and twice as long each time, up to this many starts in a row. */
const WAIT_MS = 2_000, STARTS = 5;
/** A start that lasted this long worked: the count begins again. */
const LASTED_MS = 60_000;
/** How often a dashboard that is starting is asked for its page. */
const ASK_MS = 250;
const ACTIONS = { start: startDashboard, stop: stopDashboard, remove: removeDashboard };
export type DashboardAction = keyof typeof ACTIONS;
export const isDashboardAction = (value: string): value is DashboardAction => Object.hasOwn(ACTIONS, value);

/**
 * Keeps this computer's dashboards running (pi-dashboards/store.ts) and lists them for the app. Agents change their
 * files from their own processes, so the folders are watched. A dashboard is not Desk's child: it runs on while Desk
 * restarts or updates.
 */
export class Dashboards {
	list: DashboardView[] = [];
	private readonly agentDir: string;
	private readonly changed: () => void;
	private readonly watchers: FSWatcher[] = [];
	/** Starts in a row that didn't last, and when the next may come, by key. */
	private readonly starts = new Map<string, { count: number; next: number }>();
	/** The start (Run.at) whose page has answered, by key. */
	private readonly answered = new Map<string, number>();
	private timer?: NodeJS.Timeout;
	private looking = false;
	private again = false;
	private closed = false;

	constructor(agentDir: string, changed: () => void) {
		this.agentDir = agentDir;
		this.changed = changed;
	}

	start(): void {
		for (const folder of dashboardFolders(this.agentDir)) {
			mkdirSync(folder, { recursive: true });
			const watcher = watch(folder, (_change, file) => { if (!file || !file.startsWith(".") && !file.endsWith(".log")) this.look(); });
			watcher.on("error", error => console.error(`Desk no longer notices changes to dashboards at once: ${error.message}`));
			this.watchers.push(watcher);
		}
		this.look();
	}

	/** Reads the files, starts what should run and doesn't, and tells the app what changed. Called again meanwhile, it does so once more. */
	look(): void {
		this.again = true;
		if (this.looking || this.closed) return;
		this.looking = true;
		void (async () => {
			while (this.again && !this.closed) { this.again = false; await this.pass(); }
		})().catch(error => console.error("Desk couldn't look after its dashboards:", error instanceof Error ? error.message : String(error)))
			.finally(() => { this.looking = false; });
	}

	private async pass(): Promise<void> {
		clearTimeout(this.timer);
		let wait = Infinity;
		const list: DashboardView[] = [];
		for (const { key, name, about, session, on, port, path } of dashboards(this.agentDir)) {
			let run = running(this.agentDir, key);
			if (!run && on) {
				const { count, next } = this.starts.get(key) ?? { count: 0, next: 0 };
				if (count < STARTS && Date.now() >= next) {
					this.starts.set(key, { count: count + 1, next: Date.now() + WAIT_MS * 2 ** count });
					// Why it couldn't start is kept with its files, for ending().
					await launchDashboard(this.agentDir, key).catch(() => {});
					run = running(this.agentDir, key);
				}
				if (!run && count < STARTS) wait = Math.min(wait, Math.max(0, this.starts.get(key)!.next - Date.now()));
			}
			if (run && this.answered.get(key) !== run.at) {
				if (await answers(port)) this.answered.set(key, run.at);
				else wait = Math.min(wait, ASK_MS);
			}
			if (run && Date.now() - run.at > LASTED_MS) this.starts.delete(key);
			trimLog(this.agentDir, key);
			list.push({ key, name, ...(about ? { about } : {}), url: address({ port, path }), ...(session ? { agent: session } : {}),
				...run ? { state: this.answered.get(key) === run.at ? "running" as const : "starting" as const, since: run.at }
					: on ? { state: "failed" as const, error: ending(this.agentDir, key) } : { state: "stopped" as const } });
		}
		if (this.closed) return;
		const before = JSON.stringify(this.list);
		this.list = list;
		if (JSON.stringify(list) !== before) this.changed();
		if (wait < Infinity) { this.timer = setTimeout(() => this.look(), wait); this.timer.unref(); }
	}

	/** Does what the user pressed. A start settles before the page answers; the list says when it does. */
	async act(key: string, action: DashboardAction): Promise<void> {
		this.starts.delete(key);
		try { await ACTIONS[action](this.agentDir, key); }
		finally { this.look(); }
	}

	/** Answers a dashboard's page open on another device; only for one listed here that runs. */
	async request(key: string, request: DashboardRequest): Promise<DashboardAnswer> {
		const item = this.list.find(item => item.key === key);
		if (item?.state !== "running") throw new Error("This dashboard isn't running.");
		return requestDashboard(Number(new URL(item.url).port), request);
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.timer);
		for (const watcher of this.watchers) watcher.close();
	}
}
