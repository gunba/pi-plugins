import { useEffect, useMemo, useRef, useState } from "react";
import type { UiAnswer } from "../../../pi-ui/index.ts";
import { asksInBackground, questionText } from "../shared/attention.ts";
import { clip, inbox, plainText, waitingCount, withItem, type InboxItem, type InboxPlace } from "../shared/inbox.ts";
import type { InteractionSnapshot } from "../shared/protocol.ts";
import { backgroundWork, watchNames } from "./activity.ts";
import { useAnchoredPopover } from "./anchored-popover.ts";
import { api } from "./connection.ts";
import { conversationGroups, GroupMark, type ConversationGroup } from "./groups.tsx";
import { Icon } from "./icons.tsx";
import { HOUR_MINUTE, localDate, localTime } from "./local-format.ts";
import { conversationTitle, type WorkspaceSession, type WorkspaceState } from "./workspace.ts";
import "./inbox.css";

export type Item = InboxItem<WorkspaceSession>;

/** A conversation ticked off or put off, pressed in this browser; neither takes an earlier press back. */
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
	/** Ticks them off: one press, which one Undo takes back. Undo also calls `undone`. */
	done: (items: readonly Item[], undone?: () => void) => void; snooze: (item: Item, until: number, undone?: () => void) => void; bringBack: (item: Item) => void;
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
	const press = (items: readonly Item[], mark: (item: Item) => Mark, text?: string, undone?: () => void) => {
		const set = (marks: [string, Mark][]) => { for (const [key, mark] of marks) { change(key, mark); send(key, mark); } };
		const before = items.map(({ session }): [string, Mark] => [session.key, { done: session.done, snoozed: session.snoozed }]);
		set(items.map(item => [item.session.key, mark(item)]));
		setLast(text ? { text: `${text}: ${items.length === 1 ? conversationTitle(items[0]!.session) : `${items.length} agents`}`, undo: () => { setLast(undefined); set(before); undone?.(); } } : undefined);
	};
	const lists = useMemo(() => {
		const sessions = (host?.sessions ?? []).map(session => marks[session.key] ? { ...session, done: marks[session.key]!.done, snoozed: marks[session.key]!.snoozed } : session);
		const chosen = group && host ? conversationGroups(host).find(item => item.key === group) : undefined, members = chosen && new Set(chosen.items.map(item => item.key));
		const all = inbox(sessions, now);
		return { total: waitingCount(all), places: members ? inbox(sessions.filter(session => members.has(session.key)), now) : all };
	}, [host, marks, group, now]);
	return { ...lists, count: waitingCount(lists.places), now, last,
		// What is ticked off may carry its computer's time, a little ahead of this one's.
		done: (items, undone) => press(items, ({ session, questions }) => ({ done: Math.max(Date.now(), session.news?.at ?? 0, session.finished ?? 0, ...questions.map(question => question.asked ?? 0)) }), "Ticked off", undone),
		snooze: (item, until, undone) => press([item], () => ({ snoozed: { until, at: Date.now() } }), `Snoozed until ${whenLabel(until)}`, undone),
		bringBack: item => press([item], () => ({})) };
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
		: { before: news.before ? `${clip(news.text, TOPIC)} ${news.before}` : clip(news.text, LEAD), bold: asks, ...(news.more ? { after: `+${news.more} more` } : {}) };
}
/** What a conversation waits for: its helpers, or when it wakes or how often it looks, and for what. */
function waitsFor(session: WorkspaceSession): string | undefined {
	const work = backgroundWork(session), names = work?.kind === "agents" ? [] : watchNames(session);
	return work && (work.kind === "watch" && !session.watchEvery && names.length ? `Waits for: ${names.join(", ")}` : [work.label, ...names].join(" · "));
}
/** What an agent at work does, as far as its computer says: its latest call in its own words, or what it waits for; then the step of its plan. */
function doing(session: WorkspaceSession): string {
	const plan = session.ui?.views.find(view => view.plan?.of && view.plan.phase !== "complete")?.plan, { snapshot } = session;
	const now = session.state === "starting" || session.updating ? "Starting" : snapshot?.compacting ? "Shortening its conversation" : snapshot?.activity === "running" ? snapshot.doing?.text ?? plan?.step : waitsFor(session);
	return [now, plan?.of ? `step ${Math.min(plan.done! + 1, plan.of)} of ${plan.of}` : ""].filter(Boolean).join(" · ");
}
/** A question's answers as a row's buttons: yes or no when all of what it asks can be read there, or two or three short choices. */
function choices({ form }: InteractionSnapshot): { title: string; about?: string; answer: UiAnswer }[] {
	if (form.kind === "confirm") return form.message.length > 160 ? [] : [{ title: "Yes", answer: { kind: "confirm", confirmed: true } }, { title: "No", answer: { kind: "confirm", confirmed: false } }];
	if (form.kind !== "question" || form.allowMultiple || form.options.length < 2 || form.options.length > 3 || form.options.some(option => option.title.length > 34)) return [];
	return form.options.map(option => ({ title: option.title, about: option.description, answer: { kind: "selection", selections: [option.title] } }));
}

