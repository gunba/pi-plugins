import { useEffect, useMemo, useRef, useState } from "react";
import type { UiAnswer } from "../../../pi-ui/index.ts";
import { asksInBackground, questionText } from "../shared/attention.ts";
import { clip, inbox, plainText, waitingCount, type InboxItem, type InboxPlace } from "../shared/inbox.ts";
import type { InteractionSnapshot } from "../shared/protocol.ts";
import { backgroundWork, watchNames } from "./activity.ts";
import { useAnchoredPopover } from "./anchored-popover.ts";
import { api, computerHere } from "./connection.ts";
import { conversationGroups, GroupMark, type ConversationGroup } from "./groups.tsx";
import { Icon } from "./icons.tsx";
import { HOUR_MINUTE, localDate, localTime } from "./local-format.ts";
import { dragPaneWidth, resetPaneWidth } from "./pane-width.ts";
import { conversationTitle, type WorkspaceSession, type WorkspaceState } from "./workspace.ts";
import "./inbox.css";

type Item = InboxItem<WorkspaceSession>;

/** Done with a conversation's news or put off, pressed in this browser; neither takes an earlier press back. */
interface Mark { done?: number; snoozed?: { until: number; at: number } }
const MARKS = "pi-desk:inbox-marks", MARKS_KEPT = 14 * 24 * 60 * 60_000;
/** A press its computer has taken is dropped here this much later, when the conversation's own state has come back with it. */
const TAKEN = 2000;
function savedMarks(): Record<string, Mark> {
	try {
		const marks = JSON.parse(localStorage.getItem(MARKS) ?? "{}") as Record<string, Mark>, now = Date.now();
		return Object.fromEntries(Object.entries(marks).filter(([, mark]) => (mark.done ?? mark.snoozed?.at ?? 0) > now - MARKS_KEPT));
	} catch { return {}; }
}

export interface Inbox {
	places: Record<InboxPlace, Item[]>; count: number; now: number;
	/** Of every group's conversations, whichever are listed. */
	total: number;
	done: (item: Item) => void; snooze: (item: Item, until: number) => void; bringBack: (item: Item) => void;
	/** The last press, for a few seconds. */
	last?: { text: string; undo: () => void };
}
/**
 * The inbox of every computer's conversations, those of one group when `group` is its key. A press shows at once and is
 * kept in this browser until the conversation's computer has taken it, which may be off.
 */
export function useInbox(host: WorkspaceState | undefined, group: string, online: boolean): Inbox {
	const [now, setNow] = useState(Date.now);
	useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
	const [marks, setMarks] = useState(savedMarks), latest = useRef(marks);
	const change = (key: string, mark: Mark | undefined) => {
		const { [key]: _before, ...next } = latest.current;
		latest.current = mark ? { ...next, [key]: mark } : next;
		localStorage.setItem(MARKS, JSON.stringify(latest.current)); setMarks(latest.current); setNow(Date.now());
	};
	const send = (key: string, mark: Mark) => void api(`/sessions/${key}/inbox`, mark.done ? { done: true } : mark.snoozed ? { snooze: mark.snoozed.until } : {})
		.then(() => setTimeout(() => { if (latest.current[key] === mark) change(key, undefined); }, TAKEN), () => {});
	// Once a computer is connected again, it is told what was pressed meanwhile.
	const reached = host?.computers ? host.computers.filter(computer => computer.connected && computer.loaded !== false).map(computer => computer.id).join(" ") : online ? "here" : "";
	useEffect(() => {
		for (const [key, mark] of Object.entries(latest.current)) if (!host?.computers || reached.split(" ").includes(key.slice(0, key.indexOf(":")))) send(key, mark);
	}, [reached]);
	const [last, setLast] = useState<Inbox["last"]>();
	useEffect(() => { if (!last) return; const timer = setTimeout(() => setLast(undefined), 8000); return () => clearTimeout(timer); }, [last]);
	const press = ({ session }: Item, mark: Mark, text?: string) => {
		const before: Mark = { done: session.done, snoozed: session.snoozed };
		change(session.key, mark); send(session.key, mark);
		setLast(text ? { text: `${text}: ${conversationTitle(session)}`, undo: () => { setLast(undefined); change(session.key, before); send(session.key, before); } } : undefined);
	};
	const lists = useMemo(() => {
		const sessions = (host?.sessions ?? []).map(session => marks[session.key] ? { ...session, done: marks[session.key]!.done, snoozed: marks[session.key]!.snoozed } : session);
		const chosen = group && host ? conversationGroups(host).find(item => item.key === group) : undefined, members = chosen && new Set(chosen.items.map(item => item.key));
		const all = inbox(sessions, now);
		return { total: waitingCount(all), places: members ? inbox(sessions.filter(session => members.has(session.key)), now) : all };
	}, [host, marks, group, now]);
	return { ...lists, count: waitingCount(lists.places), now, last,
		// The news may carry its computer's time, a little ahead of this one's.
		done: item => press(item, { done: Math.max(Date.now(), item.session.news?.at ?? 0, item.session.finished ?? 0) }, "Done"),
		snooze: (item, until) => press(item, { snoozed: { until, at: Date.now() } }, `Snoozed until ${whenLabel(until)}`),
		bringBack: item => press(item, {}) };
}

