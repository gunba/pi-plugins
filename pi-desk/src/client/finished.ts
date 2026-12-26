import { useEffect, useRef } from "react";
import { api } from "./connection.ts";
import { lastUse, onUse } from "./presence.ts";
import { unseen } from "../shared/attention.ts";
import type { SessionView } from "../shared/protocol.ts";

/** Use this recent, with the conversation open and on screen, counts as looking at it. */
const LOOKING = 2 * 60_000;
/** A conversation in use is told again after this long. */
const DAY = 24 * 60 * 60_000;

/**
 * Tells a conversation's computer when the user looks at it: it is open and on screen, and Desk was used in the last two
 * minutes or is used again. A window left open while the user is away doesn't count. Told after it finished, which clears
 * its mark, and otherwise once a day, so that a conversation they only read stays in the sidebar (host sleep.ts unused).
 */
export function useSeen(session: SessionView | undefined): void {
	const told = useRef("");
	const key = session?.key, seen = session?.seen ?? 0;
	const mark = session && unseen(session) ? `${key}:${session.finished}` : session && Date.now() - seen > DAY ? `${key}:after ${seen}` : undefined;
	useEffect(() => {
		if (!key || !mark) return;
		const look = () => {
			if (told.current === mark || document.visibilityState !== "visible" || Date.now() - lastUse() > LOOKING) return;
			told.current = mark;
			void api(`/sessions/${key}/seen`, {}).catch(() => { told.current = ""; });
		};
		look();
		const stop = onUse(look);
		document.addEventListener("visibilitychange", look);
		return () => { stop(); document.removeEventListener("visibilitychange", look); };
	}, [key, mark]);
}

/** How many conversations finished since anyone looked, on the installed app's icon where the platform shows badges. */
export function useFinishedBadge(sessions: readonly SessionView[] | undefined): void {
	// Closed by the user, it is no longer listed as finished; put to sleep by Desk (kept), it still is.
	const count = sessions?.filter(view => unseen(view) && (view.state !== "closed" || view.kept)).length ?? 0;
	useEffect(() => {
		if (!("setAppBadge" in navigator)) return;
		void (count ? navigator.setAppBadge(count) : navigator.clearAppBadge()).catch(() => {});
	}, [count]);
}