/** An agent's row: what it says or does and, while it waits for him, a tick and the answers to a short question. */
function Row({ item, shown, group, inbox, show, tick, report }: Pick<ListProps, "inbox" | "show" | "tick" | "report"> & {
	item: Item; /** Its conversation is open beside the list. */ shown: boolean; group?: ConversationGroup;
}) {
	const { session, place, questions: [question] } = item, [answering, setAnswering] = useState(false), title = conversationTitle(session);
	const waits = place === "needs" || place === "finished", { before, bold, after }: ReturnType<typeof said> = waits ? said(item) : { after: place === "working" ? doing(session) : undefined };
	const why = place !== "needs" ? "" : question ? asksInBackground(question.form) ? "" : "waits for you" : session.signIn ? "" : session.state === "failed" ? "not running" : session.news?.error ? "stopped on an error" : "";
	const time = place === "snoozed" ? whenLabel(session.snoozed!.until) : place === "waiting" ? "" : age(item.at, inbox.now);
	const line = place === "waiting" ? waitsFor(session) : place === "snoozed" ? plainText(question ? questionText(question.form) : session.news?.asks ?? session.news?.text ?? "") : undefined;
	const answer = async (answer: UiAnswer) => {
		setAnswering(true);
		try { await api(`/sessions/${session.key}/command`, { id: crypto.randomUUID(), generation: session.ui?.generation, command: { kind: "answer", id: question!.id, answer } }); }
		catch (failure) { setAnswering(false); report(`${title}: ${failure instanceof Error ? failure.message : String(failure)}`); }
	};
	const answers = place === "needs" && question ? choices(question) : [];
	return <li className={`inbox-row ${line === undefined ? place : "line"}${shown ? " selected" : ""}`} data-key={session.key}>
		{waits ? <button type="button" className="inbox-tick" role="checkbox" aria-checked={false} aria-label={`Tick off ${title}`} title="Tick it off: it leaves this list until there is something new" onClick={() => tick([item])}><Icon name="check" /></button>
			: <span className={`status-dot ${place === "snoozed" ? "sleeping" : place === "working" && (session.snapshot?.activity === "running" || session.state === "starting") ? "running" : "background"}`} aria-hidden="true" />}
		{/* A row clicked with the mouse (detail is 0 from the keyboard) keeps no focus: any key pressed later, even Shift, would put the ring on it. */}
		<button type="button" className="inbox-open" aria-current={shown ? "true" : undefined} onClick={event => { if (event.detail) event.currentTarget.blur(); show(item); }}>
			<span className="inbox-name">{group && <GroupMark group={group} />}<strong>{title}</strong>{line !== undefined && <span>{line}</span>}</span>
			<small>{question && place === "needs" && <b>?</b>}{[why, time].filter(Boolean).join(" · ")}</small>
			{(before || bold || after) && <span className="inbox-said">{before}{before && " "}{bold && <b>{bold}</b>}{bold && after && " "}{after}</span>}
		</button>
		{answers.length > 0 && <div className="inbox-answers">{answers.map(choice => <button type="button" key={choice.title} title={choice.about} disabled={answering} onClick={() => void answer(choice.answer)}>{choice.title}</button>)}</div>}
		{place === "snoozed" && <button type="button" className="icon-button inbox-back" aria-label={`Bring back ${title}`} title="Bring back" onClick={() => inbox.bringBack(item)}><Icon name="rewind" /></button>}
	</li>;
}

