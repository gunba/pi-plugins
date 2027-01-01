export const HOME_WORK = "home-work-v1";

/** Something said on a voice call, by Jordan or by the voice that speaks for the agent. */
export interface SpokenLine { who: "jordan" | "voice"; text: string; at: number }
/** A voice call as its browser reports it. told: how many of the lines the agent had been given during it. */
export interface CallRecord { id: string; started: number; ended: number; lines: SpokenLine[]; told: number }
/** files: the names of files Jordan attached. call: what was said on a voice call, which text then names. */
export interface HomeMessage { id: string; role: "user" | "assistant"; text: string; at: number; files?: string[]; state?: "queued" | "running" | "done" | "interrupted";
	call?: Pick<CallRecord, "started" | "lines"> }
/** A watch Home has set: a time watch has `at`; the others watch a command. */
export interface HomeWatch { id: string; title: string; at?: number }
export interface HomeRun { at: number; cost: number; input: number; output: number; cacheRead: number }
/** A conversation Home lists; wakes is when a watch next wakes it. A secondary agent names its conversation as parent. */
export interface HomeWork { id: string; computer?: string; title: string; status: string; detail: string; view?: string; wakes?: number; parent?: string }
/**
 * The dashboard (GET /api/home/app): the page's HTML with its own files inside it, the jobs' data by file name, the
 * pictures that data names, and what the page kept. version names the HTML that Home wrote; problem is why a browser
 * couldn't show it, and html is then the last version that worked. broken lists data files that aren't valid JSON.
 */
export interface HomeApp { revision: string; version: string; html: string; data: Record<string, unknown>; pictures: Record<string, string>; state: Record<string, unknown>; problem?: string; broken?: string[] }
/**
 * page is Jordan's tasks file, which the dashboard shows and he edits there; work is the live work on every computer.
 * activation is the Home conversation's, which uploads to it need.
 */
export interface HomeSnapshot { messages: HomeMessage[]; busy: boolean; error?: string; run?: HomeRun; session?: string; activation?: string;
	work?: HomeWork[]; watches?: HomeWatch[]; page?: string;
	/** The dashboard's revision (HomeApp); a browser fetches it when this changes. */
	app?: string;
	/** Present when Jordan can change the page: what a change must be made over (POST /api/home/page). */
	pageVersion?: string;
	/** Names this snapshot. GET /api/home?known=<revision> answers only { revision, unchanged: true } while it is current. */
	revision?: string; unchanged?: true }
