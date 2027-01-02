import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { HomeApp, HomeMessage, HomeSnapshot, HomeWork } from "../shared/home.ts";
import type { ChatMessage } from "../shared/protocol.ts";
import { MessageView } from "./message-view.tsx";
import { api } from "./connection.ts";
import { sessionKey, type WorkspaceState } from "./workspace.ts";
import { HomeBoard, type ChatPlace } from "./home-board.tsx";
import { watchTitle } from "./home-lines.ts";
import { DashboardLinks } from "./dashboards.tsx";
import { HOUR_MINUTE, localDateTime, localTime } from "./local-format.ts";
import { Icon } from "./icons.tsx";
import { Modal, SurfaceFrame, useMedia } from "./surfaces.tsx";
import { dragPaneWidth, resetPaneWidth } from "./pane-width.ts";
import { AttachmentList, useAttachments } from "./attachments.tsx";
import { CommentLabels, CommentTool, useComments, withComments } from "./comments.tsx";
import { DictationButton, dictationComputer, withDictation } from "./dictation.tsx";
import { withDictationNote } from "../shared/dictation-note.ts";
import { CallEntry, CallLines, useHomeCall } from "./home-voice.tsx";
import { CallStrip } from "./call-strip.tsx";
import { voiceCall } from "./voice-call.ts";
import "./home.css";

const referenceKey = (computer: string | undefined, key: string) => computer ? sessionKey(computer, key) : key;
const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
interface Pending { id: string; text: string; attachments?: string[]; files: string[]; draft: string }
const EMPTY: HomeSnapshot = { messages: [], busy: false };
/** What Home asks of the message box: take back a message that was not sent, or let go of one that was. */
interface ComposerControl { restore: (text: string) => void; clearIf: (text: string) => void; focus: () => void }

/** The next snapshot, keeping the previous objects where nothing changed, so only what changed renders again. */
function shared(previous: HomeSnapshot, next: HomeSnapshot): HomeSnapshot {
	const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
	const known = new Map(previous.messages.map(message => [message.id, message]));
	const messages = next.messages.map(message => { const old = known.get(message.id); return old && same(old, message) ? old : message; });
	return { ...next,
		messages: messages.length === previous.messages.length && messages.every((message, index) => message === previous.messages[index]) ? previous.messages : messages,
		work: same(previous.work, next.work) ? previous.work : next.work, watches: same(previous.watches, next.watches) ? previous.watches : next.watches };
}

interface Props {
	/** Whether Home is the page on show. Behind another page it stays open, so that going back shows it as it was. */
	shown: boolean;
	host: WorkspaceState; connected: boolean; openConversation: (key: string, view?: string) => void; openNavigation: () => void;
	/** Opens the Dashboards page: with the one just chosen, or the list. */
	openDashboards: (chosen: boolean) => void;
	/** The agents that wait for Jordan and those at work, in the side column. On a phone there is none, and `needs` counts those of the inbox that need him. */
	agents?: ReactNode; needs: number; openInbox: () => void;
	/** An agent opened from that list covers part of the page. */
	covered: boolean;
	/** Opens the dialog for a new conversation, whose message box then holds this text. */
	startConversation: (text: string) => Promise<boolean>;
	/** Changes when a notification from Home was pressed: a phone then opens the conversation too. */
	notified: number;
}

/** The computer Home runs on, and whether it can be reached. */
function homeComputer({ host, connected }: Pick<Props, "host" | "connected">) {
	const server = host.computers?.find(computer => computer.teleport?.hold);
	return { computer: server?.id, online: host.computers ? !!server?.connected : connected };
}

/** Behind another page, Home follows only whether its computer can be reached; it takes in the rest when it is shown. */
export const Home = memo(HomePage, (was, now) => {
	if (was.shown || now.shown) return false;
	const before = homeComputer(was), after = homeComputer(now);
	return before.computer === after.computer && before.online === after.online;
});

