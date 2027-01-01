import { useEffect, useState } from "react";
import type { WatchSummary } from "../shared/watches.ts";
import type { SessionView } from "../shared/protocol.ts";
import { everyLabel, sessionActivity, showsWake, wakeLabel } from "./activity.ts";
import { Icon } from "./icons.tsx";
import { localDateTime } from "./local-format.ts";
import { useMedia } from "./surfaces.tsx";

const SHOWN = 3;
/** On a phone: whether he left the wakes unfolded, in whichever conversation. */
const UNFOLDED = "pi-desk:wakes-unfolded";
/** "40 s", "12 min", "3 h 5 min", "2 days 4 h". */
export function timeLeft(ms: number): string {
	const seconds = Math.max(0, Math.ceil(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.round(seconds / 60), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
	if (hours < 1) return `${minutes} min`;
	if (days < 1) return `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
	return `${days} day${days === 1 ? "" : "s"}${hours % 24 ? ` ${hours % 24} h` : ""}`;
}
interface Wake { id: string; at?: number; condition?: string; title?: string; every?: number; expires?: number; runs?: string }

/** What wakes this conversation: its watches as its computer's Desk lists them, or, from an older Desk, only when or that they do. */
function wakesOf(session: SessionView, watches: readonly WatchSummary[] | undefined): Wake[] {
	const agent = session.agentId ?? session.snapshot?.id;
	const mine = (watches ?? []).filter(watch => watch.session !== undefined && watch.session === agent && (watch.state === "new" || watch.state === "running"));
	const wakes: Wake[] = mine.length ? mine.map(watch => ({ ...watch, title: watch.title === "Wake-up" ? undefined : watch.title }))
		: [...session.wakes ? [{ id: "time", at: session.wakes }] : [], ...session.watching ? [{ id: "watch", condition: "when a watch has news", every: session.watchEvery }] : []];
	return wakes.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
}
/** Whether the conversation isn't working and something will wake it. */
export const waitsToWake = (session: SessionView): boolean => showsWake(sessionActivity(session)) && !!(session.wakes || session.watching);

/**
 * What the open conversation waits for: how long until each time that wakes it, and on what condition each of its other
 * watches does. `open` shows its watches, where they can be stopped. On a phone it is one line about the next of them, which
 * unfolds into the list.
 */
export function WakeNotice({ session, watches, open }: { session: SessionView; watches?: readonly WatchSummary[]; open?: () => void }) {
	const wakes = wakesOf(session, watches), next = wakes[0]?.at;
	const [now, setNow] = useState(Date.now);
	const phone = useMedia("(max-width: 760px)"), [unfolded, setUnfolded] = useState(() => localStorage.getItem(UNFOLDED) === "1");
	const fold = (away: boolean) => { setUnfolded(!away); try { localStorage.setItem(UNFOLDED, away ? "0" : "1"); } catch { /* Kept for this visit. */ } };
	// The last minutes count by the second.
	const close = next !== undefined && next - now < 120_000;
	useEffect(() => {
		setNow(Date.now());
		const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()); }, close ? 1000 : 15_000);
		return () => clearInterval(timer);
	}, [close, next]);
	if (!wakes.length) return null;
	const when = (wake: Wake) => wake.at === undefined ? `Wakes ${wake.condition}` : wake.at <= now ? "Waking now" : `Wakes in ${timeLeft(wake.at - now)}`;
	const icon = (wake: Wake) => <Icon name={wake.at === undefined ? "eye" : "clock"} />;
	if (phone && !unfolded) {
		const [first, ...others] = wakes as [Wake, ...Wake[]];
		return <button type="button" className="wake-notice folded" aria-expanded={false} onClick={() => fold(false)}>
			{icon(first)}<strong>{when(first)}</strong><span>{first.title}</span>{others.length > 0 && <small>+{others.length}</small>}<Icon name="chevron" /></button>;
	}
	const rows = wakes.slice(0, SHOWN).map(wake => {
		const more = [wake.at !== undefined && wakeLabel(wake.at, now).replace(/^Wakes /, ""), wake.title, wake.runs && `on ${wake.runs}`,
			wake.every && `checks every ${everyLabel(wake.every)}`, wake.expires && `within ${timeLeft(wake.expires - now)} at the latest`].filter(Boolean).join(" · ");
		return <li key={wake.id} title={[when(wake), more, wake.at !== undefined && localDateTime(wake.at)].filter(Boolean).join("\n")}>
			{icon(wake)}<strong>{when(wake)}</strong><span>{more}</span></li>;
	});
	return <div className="wake-notice" role="status" aria-label="What this conversation waits for">
		<ul>{rows}</ul>
		{phone && <button type="button" className="icon-button wake-fold" aria-expanded aria-label="Show only the next" onClick={() => fold(true)}><Icon name="chevron" /></button>}
		{open && <button type="button" className="quiet-action" onClick={open}>{wakes.length > SHOWN ? `${wakes.length - SHOWN} more` : wakes.length > 1 ? "Watches" : "Watch"} →</button>}
	</div>;
}
