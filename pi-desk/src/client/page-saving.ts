import { changedState, type PageState } from "../shared/pages.ts";

const SAVE_AFTER_MS = 300, RETRY_MS = 10_000;

/**
 * What one page has kept, for every view of it in this window: the Work pane and the expanded view can show it at once.
 * Changes show in the other views at once and are saved together shortly after; ones that could not be saved are tried
 * again until they are.
 */
export class PageSaving {
	state: Record<string, unknown> = {};
	sent?: PageState["sent"];
	/** Why the last save failed, until one succeeds. */
	error = "";
	private unsaved: Record<string, unknown> = {};
	/** Changes on their way to the computer. */
	private sending: Record<string, unknown> = {};
	private views = new Map<object, () => void>();
	private timer?: ReturnType<typeof setTimeout>;
	private busy = false;
	/** Set by each view as it opens: a page's address names the message that shows it, and the newest view's is the freshest. */
	request: (body?: { changes: Record<string, unknown>; sent?: string }) => Promise<PageState>;
	constructor(request: PageSaving["request"]) { this.request = request; }

	/** Calls changed whenever something other than this view changed what the page kept; returns what stops it. */
	view(view: object, changed: () => void): () => void {
		this.views.set(view, changed);
		return () => { this.views.delete(view); void this.flush(); };
	}
	/** Reads what is saved, which another device may have changed. */
	async load(): Promise<void> { this.take(await this.request()); }
	change(changes: Record<string, unknown>, by: object): void {
		this.state = changedState(this.state, changes);
		this.unsaved = { ...this.unsaved, ...changes };
		this.tell(by);
		clearTimeout(this.timer); this.timer = setTimeout(() => void this.flush(), SAVE_AFTER_MS);
	}
	/** Records the answer Jordan just sent. */
	async answered(text: string): Promise<void> {
		this.sent = { text, at: Date.now() }; this.tell();
		this.take(await this.request({ changes: {}, sent: text }));
	}
	async flush(): Promise<void> {
		clearTimeout(this.timer);
		if (this.busy || !Object.keys(this.unsaved).length) return;
		const changes = this.sending = this.unsaved, failed = this.error;
		this.busy = true; this.unsaved = {}; this.error = "";
		try { this.take(await this.request({ changes })); }
		catch (error) {
			this.unsaved = { ...changes, ...this.unsaved };
			this.error = error instanceof Error ? error.message : String(error);
		} finally { this.busy = false; this.sending = {}; }
		if (this.error !== failed) this.tell();
		if (Object.keys(this.unsaved).length) this.timer = setTimeout(() => void this.flush(), this.error ? RETRY_MS : SAVE_AFTER_MS);
	}
	/** What the computer has, under the changes it may not have yet. The state stays the same object while nothing in it differs. */
	private take(saved: PageState): void {
		const state = changedState(saved.state, { ...this.sending, ...this.unsaved }), keys = Object.keys(state);
		const same = keys.length === Object.keys(this.state).length && keys.every(key => JSON.stringify(state[key]) === JSON.stringify(this.state[key]));
		if (!same) this.state = state;
		const answered = this.sent?.at !== saved.sent?.at;
		this.sent = saved.sent;
		if (!same || answered) this.tell();
	}
	private tell(except?: object): void { for (const [view, changed] of [...this.views]) if (view !== except) changed(); }
}