function HomePage({ shown, host, connected, openConversation, openDashboards, agents, needs, openInbox, covered, openNavigation, startConversation, notified }: Props) {
	const phone = useMedia("(max-width: 760px)");
	const { computer, online } = homeComputer({ host, connected });
	const [snapshot, setSnapshot] = useState<HomeSnapshot>(EMPTY);
	// The snapshot this view shows; a poll that names it gets only "unchanged" back when nothing changed.
	const revision = useRef<string | undefined>(undefined);
	const accept = (next: HomeSnapshot) => { if (next.unchanged) return; revision.current = next.revision; setSnapshot(previous => shared(previous, next)); };
	const [error, setError] = useState(""), [busy, setBusy] = useState(false);
	const [discardPending, setDiscardPending] = useState(false);
	const storageKey = `pi-desk:home:${computer ?? "local"}`;
	const [pending, setPending] = useState<Pending>(), [outboxReady, setOutboxReady] = useState(false);
	const pendingRef = useRef(pending); pendingRef.current = pending;
	const composer = useRef<ComposerControl>(null);
	const epoch = useRef(0), posting = useRef(false);
	/** Page saves made; a poll that a save overtook brings the page from before it, so its snapshot is dropped. */
	const pageSaves = useRef(0);
	const key = snapshot.session ? referenceKey(computer, snapshot.session) : undefined;
	const session = host.sessions.find(item => item.key === key);
	// While Home sleeps they wait for the message, which opens it.
	const comments = useComments(storageKey);
	const attachments = useAttachments(storageKey, setError, online && key && session?.state === "ready" && session.activation
		? { session: key, send: command => api(`/sessions/${key}/uploads`, { activation: session.activation, command }) } : undefined);
	const latest = snapshot.messages.filter(message => message.role === "assistant").at(-1);
	const [app, setApp] = useState<HomeApp>();
	const appRevision = snapshot.app;
	useEffect(() => {
		if (!online || !appRevision || app?.revision === appRevision) return;
		let wanted = true;
		api<HomeApp>("/home/app", undefined, computer).then(next => { if (wanted) setApp(next); }, error => { if (wanted) setError(failure(error)); });
		return () => { wanted = false; };
	}, [appRevision, online, computer, shown]);
	const question = !!session?.ui?.interactions.length, { call, talk } = useHomeCall({ snapshot, app, question, computer, online, accept });
	// The page takes a moment to load and then says where the conversation goes, so Home appears when it has, and all at
	// once. It waits no longer than this, since the message box works without the page.
	const [drawn, setDrawn] = useState(false), draw = useCallback(() => setDrawn(true), []);
	useEffect(() => { const timer = setTimeout(draw, 2000); return () => clearTimeout(timer); }, []);
	// On a phone the conversation is a page of its own over the dashboard, opened by a button.
	const [talking, setTalking] = useState(false);
	useEffect(() => { if (!shown || !phone) setTalking(false); }, [shown, phone]);
	useEffect(() => { if (notified && phone) setTalking(true); }, [notified]);
	// Elsewhere it is in a side column, under the agents. The dashboard says where it leaves room for that, and it stands beside one that doesn't.
	const [place, setPlace] = useState<ChatPlace>(), root = useRef<HTMLDivElement>(null);
	// What covers the page leaves that column free (home.css .over-home).
	useLayoutEffect(() => {
		const style = root.current?.parentElement?.style;
		if (place) style?.setProperty("--home-column", `${root.current!.clientWidth - place.x}px`); else style?.removeProperty("--home-column");
	}, [place]);
	// Closed there, only its latest reply shows above the box.
	const [chatOpen, setChatOpen] = useState(() => { try { return (localStorage.getItem("pi-desk:home:chat") ?? "open") === "open"; } catch { return true; } });
	const logShown = phone ? talking : chatOpen;
	const toggleChat = () => setChatOpen(open => { try { localStorage.setItem("pi-desk:home:chat", open ? "closed" : "open"); } catch { /* Kept for this visit. */ } return !open; });
	// A message on its way shows in the log at once, until the log has it.
	const outgoing = pending && !snapshot.messages.some(message => message.id === pending.id) ? pending : undefined;
	// The log follows new messages while it is at its end; reading further up, it stays put. Its length is capped, so
	// the newest message, not the count, says when there is something new.
	const log = useRef<HTMLDivElement>(null), follow = useRef(true);
	const newest = snapshot.messages.at(-1)?.id;
	useLayoutEffect(() => { if (shown && logShown) follow.current = true; }, [shown, logShown]);
	useLayoutEffect(() => { const node = log.current; if (logShown && node && follow.current) node.scrollTop = node.scrollHeight; }, [logShown, newest, snapshot.busy, outgoing, shown, call?.lines]);
	const loaded = useRef<string>(undefined);
	useEffect(() => {
		const generation = ++epoch.current;
		if (loaded.current !== storageKey) { loaded.current = storageKey; setSnapshot(EMPTY); setApp(undefined); revision.current = undefined; }
		setError(""); setBusy(false);
		setOutboxReady(false); pendingRef.current = undefined; setPending(undefined);
		try {
			const restored = JSON.parse(localStorage.getItem(`${storageKey}:pending`) ?? "null") ?? undefined;
			if (restored && (typeof restored.id !== "string" || typeof restored.text !== "string" || typeof restored.draft !== "string" || !Array.isArray(restored.files))) throw Error("Invalid Home outbox.");
			pendingRef.current = restored; setPending(restored); setOutboxReady(true);
		}
		catch { setError("Saved Home messages could not be read. Check this device's storage before sending."); }
		let timer: ReturnType<typeof setTimeout>, failed = false;
		const poll = async () => {
			try {
				if (online) {
					const saves = pageSaves.current;
					const next = await api<HomeSnapshot>(revision.current ? `/home?known=${revision.current}` : "/home", undefined, computer);
					if (epoch.current === generation && pageSaves.current === saves) accept(next);
					if (epoch.current === generation && failed) { failed = false; setError(""); }
				}
			}
			catch (error) { if (epoch.current === generation) { failed = true; setError(failure(error)); } }
			// On a call Jordan waits to hear the answer, whatever page is on show.
			if (epoch.current === generation) timer = setTimeout(poll, (document.hidden || !shown) && !voiceCall.read().call ? 10_000 : 1500);
		};
		void poll();
		return () => { epoch.current++; clearTimeout(timer); };
	}, [storageKey, online, shown]);
	// What Home said is read where its conversation shows: on a phone, once that is open. On a call he hears it.
	const calling = !!call, reading = calling || shown && (!phone || talking), unread = !!session?.finished && (session.seen ?? 0) < session.finished;
	useEffect(() => {
		if (!reading || !key || !unread) return;
		const seen = () => { if (calling || !document.hidden && document.hasFocus()) void api(`/sessions/${key}/seen`, {}).catch(() => {}); };
		seen(); window.addEventListener("focus", seen); document.addEventListener("visibilitychange", seen);
		return () => { window.removeEventListener("focus", seen); document.removeEventListener("visibilitychange", seen); };
	}, [reading, calling, key, session?.finished, session?.seen]);
	const open = async () => { const generation = epoch.current, next = await api<HomeSnapshot>("/home/open", {}, computer);
		if (generation !== epoch.current) throw Error("The workspace server changed. Open Home again.");
		accept(next); return next; };
	/** The outbox's message reached Home: it leaves the outbox, and the box if it is still there. */
	const settle = async (input: Pending) => {
		localStorage.removeItem(`${storageKey}:pending`); setPending(undefined); pendingRef.current = undefined;
		composer.current?.clearIf(input.draft);
		await attachments.clear(input.files); setError("");
	};
	const deliver = async (input: Pending) => {
		if (!online || posting.current) return;
		posting.current = true; setBusy(true); const generation = epoch.current;
		try {
			const next = await api<HomeSnapshot>("/home/messages", { id: input.id, text: input.text, attachments: input.attachments }, computer);
			if (epoch.current !== generation) return;
			accept(next); await settle(input);
		} catch (error) { if (epoch.current === generation) setError(`${failure(error)} Your message is saved. Retry checks the same delivery; it will not send a second copy.`); }
		finally { posting.current = false; if (epoch.current === generation) setBusy(false); }
	};
	useEffect(() => { if (online && pendingRef.current) void deliver(pendingRef.current); }, [online, storageKey, shown]);
	// Home lists a message only once it has accepted it, so one in the log has arrived even if its reply was lost.
	useEffect(() => { if (pending && !outgoing && !posting.current) void settle(pending).catch(error => setError(failure(error))); }, [pending, outgoing]);
	/** Puts a message in the outbox and delivers it; true once the outbox holds it, so the box can let it go. */
	const send = async (text: string, dictated: boolean): Promise<boolean> => {
		if (busy || posting.current || !outboxReady) return false;
		if (pendingRef.current) { void deliver(pendingRef.current); return false; }
		if (!text.trim() && !attachments.files.length) return false;
		const generation = epoch.current;
		let uploaded: string[] = [];
		if (attachments.files.length) {
			setBusy(true);
			try {
				if (!online) throw Error("Reconnect the workspace server to upload these files. They are saved on this device.");
				const current = await open();
				const sessionId = referenceKey(computer, current.session!);
				uploaded = await attachments.upload(sessionId, command => api(`/sessions/${sessionId}/uploads`, { activation: current.activation, command }));
			} catch (error) { if (epoch.current === generation) setError(failure(error)); return false; }
			finally { if (epoch.current === generation) setBusy(false); }
			if (epoch.current !== generation) return false;
		}
		const input: Pending = { id: crypto.randomUUID(), text: dictated ? withDictationNote(text.trim()) : text.trim(), draft: text,
			attachments: uploaded, files: attachments.files.map(file => file.id) };
		try { localStorage.setItem(`${storageKey}:pending`, JSON.stringify(input)); }
		catch { setError("This device could not save the message, so it was not sent."); return false; }
		pendingRef.current = input; setPending(input); follow.current = true;
		void deliver(input);
		return true;
	};
	// Stable, so the page and the log don't render again while Jordan types.
	const current = useRef({ openConversation, computer, key }); current.current = { openConversation, computer, key };
	const openWork = useCallback((work: Pick<HomeWork, "id" | "computer" | "view">) => current.current.openConversation(referenceKey(work.computer ?? current.current.computer, work.id), work.view), []);
	const startWith = useRef(startConversation); startWith.current = startConversation;
	const start = useCallback((text: string) => startWith.current(text), []);
	const ask = useCallback(async (text: string) => {
		const next = await api<HomeSnapshot>("/home/messages", { id: crypto.randomUUID(), text }, current.current.computer);
		follow.current = true; accept(next);
	}, []);
	const sendTo = useCallback(async (to: Pick<HomeWork, "id" | "computer">, text: string) => {
		await api("/sessions/" + referenceKey(to.computer ?? current.current.computer, to.id) + "/message", { id: crypto.randomUUID(), text });
	}, []);
	const keep = useCallback(async (changes: Record<string, unknown>) => { await api("/home/state", { changes }, current.current.computer); }, []);
	const reportPage = useCallback((version: string, error?: string) => { void api("/home/app", { version, ...(error === undefined ? {} : { error }) }, current.current.computer).catch(() => {}); }, []);
	const openWatches = useCallback(() => { const { key, openConversation } = current.current; if (key) openConversation(key, "pi-watch"); }, []);
	/** Jordan's own change to his page, saved over the version he sees; a conflict leaves the page as it now is. */
	const changePage = useMemo(() => online ? async (text: string, version: string) => {
		const generation = epoch.current;
		try {
			pageSaves.current++;
			const next = await api<HomeSnapshot>("/home/page", { version, text }, computer);
			// A poll that started while this save was on its way can still bring the page from before it.
			pageSaves.current++;
			if (epoch.current === generation) { accept(next); setError(""); }
			return next.pageVersion;
		} catch (error) { if (epoch.current === generation) setError(failure(error)); throw error; }
	} : undefined, [online, computer]);
	const now = Date.now(), tonight = new Date(now).setHours(24, 0, 0, 0), work = snapshot.work ?? NONE;
	const wakes = (snapshot.watches ?? NONE).filter(watch => watch.at && watch.at > now && watch.at < tonight).sort((a, b) => a.at! - b.at!).slice(0, 4);
	const outgoingMessage = useMemo(() => outgoing && chatMessage({ id: outgoing.id, role: "user", text: outgoing.text, at: 0 }), [outgoing]);
	const failedInput = session?.inputs?.some(input => input.state === "failed" || input.state === "interrupted");
	const run = [session?.snapshot?.model?.name, snapshot.run && `$${snapshot.run.cost.toFixed(4)} last run`].filter(Boolean);
	const banner = (drawn && !online || error || snapshot.error) && <div className="connection-banner" role="status">{error || snapshot.error || (host.computers && !computer ? "Choose a workspace server under Computers → Keep conversation copies to use Home." : "Workspace server offline. Your canvas and draft stay here.")}</div>;
	const history = <button className="subtle-button" disabled={!key} onClick={() => {
		if (key && session) openConversation(key);
		else void open().then(next => { if (next.session) openConversation(referenceKey(computer, next.session)); }).catch(error => setError(failure(error)));
	}}>History</button>;
	const chat = <>
		{logShown && <div className="home-log" ref={log} role="log" aria-live="polite"
			onScroll={event => { const node = event.currentTarget; follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48; }}>
			{snapshot.messages.length || outgoingMessage || call ? snapshot.messages.map(message => message.call ? <CallEntry key={message.id} title={message.text} {...message.call} />
				: <MessageView key={message.id} message={chatMessage(message)} sessionKey={key ?? "home"} />)
				: <p className="home-log-empty">Ask Home to add, change or rearrange anything.</p>}
			{outgoingMessage && <div className="home-outgoing"><MessageView message={outgoingMessage} sessionKey={key ?? "home"} /></div>}
			{snapshot.busy && <p className="home-log-busy">Working…</p>}
			{!!call?.lines.length && <div className="call-live"><CallLines lines={call.lines} /></div>}
		</div>}
		{failedInput && <button className="question-banner" onClick={() => key && openConversation(key)}>A Home message needs review. Open history →</button>}
		{question && <button className="question-banner" onClick={() => key && openConversation(key)}><strong>Home needs your answer</strong><span>Open →</span></button>}
		{!logShown && latest && <LatestReply text={latest.text} />}
		{/* In the open log a message on its way shows itself; the status line is for problems, or when the log is hidden. */}
		{pending && (!logShown || !(online && busy)) && <div className="home-pending" role="status">{online ? busy ? "Sending…" : "Delivery not confirmed" : "Queued · offline"}<span><button className="text-button" disabled={!online || busy} onClick={() => void deliver(pending)}>Check delivery</button><button className="text-button" disabled={busy} onClick={() => setDiscardPending(true)}>Discard local attempt</button></span></div>}
		{shown && logShown && <CommentTool scope=".main-home" comments={comments} phone={phone} added={() => { if (!phone) composer.current?.focus(); }} />}
		<CommentLabels comments={comments} />
		<AttachmentList files={attachments.files} progress={attachments.progress} remove={id => attachments.remove(id)} disabled={busy || !!pending} />
		<HomeComposer key={storageKey} visible={shown && !covered} storageKey={storageKey} control={composer} ready={outboxReady} busy={busy} held={!!pending} attachments={attachments} commented={comments.list.length > 0}
			dictation={dictationComputer(host.computers, computer)} talk={talk} report={setError} send={async (text, dictated) => {
				const sent = await send(withComments(comments.list, text), dictated);
				if (sent) comments.clear();
				return sent;
			}} />
	</>;
	return <div ref={root} className={`main main-home${drawn ? " drawn" : ""}`} inert={!shown}>
		<header className="topbar home-topbar"><button className="icon-button mobile-nav" aria-label="Open navigation" onClick={openNavigation}>☰</button>
			<div className="conversation-heading"><strong>{localDateTime(now, phone ? { weekday: "short", day: "numeric", month: "short" } : { weekday: "long", day: "numeric", month: "long" })}</strong>
				{phone && needs > 0 && <button type="button" className="home-pill" onClick={openInbox}>{needs} need{needs === 1 ? "s" : ""} you</button>}</div>
			<DashboardLinks host={host} connected={connected} open={openDashboards} />
			{!phone && <><div className="home-next">{wakes.map(watch => <button key={watch.id} className="text-button" title={watch.title} onClick={openWatches}><b>{localTime(watch.at!, HOUR_MINUTE)}</b>{watchTitle(watch.title)}</button>)}</div>
				<div className="top-actions"><span className="home-run" title={snapshot.run ? `${snapshot.run.input} input · ${snapshot.run.output} output · ${snapshot.run.cacheRead} cached tokens` : undefined}>{run.map(line => <span key={line}>{line}</span>)}</span>
					{history}<button className={`icon-button${chatOpen ? " selected" : ""}`} aria-label={chatOpen ? "Hide the conversation" : "Show the conversation"} aria-pressed={chatOpen} onClick={toggleChat}><Icon name="chat" /></button></div></>}
			{phone && talk && <button type="button" className="icon-button home-voice" aria-label="Talk with Home by voice" onClick={talk}><Icon name="voice" /></button>}
			{phone && <button type="button" className={`home-talk${question || failedInput || pending ? " needs" : ""}`} aria-label={question ? "Home needs your answer" : unread ? "Talk to Home: new messages" : "Talk to Home"}
				onClick={() => setTalking(true)}><Icon name="chat" />Chat{(unread || question || failedInput || pending) && <i />}</button>}
		</header>
		{banner}
		<div className="home-body">
			<HomeBoard visible={shown} loaded={draw} page={snapshot.page ?? ""} version={snapshot.pageVersion} work={work} watches={snapshot.watches ?? NONE} app={app} save={changePage} chat={!phone} place={setPlace}
				open={openWork} openWatches={openWatches} ask={ask} send={sendTo} start={start} keep={keep} report={reportPage} />
			{!phone && <div className={`home-side${place ? " placed" : ""}`} style={place && { left: place.x, top: place.y, width: place.width, height: place.height }}>
				<div className="pane-resize" aria-hidden="true" title="Drag to resize · double-click for the usual width"
					onPointerDown={event => dragPaneWidth(event, event.currentTarget.parentElement, place ? "--home-side" : "--home-chat")} onDoubleClick={() => resetPaneWidth(place ? "--home-side" : "--home-chat")} />
				{agents}
				<section className={`home-chat${chatOpen ? "" : " folded"}`} aria-label="Talk to Home">{chat}</section>
			</div>}
		</div>
		{phone && shown && talking && <SurfaceFrame label="Talk to Home" className="home-talking" close={() => setTalking(false)}>
			<header className="topbar"><button type="button" className="icon-button" aria-label="Back to the dashboard" onClick={() => setTalking(false)}><Icon name="back" /></button>
				<div className="conversation-heading"><strong data-surface-heading tabIndex={-1}>Home</strong><span>{run.join(" · ")}</span></div><div className="top-actions">{history}</div></header>
			<CallStrip />{banner}{chat}
		</SurfaceFrame>}
		{shown && discardPending && <Modal title="Discard local attempt" close={() => setDiscardPending(false)}><p>This does not cancel a message already accepted by Home. Check History before sending another copy. Its text goes back to the message box.</p><div className="dialog-actions"><button onClick={() => setDiscardPending(false)}>Keep checking</button><button onClick={() => {
			try { localStorage.removeItem(`${storageKey}:pending`); if (pendingRef.current) composer.current?.restore(pendingRef.current.draft); pendingRef.current = undefined; setPending(undefined); setDiscardPending(false); }
			catch (error) { setError(failure(error)); }
		}}>Discard local attempt</button></div></Modal>}
	</div>;
}
const NONE: never[] = [];

