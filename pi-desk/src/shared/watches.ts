/** A watch as Desk shows it on a computer's page (host watches.ts): one this computer runs, or one its agents run elsewhere. */
export interface WatchSummary {
	/** Desk's id for it, the same on both computers when it runs on another. */
	id: string;
	/** Its name for the agent: w1, w2 and so on. */
	name: string;
	/** The agent it wakes, as this computer names it. */
	agent: string;
	/** The agent's native id (SessionView.agentId), when it is on this computer. */
	session?: string;
	/** The agent's computer, when it is another. */
	home?: string;
	/** The computer running it, when it is another: an agent here asked for it there. */
	runs?: string;
	/** Its label, or what it runs: a command, or a program's first line. */
	title: string;
	/** What the title leaves out: what a labelled watch runs, how often, and when it wakes the agent; may be empty. */
	detail: string;
	/** new: not started yet, or not yet confirmed by the computer running it. ended: only in WatchRecord. */
	state: "new" | "running" | "stopping" | "ended";
	created: number;
	/** A time watch's time, which the app shows in its own time zone. */
	at?: number;
	/** What else wakes its agent, to follow "Wakes": "when it finishes"; absent for a time watch. */
	condition?: string;
	/** How often it checks, in seconds, when it runs again and again. */
	every?: number;
	/** When it ends and wakes its agent whatever it has found by then. */
	expires?: number;
	/** A `bash` command that outlived its call's wait, followed to its end. */
	background?: true;
	/**
	 * How often it has triggered (what it waited for happened, so it woke its agent) and when last. `times` is absent
	 * for a watch that started before Desk counted them, all of it for a background command and on an older Desk.
	 */
	triggered?: { times?: number; last?: number };
	/** Its latest news isn't in its agent's conversation yet. */
	unread?: true;
}

/** A watch with what its triggers showed, read when the page lists watches (GET /api/watches/history); also one that has ended. */
export interface WatchRecord extends WatchSummary {
	/** The latest triggers, newest first; `status` says what happened and is empty when only the time is known. */
	triggers: { at: number; status: string; output?: string }[];
	/** What a re-run command or program shows, and since when. */
	reading?: { at: number; output: string };
	/** When it ended and why; no reason when it ended by triggering. */
	ended?: { at: number; reason?: string };
}
