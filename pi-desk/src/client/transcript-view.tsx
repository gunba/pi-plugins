import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import type { ChatMessage, HistoryPage } from "../shared/protocol.ts";
import { HISTORY_CHARACTERS, HISTORY_COUNT, type HistoryPosition } from "../shared/history.ts";
import { api } from "./connection.ts";
import { reportDeskError } from "./desk-status.ts";
import { mergeMessages, placedMessages, recentMessages, transcriptKey, type CachedMessage } from "./state.ts";
import { transcriptRows, type TranscriptRow } from "./transcript-rows.ts";
import { useToolUse } from "./tool-use.ts";
import { DisclosureStates } from "./disclosure.tsx";
interface ReadingPosition {
	/** anchorKey: the row's own key, which tells apart the parts of a split reply sharing its entry. */
	from?: string; anchor?: string; anchorKey?: string; offset: number; follow: boolean; sizes?: Record<string, number>;
}
/**
 * The most a reading window holds. Pages hold HISTORY_COUNT messages, and with tool use merged a page of tool calls can
 * take less than a screen, so the window keeps several pages before trimming the end the reader is moving away from.
 */
const WINDOW_COUNT = HISTORY_COUNT * 6, WINDOW_CHARACTERS = HISTORY_CHARACTERS * 4;
const readingPositions = new Map<string, ReadingPosition>();
function rememberPosition(key: string, position: ReadingPosition): void {
	readingPositions.delete(key); readingPositions.set(key, position);
	while (readingPositions.size > 16) readingPositions.delete(readingPositions.keys().next().value!);
}