/** When a conversation put off comes back. */
function snoozeTimes(now = new Date()): { label: string; until: number }[] {
	const at = (days: number, hour: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour).getTime(), monday = (8 - now.getDay()) % 7 || 7;
	return [{ label: "In an hour", until: now.getTime() + 60 * MINUTE }, ...(now.getHours() < 17 ? [{ label: "This evening", until: at(0, 18) }] : []),
		{ label: "Tomorrow", until: at(1, 8) }, { label: monday === 1 ? "In a week" : "Monday", until: at(monday === 1 ? 7 : monday, 8) }];
}
/** For the conversation opened from the list, in its top bar: snooze it or tick it off while it waits for him, and on a computer go on to the next, make it the whole page or close it. */
export function InboxActions({ item, phone, next, tick, snooze, reply, whole, leave }: {
	/** Its row among those that wait for him, if it has one. */ item?: Item; phone: boolean; /** Opens the next that waits, if there is one. */ next?: () => void;
	tick: () => void; snooze: (until: number) => void; /** Puts the cursor in its message box. */ reply: () => void; whole: () => void; /** Goes back to the list. */ leave: () => void;
}) {
	const menu = useAnchoredPopover("inbox-snooze", false, 210), className = phone ? "icon-button" : "header-chip";
	useKeys({ r: reply, o: whole, ...(item ? { e: tick, s: () => menu.trigger.current?.click() } : {}) });
	return <div className="inbox-actions">
		{item && <><button type="button" ref={menu.trigger} className={className} popoverTarget={menu.id} aria-haspopup="menu" aria-expanded={menu.open} aria-label="Snooze" title="Snooze (S): off the list until a time, or until it asks something new">
			<Icon name="clock" />{!phone && <>Snooze <kbd>S</kbd></>}</button>
		<div ref={menu.panel} id={menu.id} popover="auto" className="delivery-menu" role="menu" aria-label="Snooze" onBeforeToggle={menu.beforeToggle} onToggle={menu.toggle} onKeyDown={menu.menuKeyDown}>
			{menu.open && snoozeTimes().map((time, index) => <button type="button" role="menuitem" key={time.label} tabIndex={-1} data-autofocus={index === 0 ? true : undefined}
				onClick={() => { menu.close(); snooze(time.until); }}><span><strong>{time.label}</strong></span><small>{whenLabel(time.until)}</small></button>)}
		</div></>}
		{phone ? item && <button type="button" className="icon-button" aria-label="Tick off" title="Tick it off" onClick={tick}><Icon name="check" /></button> : <>
			{next && <button type="button" className="header-chip" title="The next that waits for you (J)" onClick={next}>Next <kbd>J</kbd></button>}
			<button type="button" className="icon-button" aria-label="Open as the whole page" title="Open as the whole page (O)" onClick={whole}><Icon name="expand" /></button>
			<button type="button" className="icon-button" aria-label="Close" title="Close (Esc)" onClick={leave}><Icon name="close" /></button></>}
	</div>;
}

/** Those that wait for him, as they are listed. Looking at the one he opened (`opened`: as it was listed then; `session`: as it is) takes it off, but not before he leaves it. */
export function waitingItems({ places }: Inbox, opened: Item | undefined, session: WorkspaceSession | undefined): Item[] {
	const { needs, finished } = places, listed = Object.values(places).some(items => items.some(item => item.session.key === opened?.session.key));
	if (!opened || !session || listed) return [...needs, ...finished];
	const { news } = session, held: Item = { session, place: news?.asks || news?.error ? "needs" : "finished", at: news?.at ?? opened.at, questions: [] };
	return held.place === "needs" ? [...withItem(needs, held), ...finished] : [...needs, ...withItem(finished, held)];
}