/**
 * The message box, with its draft kept here so typing renders only the box. A sent message leaves it as soon as it is
 * in the outbox; one that can't be sent stays.
 */
function HomeComposer({ visible, storageKey, control, ready, busy, held, attachments, commented, dictation, talk, send, report }: {
	visible: boolean; storageKey: string; control: RefObject<ComposerControl | null>; ready: boolean; busy: boolean;
	/** A message is in the outbox: another waits until it is delivered or discarded. */
	held: boolean;
	attachments: ReturnType<typeof useAttachments>; /** Comments wait to go with the message. */ commented: boolean; dictation: ReturnType<typeof dictationComputer>;
	/** Starts a voice call, where one can be started now. */
	talk: (() => void) | undefined;
	send: (text: string, dictated: boolean) => Promise<boolean>; report: (error: string) => void;
}) {
	const [draft, setDraft] = useState(() => { try { return localStorage.getItem(`${storageKey}:draft`) ?? ""; } catch { return ""; } });
	const draftRef = useRef(draft), dictated = useRef(false), picker = useRef<HTMLInputElement>(null), editor = useRef<HTMLTextAreaElement>(null);
	const save = (text: string) => { setDraft(text); draftRef.current = text; try { localStorage.setItem(`${storageKey}:draft`, text); } catch { report("Your draft could not be saved on this device."); } };
	control.current = {
		restore: text => save(draftRef.current.trim() ? `${text}\n\n${draftRef.current}` : text),
		clearIf: text => { if (draftRef.current === text) save(""); },
		focus: () => editor.current?.focus({ preventScroll: true }),
	};
	useEffect(() => {
		const node = editor.current; if (node) { node.style.height = "auto"; node.style.height = `${Math.min(node.scrollHeight, 150)}px`; }
	}, [draft]);
	const submit = (text = draftRef.current) => {
		void send(text, dictated.current).then(sent => { if (!sent) return; dictated.current = false; if (draftRef.current === text) save(""); });
	};
	return <form className="home-compose" onSubmit={event => { event.preventDefault(); submit(); }} onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
		onDrop={event => { event.preventDefault(); if (!busy && !held) attachments.add(event.dataTransfer.files); }}>
		<input type="file" multiple hidden ref={picker} onChange={event => { if (event.target.files) attachments.add(event.target.files); event.target.value = ""; }} />
		<button type="button" className="icon-button" aria-label="Attach files" disabled={busy || held} onClick={() => picker.current?.click()}><Icon name="plus" /></button>
		<textarea ref={editor} rows={1} aria-label="Message Home" placeholder="Tell Desk what you need…" value={draft} maxLength={32_000} onChange={event => save(event.target.value)}
			onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); attachments.add(event.clipboardData.files); } }}
			onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }} />
		{/* It answers a shortcut anywhere in Desk, so it is there only while Home is. */}
		{visible && <DictationButton disabled={!ready || busy || held} computer={dictation} report={report} append={text => { dictated.current = true; save(withDictation(draftRef.current, text)); }}
			submit={text => { dictated.current = true; const next = withDictation(draftRef.current, text); save(next); submit(next); }} />}
		{/* With nothing to send, the button starts a call. */}
		{talk && !held && !draft.trim() && !attachments.files.length && !commented ? <button className="send-button" type="button" aria-label="Talk with Home by voice" title="Talk with Home by voice" onClick={talk}><Icon name="voice" /></button>
			: <button className="send-button" type="submit" aria-label="Send to Home" disabled={!ready || busy || held || (!draft.trim() && !attachments.files.length && !commented)}><Icon name="send" /></button>}
	</form>;
}

/** Home's latest reply, shown above the box while the conversation is hidden; parsed again only when it changes. */
const LatestReply = memo(function LatestReply({ text }: { text: string }) {
	return <div className="home-reply markdown" role="log" aria-live="polite"><Markdown remarkPlugins={[remarkGfm]}>{text}</Markdown></div>;
});

/** Home's messages in the main chat's own message view, one object per message so unchanged ones don't render again. */
const chatMessages = new WeakMap<HomeMessage, ChatMessage>();
function chatMessage(message: HomeMessage): ChatMessage {
	let chat = chatMessages.get(message);
	if (!chat) chatMessages.set(message, chat = { id: message.id, order: message.at, revision: 0, role: message.role, timestamp: message.at, blocks: [
		...(message.text ? [{ type: "text" as const, text: message.text }] : []),
		...(message.files?.length ? [{ type: "text" as const, text: `Attached ${message.files.join(", ")}` }] : [])] });
	return chat;
}