/** One native history window and a measured viewport, shared by root and child conversations. */
export function TranscriptView({ session, source, generation, connected, epoch, messages, onLatest, renderMessage, empty, footer, latestRequest, overlay, contextFrom }: {
	session: string; source?: string; generation: string; connected: boolean; epoch: number;
	/** The order of the first message the model still sees after a compaction; no run of tool calls spans it. */
	contextFrom?: number;
	messages: CachedMessage[]; onLatest: (source: string | undefined, page: HistoryPage) => void;
	renderMessage: (row: TranscriptRow) => ReactNode; empty?: ReactNode; footer?: ReactNode; latestRequest?: number;
	/** Shown over the messages only, leaving the composer and banners usable. */
	overlay?: ReactNode;
}) {
	const storageKey = transcriptKey(session, source);
	const saved = useRef<ReadingPosition | undefined>(readingPositions.get(storageKey));
	const [page, setPage] = useState<HistoryPage | undefined>(() => messages.length
		&& (saved.current?.follow !== false || messages.some(message => message.entryId === saved.current?.anchor))
		? { messages: recentMessages(messages, HISTORY_COUNT, HISTORY_CHARACTERS), generation,
			revision: Math.max(0, ...messages.map(message => message.revision)) } : undefined);
	const [live, setLive] = useState(saved.current?.follow !== false);
	const [atEnd, setAtEnd] = useState(saved.current?.follow !== false);
	const [positioned, setPositioned] = useState(!page && !connected);
	const [loading, setLoading] = useState(!page && connected);
	const [pinned, setPinned] = useState("");
	const request = useRef(0), scroller = useRef<HTMLDivElement>(null);
	const loadingRef = useRef(false), filledFrom = useRef<string | undefined>(undefined);
	/** The fill under way, for the load it belongs to, and how to carry on placing the view if its page is not used. */
	const filling = useRef<{ id: number; resume: () => void } | undefined>(undefined);
	// A failed history read is shown and retried rather than leaving the pane blank.
	const [failure, setFailure] = useState<string>();
	const attempts = useRef(0), retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const loadLatest = useRef<() => void>(() => undefined);
	const userScroll = useRef(false), restoring = useRef(true), following = useRef(live);
	const navigation = useRef(0), lastScrollTop = useRef(0), scrollPointer = useRef(false);
	const touchY = useRef<number | undefined>(undefined);
	const target = useRef<ReadingPosition | "start" | "end" | undefined>(saved.current?.follow === false ? saved.current : "end");
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const restoreFrame = useRef<number | undefined>(undefined);
	const capture = useRef<() => ReadingPosition | undefined>(() => undefined);
	const lastLatestRequest = useRef(latestRequest);
	const details = useRef(new Map<string, boolean[]>());
	const disclosures = useRef(new Map<string, boolean>());
	const mountedRows = useRef(new WeakSet<HTMLDivElement>());
	// Following the latest, the tail is the newest of everything held, up to a reading window's size.
	const tail = useMemo(() => live ? placedMessages(mergeMessages(placedMessages(page?.messages ?? []), messages)) : undefined, [page, messages, live]);
	const nativeMessages = useMemo(() => tail ? recentMessages(tail, WINDOW_COUNT, WINDOW_CHARACTERS) : placedMessages(page?.messages ?? []), [tail, page]);
	const runs = useToolUse() === "runs";
	const rows = useMemo(() => transcriptRows(nativeMessages, runs, contextFrom), [nativeMessages, runs, contextFrom]);
	const visible = useMemo(() => rows.map(row => row.message), [rows]);
	const newest = messages.at(-1);
	const moreRecent = page?.after ?? (newest && nativeMessages.at(-1) && newest.order > nativeMessages.at(-1)!.order
		? nativeMessages.slice().reverse().find(message => message.entryId)?.entryId : undefined);
	const older = page?.before || live && messages.length > nativeMessages.length ? nativeMessages.find(message => message.entryId)?.entryId : undefined;
	// moreRecent is also set by a reply under way, which no page holds; only saved messages are worth reading ahead for.
	const lastOrder = nativeMessages.at(-1)?.order ?? -Infinity;
	const newerSaved = !!page?.after || messages.some(message => message.entryId && message.order > lastOrder);
	const pinnedIndex = rows.findIndex(row => row.key === pinned);
	// The row holding a saved entry, which may be inside a run or a group of thinking.
	const rowOf = ({ anchor, anchorKey }: ReadingPosition) => {
		const keyed = anchorKey ? rows.findIndex(row => row.key === anchorKey) : -1;
		return keyed >= 0 ? keyed : Math.max(0, rows.findIndex(function holds(row): boolean {
			return row.message.entryId === anchor || !!row.thinking?.some(message => message.entryId === anchor) || !!row.run?.some(holds);
		}));
	};
	const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
		count: visible.length + 1, getScrollElement: () => scroller.current,
		getItemKey: useCallback((index: number) => rows[index]?.key ?? "end", [rows]),
		estimateSize: index => saved.current?.sizes?.[rows[index]?.key ?? ""] ?? (index === visible.length ? 60 : 220),
		overscan: 3, paddingStart: source ? 8 : 28, anchorTo: live ? "end" : "start", followOnAppend: live,
		scrollEndThreshold: 80,
		rangeExtractor: useCallback((range: Range) => {
			const indices = defaultRangeExtractor(range);
			return pinnedIndex < 0 || indices.includes(pinnedIndex) ? indices : [...indices, pinnedIndex].sort((a, b) => a - b);
		}, [pinnedIndex]),
	});
	const persist = () => {
		clearTimeout(timer.current);
		const position = capture.current();
		if (position) { saved.current = position; rememberPosition(storageKey, position); }
	};
	capture.current = () => {
		if (!page || restoring.current || !scroller.current || !visible.length) return;
		const top = scroller.current.scrollTop;
		const row = virtualizer.getVirtualItemForOffset(top);
		const index = Math.min(row?.index ?? 0, visible.length - 1);
		// A page read from `from` holds a fixed number of messages, and a run row can hold dozens: step back by messages.
		const at = Math.max(0, nativeMessages.indexOf(rows[index]!.message));
		return {
			from: nativeMessages.slice(Math.max(0, at - 10)).find(message => message.entryId)?.entryId,
			anchor: visible[index]?.entryId, anchorKey: rows[index]?.key, offset: Math.max(0, top - (row?.start ?? 0)), follow: following.current && !moreRecent,
			sizes: Object.fromEntries(virtualizer.takeSnapshot().slice(-HISTORY_COUNT - 1).map(item => [String(item.key), item.size])),
		};
	};
	/** The orders of the first and last messages on screen, which a new reading window must keep. */
	const onScreen = useRef<() => [number, number] | undefined>(() => undefined);
	onScreen.current = () => {
		const viewport = scroller.current;
		if (!viewport || !visible.length) return;
		const rowAt = (offset: number) => Math.min(virtualizer.getVirtualItemForOffset(offset)?.index ?? 0, visible.length - 1);
		const top = rowAt(viewport.scrollTop);
		let next = rowAt(viewport.scrollTop + viewport.clientHeight) + 1;
		// The parts of a split reply share its message; the screen holds that message even when its later parts are below.
		while (rows[next] && rows[next]!.message === rows[next - 1]!.message) next++;
		const end = rows[next] ? nativeMessages.indexOf(rows[next]!.message) : nativeMessages.length;
		return [rows[top]!.message.order, nativeMessages[Math.max(0, end - 1)]!.order];
	};
	const load = async (position: HistoryPosition = {}, restore: ReadingPosition | "start" | "end" = "end") => {
		const id = ++request.current, startedNavigation = navigation.current;
		if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current);
		target.current = undefined;
		restoring.current = !positioned; userScroll.current = false;
		loadingRef.current = true;
		if (!visible.length) setPositioned(false);
		setLoading(true);
		const query = new URLSearchParams(position as Record<string, string>);
		if (source) query.set("source", source);
		try {
			const data = await api<HistoryPage>(`/sessions/${session}/history?${query}`);
			if (id !== request.current) return;
			// The conversation restarted while this was in flight; read it again from the new process.
			if (data.generation !== generation) { retry("The conversation restarted while its messages were loading."); return; }
			attempts.current = 0; setFailure(undefined);
			const moved = navigation.current !== startedNavigation;
			// A reconnect refresh must not undo navigation performed while it was in flight.
			if (moved && page?.generation === generation && !position.before && !position.after) return;
			// A page read ahead arrives while the reader moves on, by a gesture or the scroll that followed it: keep where they are now.
			if (moved || position.before || position.after) restore = capture.current() ?? restore;
			// Reading on found nothing saved after the window: only the reply under way is newer, which the latest alone has.
			// At the end that is where the reader is going; short of it, the window just stops asking.
			if (position.after && !data.messages.some(message => message.entryId && !nativeMessages.some(known => known.entryId === message.entryId))) {
				const viewport = scroller.current;
				if (!moved && viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 80) void load({}, "end");
				else setPage(previous => previous?.after === undefined ? previous : { ...previous, after: undefined });
				return;
			}
			if ((position.before || position.after) && typeof restore === "object") {
				// A held window can end with unsaved messages whose saved copies the page read after it carries (reconcileHistory).
				const kept = position.after ? nativeMessages.filter(message => !message.id.startsWith("live:") || message.revision > data.revision
					|| data.messages.some(value => value.id === message.id)) : nativeMessages;
				const combined = mergeMessages(kept, placedMessages(data.messages));
				const anchor = restore.anchor, screen = onScreen.current();
				// The window is trimmed at the end the reader is moving away from, but never into the screen: cutting there
				// would move the view, or, reading on, could leave the window as it was and the reader stuck at its end.
				let window: CachedMessage[];
				if (position.before) {
					window = recentMessages([...combined].reverse(), WINDOW_COUNT, WINDOW_CHARACTERS).reverse();
					let end = combined.length;
					while (screen && end > window.length && combined[end - 1]!.order > screen[1]) end--;
					if (screen && end > window.length) window = combined.slice(0, end);
				} else {
					window = recentMessages(combined, WINDOW_COUNT, WINDOW_CHARACTERS);
					const start = screen ? combined.findIndex(message => message.order >= screen[0]) : -1;
					if (start >= 0 && start < combined.length - window.length) window = combined.slice(start);
				}
				if (moved && !window.some(message => message.entryId === anchor)) return;
				const hasBefore = position.before ? !!data.before : !!older || window.length < combined.length;
				const hasAfter = position.after ? !!data.after || window.at(-1) !== combined.at(-1) : newerSaved || window.length < combined.length;
				setPage({ ...data, messages: window,
					before: hasBefore ? window.find(message => message.entryId)?.entryId : undefined,
					after: hasAfter ? window.slice().reverse().find(message => message.entryId)?.entryId : undefined });
			} else if (!position.before && !position.after && !position.from && following.current && positioned && page?.generation === data.generation) {
				// Read again while following (a reconnect or a send), the latest page joins the messages on screen when they
				// meet, rather than replacing them: a short page would empty the screen and fill it again. Copies of earlier
				// shown parts the page carries for the Work pane are not where they belong, so they don't show a meeting.
				const incoming = placedMessages(data.messages);
				const held = nativeMessages.filter(message => !message.id.startsWith("live:") || message.revision > data.revision
					|| incoming.some(value => value.id === message.id));
				const meets = incoming.some(message => message.entryId && held.some(known => known.entryId === message.entryId));
				const merged = meets ? mergeMessages(held, incoming) : [];
				const messages = recentMessages(merged, WINDOW_COUNT, WINDOW_CHARACTERS);
				// Earlier messages exist if the window was trimmed, or else beyond whichever part starts it.
				const heldFirst = held[0] && (!incoming[0] || held[0].order < incoming[0].order);
				const earlier = messages.length < merged.length || (heldFirst ? !!older : !!data.before);
				setPage(meets ? { ...data, messages, before: earlier ? messages.find(message => message.entryId)?.entryId : undefined } : data);
			} else setPage(data);
			target.current = restore; restoring.current = true;
			const latest = !position.before && !position.after && !position.from;
			if (latest) filledFrom.current = undefined;
			following.current = latest; setLive(latest); setAtEnd(latest);
			setPinned("");
			if (!position.before && !position.after && !position.from) onLatest(source, data);
		} catch (error) {
			if (id !== request.current || navigation.current !== startedNavigation && page?.generation === generation) return;
			restoring.current = false;
			if (position.from && /position no longer exists/.test(String(error))) {
				saved.current = undefined; void load(); return;
			}
			reportDeskError(error);
			retry(error instanceof Error ? error.message : String(error));
		} finally { if (id === request.current) { loadingRef.current = false; setLoading(false); } }
	};
	loadLatest.current = () => void load();
	/**
	 * The latest page can be shorter than the screen (a page of merged tool calls is a few lines), which would leave a gap
	 * above the composer. While the view is being placed at the end, older pages are added above it until the messages
	 * cover a screen and a half, so it is shown once, filled. True when a page was asked for: the new page places the view again,
	 * or `resume` carries on if it is not used. The page each read starts from is remembered (filledFrom), so a window
	 * that cannot grow is not read again.
	 */
	const fillAbove = (resume: () => void): boolean => {
		// Streaming output re-runs the placement while a page is on its way; wait for it rather than show the short view.
		if (filling.current?.id === request.current) { filling.current.resume = resume; return true; }
		const viewport = scroller.current, from = nativeMessages.find(message => message.entryId)?.entryId;
		if (!live || !following.current || !connected || loadingRef.current || !page?.before || !viewport || !from) return false;
		// A tail already cut to its size could not show an older page.
		if (virtualizer.getTotalSize() >= viewport.clientHeight * 1.5 || filledFrom.current === from || nativeMessages.length < (tail?.length ?? 0)) return false;
		filledFrom.current = from;
		const id = request.current, query = new URLSearchParams({ before: from });
		if (source) query.set("source", source);
		filling.current = { id, resume };
		const settle = () => {
			const waiting = filling.current?.id === id ? filling.current : undefined;
			if (waiting) filling.current = undefined;
			return waiting;
		};
		api<HistoryPage>(`/sessions/${session}/history?${query}`).then(data => {
			const waiting = settle();
			if (id !== request.current || data.generation !== generation || !following.current) { waiting?.resume(); return; }
			setPage(previous => {
				if (!previous) return previous;
				// The latest page carries copies of earlier shown parts for the Work pane; the older page has them in place.
				const merged = mergeMessages(placedMessages(previous.messages), placedMessages(data.messages));
				const messages = recentMessages(merged, WINDOW_COUNT, WINDOW_CHARACTERS);
				return { ...previous, messages,
					before: data.before || messages.length < merged.length ? messages.find(message => message.entryId)?.entryId : undefined };
			});
		}, () => settle()?.resume());
		return true;
	};
	/** Show why the history is missing and try again a few times, backing off. */
	const retry = (reason: string) => {
		setFailure(reason);
		clearTimeout(retryTimer.current);
		if (attempts.current >= 3) return;
		const delay = 1000 * 2 ** attempts.current++;
		retryTimer.current = setTimeout(() => loadLatest.current(), delay);
	};
	useEffect(() => {
		if (connected) {
			attempts.current = 0;
			const position = capture.current() ?? saved.current;
			if (position?.follow === false && position.from) void load({ from: position.from }, position);
			else void load();
		}
		return () => { request.current++; clearTimeout(retryTimer.current); };
	}, [session, source, generation, connected, epoch]);
	useEffect(() => {
		if (lastLatestRequest.current !== latestRequest && connected) {
			lastLatestRequest.current = latestRequest;
			// Already following the end, it only needs to stay there; the live tail has every new message.
			if (following.current && !restoring.current && !loadingRef.current && !moreRecent) { virtualizer.scrollToEnd(); setAtEnd(true); return; }
			// A send supersedes an in-flight reading-position restore. Reuse the
			// measured restoration path so queue/composer reflow cannot leave us above the tail.
			void load();
		}
	}, [latestRequest, connected]);
	// Changing the tool-use setting regroups the rows under a reader scrolled back; return to the message they were at.
	const grouping = useRef(runs);
	useLayoutEffect(() => {
		if (grouping.current === runs) return;
		grouping.current = runs;
		if (!following.current && !target.current && saved.current) { target.current = saved.current; restoring.current = true; }
	}, [runs]);
	useLayoutEffect(() => {
		const position = target.current;
		if (!position || !page) return;
		if (position === "end") virtualizer.scrollToEnd();
		else if (position === "start") virtualizer.scrollToOffset(0);
		else virtualizer.scrollToIndex(rowOf(position), { align: "start" });
		// Row heights can settle slowly or flip as text rewraps; after about half a second reveal the messages anyway.
		let lastOffset: number | undefined, lastTop: number | undefined, frames = 0, active = true;
		const reveal = () => {
			if (target.current !== position) return;
			const viewport = scroller.current;
			if (!viewport) return;
			const maximum = Math.max(0, virtualizer.getTotalSize() - viewport.clientHeight);
			let offset = position === "end" ? maximum : 0;
			if (typeof position === "object") {
				const index = rowOf(position);
				const start = virtualizer.getOffsetForIndex(index, "start")?.[0] ?? 0;
				offset = Math.min(maximum, start + Math.min(position.offset, virtualizer.measurementsCache[index]?.size ?? position.offset));
			}
			// At fractional zoom the browser scrolls in device-pixel steps and may stop just short of the target;
			// once the target is stable and the browser scrolls no further, it is in place.
			const settled = lastOffset === offset && (Math.abs(viewport.scrollTop - offset) <= 1 || viewport.scrollTop === lastTop);
			if (!settled && ++frames < 30) {
				lastOffset = offset; lastTop = viewport.scrollTop; virtualizer.scrollToOffset(offset);
				restoreFrame.current = requestAnimationFrame(reveal); return;
			}
			if (position === "end" && fillAbove(() => { if (active) restoreFrame.current = requestAnimationFrame(reveal); })) return;
			target.current = undefined; restoring.current = false; setPositioned(true); persist();
		};
		restoreFrame.current = requestAnimationFrame(reveal);
		return () => { active = false; if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current); };
	}, [page, visible]);
	// The bounded tail replaces its oldest row as new messages arrive, so its
	// item count (and final spacer key) need not change for the virtualizer.
	useLayoutEffect(() => {
		if (!live || restoring.current) return;
		const frame = requestAnimationFrame(() => {
			if (following.current && !restoring.current) { virtualizer.scrollToEnd(); setAtEnd(true); }
		});
		return () => cancelAnimationFrame(frame);
	}, [visible, live]);
	// Opening a panel or moving queued messages changes the viewport, not the
	// history. Keep a live tail pinned without disturbing an older reading window.
	useLayoutEffect(() => {
		const viewport = scroller.current;
		if (!viewport || !live) return;
		let frame: number | undefined;
		const observer = new ResizeObserver(() => {
			if (frame !== undefined) cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				if (following.current && !restoring.current) { virtualizer.scrollToEnd(); setAtEnd(true); }
			});
		});
		observer.observe(viewport);
		return () => { observer.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame); };
	}, [live, storageKey]);
	// A reading window stays put while current output advances. Existing live rows still finish.
	useEffect(() => {
		if (live || !page) return;
		setPage(previous => {
			if (!previous) return previous;
			let changed = false;
			const values = previous.messages.map(old => {
				const update = messages.find(message => message.id === old.id || message.replaces === old.id);
				if (update && update.revision > old.revision) { changed = true; return update; }
				return old;
			});
			return changed ? { ...previous, messages: values } : previous;
		});
	}, [messages, live]);
	useLayoutEffect(() => {
		const onLeave = () => persist();
		const node = scroller.current;
		const onToggle = (event: Event) => {
			if ((event.target as HTMLElement).hasAttribute("data-disclosure")) return;
			const row = (event.target as HTMLElement).closest<HTMLElement>("[data-chat-id]");
			const id = row?.dataset.chatId;
			if (!row || !id) return;
			details.current.delete(id);
			details.current.set(id, [...row.querySelectorAll<HTMLDetailsElement>("details:not([data-disclosure])")].map(node => node.open));
			while (details.current.size > 80) details.current.delete(details.current.keys().next().value!);
		};
		addEventListener("pagehide", onLeave);
		node?.addEventListener("toggle", onToggle, true);
		return () => {
			persist(); if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current);
			removeEventListener("pagehide", onLeave); node?.removeEventListener("toggle", onToggle, true);
		};
	}, [storageKey]);
	/**
	 * At the end of a reading window, read on from its last saved message while newer messages exist, keeping the reader's
	 * place. Jumping to the latest instead would skip everything that arrived since the window was held.
	 */
	const readOn = (anchor: ReadingPosition | undefined) => {
		const after = anchor && moreRecent;
		void load(after ? { after } : {}, after ? anchor : "end");
	};
	/**
	 * Loads the next page while the reader still has a screen of the window left in the direction they are moving, so
	 * reading does not stop at the edge; the restore keeps their place. Without newer saved messages, reading on joins
	 * the latest only at the very end (within `edge`), since that moves the view to it.
	 */
	const readAhead = (earlier: boolean, anchor: ReadingPosition, edge: number) => {
		const viewport = scroller.current!;
		const below = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
		if (earlier) { if (older && viewport.scrollTop < viewport.clientHeight) void load({ before: older }, anchor); }
		else if (!following.current && below <= (newerSaved ? viewport.clientHeight : edge)) readOn(anchor);
	};
	const hold = () => {
		if (!following.current) return;
		following.current = false;
		setPage(previous => ({ generation, revision: previous?.revision ?? 0, before: older, messages: nativeMessages }));
		setLive(false);
	};
	const navigate = (earlier: boolean | undefined, eventTarget: EventTarget | null) => {
		const viewport = scroller.current;
		if (!viewport || !positioned) return;
		for (let node = eventTarget instanceof HTMLElement ? eventTarget : null; node && node !== viewport; node = node.parentElement) {
			if (node.scrollHeight > node.clientHeight + 1 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return;
		}
		navigation.current++; userScroll.current = true;
		if (restoring.current) {
			if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current);
			target.current = undefined; restoring.current = false;
			virtualizer.scrollToOffset(viewport.scrollTop);
		}
		if (earlier) hold();
		if (loadingRef.current || !connected) return;
		const anchor = capture.current();
		if (!anchor) return;
		// At an edge (including a short page), another gesture need not emit a scroll event.
		if (earlier !== undefined) readAhead(earlier, anchor, 1);
	};
	return <DisclosureStates.Provider value={disclosures.current}><div className={`transcript-pane ${source ? "child-transcript" : "root-transcript"}`} aria-busy={!positioned}>
		{loading && !positioned && <div className="history-status" role="status">Loading messages…</div>}
		{!loading && !positioned && failure && <div className="history-status history-failure" role="alert">
			<span>Couldn't load messages. {failure}</span>
			<button type="button" className="quiet-action" disabled={!connected} onClick={() => { attempts.current = 0; void load(); }}>Retry</button></div>}
		{(!live || !atEnd) && visible.length > 0 && <button className="jump-to-latest" aria-label="Jump to newest messages"
			disabled={loading || !connected} onClick={() => void load()}>↓ <span>Back to latest</span></button>}
		<div className={`transcript-scroll ${source ? "transcript-messages" : "transcript"}`} ref={scroller}
			tabIndex={0} aria-label={source ? "Child conversation" : "Conversation"}
			onWheel={event => { if (event.deltaY) navigate(event.deltaY < 0, event.target); }}
			onTouchStart={event => { touchY.current = event.touches[0]?.clientY; }}
			onTouchMove={event => {
				const y = event.touches[0]?.clientY, previous = touchY.current;
				touchY.current = y;
				if (y !== undefined && previous !== undefined && y !== previous) navigate(y > previous, event.target);
			}}
			onPointerDown={event => { scrollPointer.current = event.target === event.currentTarget; if (scrollPointer.current) navigate(undefined, event.target); }}
			onPointerMove={event => { if (!(event.buttons & 1)) scrollPointer.current = false; if (scrollPointer.current) navigate(undefined, event.target); }}
			onPointerUp={() => { scrollPointer.current = false; }} onPointerCancel={() => { scrollPointer.current = false; }}
			onKeyDown={event => {
				if (event.target !== event.currentTarget) return;
				if (event.key === "End" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); if (connected) void load(); }
				else if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key))
					navigate(["PageUp", "Home", "ArrowUp"].includes(event.key) || event.key === " " && event.shiftKey, event.target);
			}}
			onScroll={() => {
				const viewport = scroller.current!, previous = lastScrollTop.current;
				lastScrollTop.current = viewport.scrollTop;
				const manual = userScroll.current; userScroll.current = false;
				if (restoring.current) return;
				const end = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 80; setAtEnd(end);
				if (manual && (!end || viewport.scrollTop < previous)) hold();
				// A gesture marks only the first scroll event as manual, but smooth scrolling and the scrollbar keep moving the
				// view after it, so reaching the end by moving down reads on whatever moved it (readOn).
				if (viewport.scrollTop !== previous && !loadingRef.current && connected) {
					const anchor = capture.current();
					// Following the latest, only the reader's own gesture moves into older messages.
					if (anchor && (manual || !following.current)) readAhead(viewport.scrollTop < previous, anchor, 80);
				}
				clearTimeout(timer.current); timer.current = setTimeout(persist, 200);
			}}>
			<div className={`virtual-window ${source ? "" : "conversation"}`} style={{ height: virtualizer.getTotalSize(), position: "relative", padding: 0, visibility: positioned ? "visible" : "hidden" }}>
				{virtualizer.getVirtualItems().map(row => {
					const message = visible[row.index], item = rows[row.index];
					return <div className="virtual-row" key={row.key} data-index={row.index} data-chat-entry={message?.entryId} data-chat-id={item?.key}
						ref={element => {
							if (element && message && !mountedRows.current.has(element)) {
								mountedRows.current.add(element);
								const states = details.current.get(item!.key);
								if (states) element.querySelectorAll<HTMLDetailsElement>("details:not([data-disclosure])").forEach((node, index) => {
									if (states[index] !== undefined && node.open !== states[index]) node.open = states[index]!;
								});
							}
							virtualizer.measureElement(element);
						}}
						onFocusCapture={() => { if (item) setPinned(item.key); }}
						onClickCapture={event => {
							if (item && (event.target as HTMLElement).closest(".file-link,.artifact-link,summary")) {
								userScroll.current = false; setPinned(item.key);
							}
						}}
						style={{ position: "absolute", width: "100%", top: 0, left: 0, transform: `translateY(${row.start}px)` }}>
						{item ? renderMessage(item) : <>
							{!visible.length && !loading && (empty ?? <p className="muted">No messages yet.</p>)}
							{footer}<div style={{ height: 28 }} />
						</>}
					</div>;
				})}
			</div>
		</div>
		{overlay}
	</div></DisclosureStates.Provider>;
}
