/** A page that an agent serves on a computer, as Desk lists it (host dashboards.ts). */
export interface DashboardView {
	key: string;
	name: string;
	/** What it shows, in a sentence. */
	about?: string;
	/** On 127.0.0.1: a browser on that computer opens it, and elsewhere Desk passes its requests on (host dashboard-frame.ts). */
	url: string;
	/** starting: its page doesn't answer yet. failed: it should run, but keeps ending or can't start. */
	state: "starting" | "running" | "stopped" | "failed";
	/** When its process started: a page opened before then is out of date. */
	since?: number;
	/** Why it failed, with the last of its output. */
	error?: string;
	/** The conversation that last set it up, by its agent's ID on that computer. */
	agent?: string;
}
/** A request of a dashboard's page on another device, for the dashboard's own server; bodies are base64. */
export interface DashboardRequest { method: string; path: string; headers: Record<string, string>; body?: string }
export interface DashboardAnswer { status: number; headers: Record<string, string>; body: string }