/** Keys pressed while nothing is being typed; with Alt they work in the message box too. `altOnly`: never without Alt. */
export function useKeys(keys: Record<string, (() => void) | undefined>, altOnly = false): void {
	const latest = useRef(keys); latest.current = keys;
	useEffect(() => {
		const press = (event: KeyboardEvent) => {
			const act = latest.current[event.key.toLowerCase()];
			if (!act || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey || altOnly && !event.altKey) return;
			if (document.querySelector("dialog:modal, [popover]:popover-open")) return;
			if (!event.altKey && event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
			event.preventDefault(); act();
		};
		addEventListener("keydown", press); return () => removeEventListener("keydown", press);
	}, [altOnly]);
}

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
function age(at: number, now: number): string {
	const minutes = Math.round((now - at) / MINUTE);
	return !at ? "" : minutes < 1 ? "now" : minutes < 60 ? `${minutes} min` : minutes < 24 * 60 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 24 / 60)} d`;
}
/** "18:00" today, otherwise with the day. */
function whenLabel(at: number): string {
	const time = localTime(at, HOUR_MINUTE), day = new Date(at).toDateString();
	return day === new Date().toDateString() ? time : `${localDate(at, at - Date.now() < 6 * DAY ? { weekday: "short" } : { day: "numeric", month: "short" })} ${time}`;
}

/** Characters of an answer's beginning before the sentence that asks, and fewer when the sentence before that one is shown too. */
const LEAD = 130, TOPIC = 70;
/** What a row says: a question and its details, or what the agent said, with the sentence that asks for something in bold. */
function said({ session, questions: [question] }: Item): { before?: string; bold?: string; after?: string } {
	if (question) {
		const { form } = question;
		return form.kind === "question" && form.parts ? { before: `${form.title}:`, bold: form.parts.map(part => part.title).join(" · ") }
			: { bold: form.title, after: form.kind === "confirm" ? form.message : plainText(form.context ?? "") };
	}
	if (session.signIn) return { bold: `Sign in to ${session.signIn.name} again.`, after: session.signIn.error };
	if (session.state === "failed") return { after: session.error };
	const { news } = session, asks = news?.asks;
	if (!news || !asks) return { after: news?.text };
	const at = news.text.indexOf(asks);
	return at >= 0 && at <= LEAD + TOPIC ? { before: news.text.slice(0, at), bold: asks, after: news.text.slice(at + asks.length) }
		: { before: news.before ? `${clip(news.text, TOPIC)} ${news.before}` : clip(news.text, LEAD), bold: asks };
}
/** What a conversation waits for: its helpers, or when it wakes or how often it looks, and for what. */
function waitsFor(session: WorkspaceSession): string | undefined {
	const work = backgroundWork(session), names = work?.kind === "agents" ? [] : watchNames(session);
	return work && (work.kind === "watch" && !session.watchEvery && names.length ? `Waits for: ${names.join(", ")}` : [work.label, ...names].join(" · "));
}
/** What an agent at work does: its latest call in its own words, or what it waits for; then the step of its plan. */
function doing(session: WorkspaceSession): string {
	const plan = session.ui?.views.find(view => view.plan?.of && view.plan.phase !== "complete")?.plan, { snapshot } = session;
	const now = snapshot?.compacting ? "Shortening its conversation" : snapshot?.activity === "running" ? snapshot.doing?.text ?? plan?.step : waitsFor(session);
	return [now ?? "Working", plan?.of ? `step ${Math.min(plan.done! + 1, plan.of)} of ${plan.of}` : ""].filter(Boolean).join(" · ");
}
/** A question's answers as a row's buttons: yes or no when all of what it asks can be read there, or two or three short choices. */
function choices({ form }: InteractionSnapshot): { title: string; about?: string; answer: UiAnswer }[] {
	if (form.kind === "confirm") return form.message.length > 160 ? [] : [{ title: "Yes", answer: { kind: "confirm", confirmed: true } }, { title: "No", answer: { kind: "confirm", confirmed: false } }];
	if (form.kind !== "question" || form.allowMultiple || form.options.length < 2 || form.options.length > 3 || form.options.some(option => option.title.length > 34)) return [];
	return form.options.map(option => ({ title: option.title, about: option.description, answer: { kind: "selection", selections: [option.title] } }));
}

function Row({ item, selected, group, computer, inbox, open, report }: {
	item: Item; selected: boolean; group?: ConversationGroup; /** Its name, for a conversation on another computer than this one. */ computer?: string;
	inbox: Inbox; open: (key: string) => void; report: (error: string) => void;
}) {
	const { session, place, questions: [question] } = item, [answering, setAnswering] = useState(false);
	const line = place !== "needs" && place !== "finished", { before, bold, after } = line ? {} : said(item);
	const why = place !== "needs" ? "" : question ? asksInBackground(question.form) ? "" : "agent waits" : session.signIn ? "" : session.state === "failed" ? "not running" : session.news?.error ? "stopped on an error" : "";
	const error = place === "needs" && !question && (session.news?.error || session.signIn || session.state === "failed");
	const dot = place === "needs" || place === "finished" ? error ? "error" : question ? "waiting" : "finished" : place === "working" && session.snapshot?.activity === "running" ? "running" : place === "working" || place === "waiting" ? "background" : "read";
	const time = place === "snoozed" ? whenLabel(session.snoozed!.until) : place === "waiting" ? "" : age(item.at, inbox.now);
	const text = place === "working" ? doing(session) : place === "waiting" ? waitsFor(session) : place === "snoozed" || place === "done" ? plainText(question ? questionText(question.form) : session.news?.asks ?? session.news?.text ?? "") : undefined;
	const answer = async (answer: UiAnswer) => {
		setAnswering(true);
		try { await api(`/sessions/${session.key}/command`, { id: crypto.randomUUID(), generation: session.ui?.generation, command: { kind: "answer", id: question!.id, answer } }); }
		catch (failure) { setAnswering(false); report(`${conversationTitle(session)}: ${failure instanceof Error ? failure.message : String(failure)}`); }
	};
	const answers = place === "needs" && question ? choices(question) : [];
	return <li className={`inbox-row ${line ? "line" : place}${selected ? " selected" : ""}${line ? " read" : ""}`} data-key={session.key}>
		{/* A row clicked with the mouse (detail is 0 from the keyboard) keeps no focus: any key pressed later, even Shift, would put the ring on it. */}
		<button type="button" className="inbox-open" aria-current={selected ? "true" : undefined} onClick={event => { if (event.detail) event.currentTarget.blur(); open(session.key); }}>
			<span className={`status-dot ${dot}`} aria-hidden="true" />
			<span className="inbox-name">{group && <GroupMark group={group} />}<strong>{conversationTitle(session)}</strong>{line && <span>{text}</span>}</span>
			<small>{[computer, why, time].filter(Boolean).join(" · ")}</small>
			{(before || bold || after) && <span className="inbox-said">{before}{before && " "}{bold && <b>{bold}</b>}{bold && after && " "}{after}</span>}
		</button>
		{answers.length > 0 && <div className="inbox-answers">{answers.map(choice => <button type="button" key={choice.title} title={choice.about} disabled={answering} onClick={() => void answer(choice.answer)}>{choice.title}</button>)}</div>}
		{(place === "finished" || place === "needs" && !question) && <button type="button" className="icon-button inbox-act" aria-label={`Done with ${conversationTitle(session)}`} title="Done (E): off this list until there is something new"
			onClick={() => inbox.done(item)}><Icon name="check" /></button>}
		{(place === "snoozed" || place === "done") && <button type="button" className="icon-button inbox-act" aria-label={`Bring back ${conversationTitle(session)}`} title="Bring back" onClick={() => inbox.bringBack(item)}><Icon name="rewind" /></button>}
	</li>;
}

/** When a conversation put off comes back. */
function snoozeTimes(now = new Date()): { label: string; until: number }[] {
	const at = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour).getTime(), monday = (8 - now.getDay()) % 7 || 7;
	return [{ label: "In an hour", until: now.getTime() + 60 * MINUTE }, ...(now.getHours() < 17 ? [{ label: "This evening", until: at(0, 18) }] : []),
		{ label: "Tomorrow", until: at(1, 8) }, { label: monday === 1 ? "In a week" : "Monday", until: at(monday === 1 ? 7 : monday, 8) }];
}
/** Snooze, Done and Next for the open conversation, in its top bar, while the inbox lists it. */
export function InboxActions({ item, inbox, phone, next, leave }: {
	item: Item; inbox: Inbox; phone: boolean; /** Opens the next that waits, if there is one. */ next?: () => void;
	/** Goes on once this one is off the list. */ leave: () => void;
}) {
	const menu = useAnchoredPopover(item.session.key, false, 210), className = phone ? "icon-button" : "header-chip";
	const done = () => { leave(); inbox.done(item); };
	// A question stays on the list until it is answered, or is put off.
	const asked = item.questions.length > 0;
	useKeys({ e: asked ? undefined : done, s: () => menu.trigger.current?.click(), j: next });
	return <div className="inbox-actions">
		<button type="button" ref={menu.trigger} className={className} popoverTarget={menu.id} aria-haspopup="menu" aria-expanded={menu.open} aria-label="Snooze" title="Snooze (S): off this list until a time, or until it asks something new">
			<Icon name="clock" />{!phone && <>Snooze <kbd>S</kbd></>}</button>
		<div ref={menu.panel} id={menu.id} popover="auto" className="delivery-menu" role="menu" aria-label="Snooze" onBeforeToggle={menu.beforeToggle} onToggle={menu.toggle} onKeyDown={menu.menuKeyDown}>
			{menu.open && snoozeTimes().map((time, index) => <button type="button" role="menuitem" key={time.label} tabIndex={-1} data-autofocus={index === 0 ? true : undefined}
				onClick={() => { menu.close(); leave(); inbox.snooze(item, time.until); }}><span><strong>{time.label}</strong></span><small>{whenLabel(time.until)}</small></button>)}
		</div>
		{!asked && <button type="button" className={className} aria-label="Done" title="Done (E): off this list until there is something new" onClick={done}><Icon name="check" />{!phone && <>Done <kbd>E</kbd></>}</button>}
		{!phone && next && <button type="button" className="header-chip" title="Next (J)" onClick={next}>Next <kbd>J</kbd></button>}
	</div>;
}

const SECTIONS: { place: InboxPlace; title: string; folds?: true }[] = [{ place: "needs", title: "Needs you" }, { place: "finished", title: "Finished" }, { place: "working", title: "Working" },
	{ place: "snoozed", title: "Snoozed", folds: true }, { place: "waiting", title: "Waiting for a time or a watch", folds: true }, { place: "done", title: "Done today", folds: true }];
/**
 * What waits for the user across every agent: questions, what finished and what is at work, each row with what was said
 * last. Beside the conversation it opens on a computer, a page of its own on a phone.
 */
export function InboxList({ host, inbox, group, selected, phone, open, openNavigation, report }: {
	host: WorkspaceState; inbox: Inbox; group: string; selected: string; phone: boolean;
	open: (key: string) => void; openNavigation: () => void; report: (error: string) => void;
}) {
	const [shown, setShown] = useState<InboxPlace[]>([]), groups = conversationGroups(host), chosen = groups.find(item => item.key === group);
	const here = computerHere(), names = new Map(host.computers?.map(computer => [computer.id, computer.name])), list = useRef<HTMLDivElement>(null);
	const { places } = inbox, waiting = [...places.needs, ...places.finished], at = waiting.findIndex(item => item.session.key === selected);
	const go = (index: number) => { const item = waiting[index]; if (item) open(item.session.key); };
	useKeys({ j: at < 0 ? () => go(0) : undefined, k: () => go(at - 1), z: inbox.last?.undo });
	useEffect(() => { list.current?.querySelector(`[data-key="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" }); }, [selected]);
	return <section className="inbox" aria-label="Inbox">
		<header className="topbar">{phone && <button type="button" className="icon-button mobile-nav" aria-label="Open navigation" onClick={openNavigation}>☰</button>}
			<div className="conversation-heading"><strong>Inbox</strong></div>{groups.length > 0 && <small>{chosen?.name ?? "All groups"}</small>}</header>
		<div className="inbox-rows" ref={list}>
			{!waiting.length && <p className="muted">Nothing waits for you.</p>}
			{SECTIONS.map(({ place, title, folds }) => {
				const items = places[place], folded = folds && !shown.includes(place);
				return items.length > 0 && <section key={place} aria-label={title}>
					{folds ? <button type="button" className="resting-toggle" aria-expanded={!folded} onClick={() => setShown(folded ? [...shown, place] : shown.filter(item => item !== place))}>
						<Icon name="chevron" /><span>{title}</span><span className="computer-count">{items.length}</span></button> : <h2>{title}<span>{items.length}</span></h2>}
					{!folded && <ul>{items.map(item => <Row key={item.session.key} item={item} selected={!phone && item.session.key === selected} inbox={inbox} open={open} report={report}
						group={chosen ? undefined : groups.find(group => group.items.some(member => member.key === item.session.key))}
						computer={item.session.computer && item.session.computer !== here?.id ? names.get(item.session.computer) : undefined} />)}</ul>}
				</section>;
			})}
		</div>
		{inbox.last && <div className="inbox-undo" role="status"><span>{inbox.last.text}</span><button type="button" className="text-button" onClick={inbox.last.undo}>Undo{!phone && <> <kbd>Z</kbd></>}</button></div>}
		{!phone && <div className="pane-resize sidebar-resize" aria-hidden="true" title="Drag to resize · double-click for the usual width"
			onPointerDown={event => dragPaneWidth(event, event.currentTarget.parentElement, "--inbox-width")} onDoubleClick={() => resetPaneWidth("--inbox-width")} />}
	</section>;
}
