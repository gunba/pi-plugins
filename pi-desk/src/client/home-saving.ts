import { useEffect, useMemo, useRef, useState } from "react";

/** Saves the whole tasks file over the version it was changed from, and resolves to the new version. */
export type SavePage = (text: string, version: string) => Promise<string | undefined>;

/**
 * Jordan's changes to his tasks file, one save at a time. A change shows at once (lines) and is saved over the version the
 * save before it made; one that can't be saved, as Home changed the file at the same moment or Desk couldn't be reached,
 * rejects, and the file shows again as it is.
 */
export function useLines(page: string, version: string | undefined, save: SavePage | undefined) {
	const [pending, setPending] = useState<string[]>();
	const shown = useMemo(() => pending?.join("\n") ?? page, [pending, page]), lines = useMemo(() => shown.split("\n"), [shown]);
	// What handlers need between renders: the lines shown, as soon as they change.
	const latest = useRef({ page, lines, version, save });
	latest.current = { page, lines, version, save };
	/**
	 * The lines still to save and who waits for them. saved is the version the last save made, and behind the versions it
	 * saved over: the page as rendered can still be one of those for a moment, so the pending lines stay shown and the
	 * next save goes over saved until the page has caught up.
	 */
	const queue = useRef<{ running: boolean; next?: string[]; waiting: ((saved: boolean) => void)[]; saved?: string; behind: Set<string> }>({ running: false, waiting: [], behind: new Set() });
	/** Shows the page as rendered again once it has caught up with the saves, or moved past them. */
	const caughtUp = () => {
		const q = queue.current;
		if (q.running || q.next || q.behind.has(latest.current.version ?? "")) return;
		q.saved = undefined; q.behind.clear();
		setPending(undefined);
	};
	const drain = async () => {
		const q = queue.current;
		q.running = true;
		let base = q.saved !== undefined && q.behind.has(latest.current.version ?? "") ? q.saved : latest.current.version;
		while (q.next) {
			const next = q.next, waiting = q.waiting.splice(0), write = latest.current.save, over = base;
			q.next = undefined;
			let saved = false;
			try { if (write && over) { base = await write(next.join("\n"), over); saved = true; } } catch { /* home.tsx shows the error. */ }
			if (!saved || !base) {
				const later = q.waiting.splice(0);
				q.next = undefined; q.running = false; q.saved = undefined; q.behind.clear();
				latest.current.lines = latest.current.page.split("\n");
				setPending(undefined);
				for (const done of waiting) done(saved);
				for (const done of later) done(false);
				return;
			}
			// Versions name contents, so a save that puts back an earlier text makes a version it saved over current again.
			q.behind.add(over!); q.behind.delete(base); q.saved = base;
			for (const done of waiting) done(true);
		}
		q.running = false;
		caughtUp();
	};
	useEffect(caughtUp, [version]);
	/** Shows new lines at once and saves them after the changes before them; resolves to whether they were saved. */
	const apply = (next: string[]) => new Promise<boolean>(resolve => {
		const q = queue.current;
		latest.current.lines = next; setPending(next);
		q.next = next; q.waiting.push(resolve);
		if (!q.running) void drain();
	});
	return { lines, apply, current: () => latest.current.lines };
}
