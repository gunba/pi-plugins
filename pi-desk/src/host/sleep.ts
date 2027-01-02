import { existsSync, statSync } from "node:fs";
import { uptime } from "node:os";
import type { SessionView } from "../shared/protocol.ts";
import type { UiDetails, UiQuestion } from "../../../pi-ui/index.ts";
import { deskKeeps, openQuestions, workBlockers } from "../shared/attention.ts";

/**
 * Conversations that sleep: closed and kept in the sidebar with no process running, reopened when one of their watches
 * has news, and closed again once the turn that news started is done. The watches' commands run detached and write
 * the files their views name (UiView.wakeFiles); a change to one of those files is the news.
 */

/** A file's size and modification time, or "missing". */
function stamp(path: string): string {
	try { const stat = statSync(path); return `${stat.size}:${Math.round(stat.mtimeMs)}`; } catch { return "missing"; }
}
/** When the computer started, to the second or so. */
const boot = () => Date.now() - uptime() * 1000;

/** What a conversation closing now, kept, has to be woken by; undefined when its views name no files. */
export function asleep(ui: SessionView["ui"]): SessionView["asleep"] {
	const files = [...new Set(ui?.views.flatMap(view => view.wakeFiles ?? []) ?? [])];
	return files.length ? { files: files.map(path => ({ path, stamp: stamp(path) })), boot: boot() } : undefined;
}

/** What a conversation closing now, kept, waits on, for the user to read while it sleeps: the items of the views that wake it. */
export function waiting(ui: SessionView["ui"]): SessionView["waiting"] {
	const items = (ui?.views ?? []).filter(view => view.wakes || view.watching || view.wakeFiles?.length)
		.flatMap(view => (view.data as UiDetails | null)?.items ?? []).slice(0, 8)
		.map(item => {
			const detail = [item.subtitle, item.status?.replace(/^./, first => first.toLowerCase())].filter(Boolean).join(" · ");
			return { title: item.title.slice(0, 200), ...(detail ? { detail: detail.slice(0, 400) } : {}) };
		});
	return items.length ? items : undefined;
}

/**
 * The questions Desk keeps for a conversation whose process is ending: those its agent asked without waiting
 * (deskKeeps), which its owner asks again under the same key when the conversation restarts, and answers given to the
 * questions it kept, until the agent has them. `ran`: the process got as far as running, so it asked again whatever it
 * was going to, and answers it didn't take are dropped. Without `ui`, nothing is known of its questions, so the kept
 * ones stay.
 */
export function keptQuestions(kept: SessionView["questions"], ui: SessionView["ui"], ran: boolean): SessionView["questions"] {
	if (!ui) return kept;
	const answered = ran ? [] : (kept ?? []).filter(item => item.answer !== undefined);
	const asked = (ui.interactions ?? []).filter(item => deskKeeps(item) && !answered.some(other => other.form.key === (item.form as UiQuestion).key))
		.map(item => ({ id: item.id, form: item.form as UiQuestion, ...(item.asked ? { asked: item.asked } : {}) }));
	return answered.length || asked.length ? [...answered, ...asked] : undefined;
}

/** A sleeping conversation has news when a file changed, or when the computer restarted, which stopped its commands. */
export function hasNews(record: NonNullable<SessionView["asleep"]>): boolean {
	return Math.abs(boot() - record.boot) > 120_000 || record.files.some(file => stamp(file.path) !== file.stamp);
}

/** How long a conversation that may sleep stays open once idle, so its user can carry on if they are there. */
export const SLEEP_AFTER_MS = 120_000;
/**
 * How long a conversation that only waits on watches Desk runs for it stays open once idle, before it sleeps until one
 * has news: long enough not to close one its user is still talking to.
 */
export const WAITING_SLEEP_AFTER_MS = 15 * 60_000;

/**
 * Whether a running conversation is at rest: idle, with nothing it waits on from the user (questions, messages not yet
 * delivered, an operation) and no agents of its own working. Questions Desk keeps while it sleeps (deskKeeps) don't
 * count.
 */
export function atRest(view: SessionView, pendingInputs: number): boolean {
	return view.state === "ready" && view.snapshot?.activity === "idle" && !view.reconnecting && !view.updating && !pendingInputs
		&& !view.controls?.some(control => control.state === "running")
		&& !view.ui?.interactions?.some(item => !item.settings && !deskKeeps(item))
		&& !!view.ui?.views && !workBlockers(view.snapshot.queue, view.ui.views).length;
}

/** How long a conversation the user leaves alone stays in the sidebar. */
const UNUSED_AFTER_MS = 14 * 24 * 60 * 60_000;
/**
 * Whether a conversation leaves the sidebar by itself: for two weeks the user hasn't written in it or had it open, and it
 * has finished nothing for them. What agents do in it doesn't count, but when one of their messages brings it back to the
 * sidebar, the two weeks start again. One that is pinned, asks something, or waits for a watch or a time stays: leaving
 * would end that.
 */
export function unused(view: SessionView, now = Date.now()): boolean {
	// Its kept questions include answered ones whose answer the agent doesn't have yet.
	if (view.home || view.pinned || view.wakes || view.watching || view.asleep || openQuestions(view).length || view.questions?.length) return false;
	// Its messages are still to be counted (server.ts countAllWritten), so when the last was isn't known.
	if (view.file && view.written?.last === undefined && existsSync(view.file)) return false;
	return now - Math.max(view.created, view.listed ?? 0, view.written?.last ?? 0, view.seen ?? 0, view.finished ?? 0) > UNUSED_AFTER_MS;
}