interface ListProps {
	host: WorkspaceState; inbox: Inbox; /** The key of the group whose agents it lists, all when empty. */ group: string;
	waiting: Item[]; /** The key of the conversation open beside it. */ opened?: string;
	show: (item: Item) => void; tick: (items: readonly Item[]) => void; report: (error: string) => void;
}
/** Those that wait for him and those at work, a row each; the rest stand behind one line. */
function Rows({ host, group, waiting, opened, ...rest }: ListProps) {
	const [all, setAll] = useState(false), groups = conversationGroups(host), chosen = groups.some(item => item.key === group), { places: { working, waiting: later, snoozed }, last } = rest.inbox, list = useRef<HTMLDivElement>(null);
	useEffect(() => { if (opened) list.current?.querySelector(`[data-key="${CSS.escape(opened)}"]`)?.scrollIntoView({ block: "nearest" }); }, [opened]);
	const rows = (items: Item[], label: string) => items.length > 0 && <ul aria-label={label}>{items.map(item => <Row key={item.session.key} item={item} shown={item.session.key === opened} {...rest}
		group={chosen ? undefined : groups.find(group => group.items.some(member => member.key === item.session.key))} />)}</ul>;
	return <>
		<div className="inbox-rows" ref={list}>
			{rows(waiting, "Waiting for you") || <p className="muted">Nothing waits for you.</p>}
			{rows(working, "Working")}
			{later.length + snoozed.length > 0 && <button type="button" className="resting-toggle" aria-expanded={all} onClick={() => setAll(!all)}><Icon name="chevron" />
				<span>{[later.length && `${later.length} waiting for a time or a watch`, snoozed.length && `${snoozed.length} snoozed`].filter(Boolean).join(" · ")}</span></button>}
			{all && rows([...snoozed, ...later], "Not now")}
		</div>
		{last && <div className="inbox-undo" role="status"><span>{last.text}</span><button type="button" onClick={last.undo}>Undo</button></div>}
	</>;
}
/** What waits for the user across every agent and what each is doing, in Home's side column. */
export function HomeAgents({ active, next, ...list }: ListProps & { /** Home is the page on show. */ active: boolean; /** Opens the one after (1) or before (-1) the open one. */ next: (by: 1 | -1) => void }) {
	const { inbox: { places: { working }, last }, waiting, host, group, tick } = list, finished = waiting.filter(item => item.place === "finished"), chosen = conversationGroups(host).find(item => item.key === group);
	useKeys(active ? { j: () => next(1), k: () => next(-1), z: last?.undo } : {});
	return <section className="home-agents" aria-label="Agents">
		<header title="Keys: J and K go to the next and the one before, R replies, E ticks off, S snoozes, Z takes it back, Esc closes"><Icon name="send-now" /><strong>{chosen ? `Agents in ${chosen.name}` : "Agents"}</strong>
			<small>{[waiting.length && `${waiting.length} waiting`, working.length && `${working.length} working`].filter(Boolean).join(" · ")}</small>
			{finished.length > 1 && <button type="button" title={`Tick off the ${finished.length} that have finished`} onClick={() => tick(finished)}>Tick all</button>}</header>
		<Rows {...list} />
	</section>;
}
/** The same as a page, on a phone. */
export function InboxPage({ openNavigation, ...list }: ListProps & { openNavigation: () => void }) {
	const chosen = conversationGroups(list.host).find(item => item.key === list.group);
	return <section className="inbox" aria-label="Inbox">
		<header className="topbar"><button type="button" className="icon-button mobile-nav" aria-label="Open navigation" onClick={openNavigation}>☰</button>
			<div className="conversation-heading"><strong>Inbox</strong></div>{chosen && <small>{chosen.name}</small>}</header>
		<Rows {...list} />
	</section>;
}
