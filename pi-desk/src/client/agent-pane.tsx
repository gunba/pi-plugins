import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { UiAction, UiConversation } from "../../../pi-ui/index.ts";
import type { ChatMessage, HistoryPage, SessionView, ViewSnapshot, WorkerCommand } from "../shared/protocol.ts";
import { api } from "./connection.ts";
import { useConfirmation } from "./confirmation.tsx";
import { composerKey, deliveryPreferenceKey, readDelivery, type Delivery } from "./composer-keys.ts";
import { DeliveryControl } from "./delivery-control.tsx";
import { TranscriptView } from "./transcript-view.tsx";
import { ViewPreviews } from "./view-previews.tsx";
import { transcriptKey, type CachedMessage } from "./state.ts";
import { agentInventory, type AgentRow } from "./agent-inventory.ts";
import { reportDeskError } from "./desk-status.ts";
import { WorkspaceActions } from "./workspace-actions.tsx";
import { ActionMenu } from "./action-menu.tsx";
import { activityLabel } from "./activity.ts";

const data = (view: ViewSnapshot) => view.data as UiConversation;
const empty: CachedMessage[] = [];
type Receipt = { id: string; activation: string; generation: string; command: WorkerCommand };

/**
 * The agents a conversation started: a plain list, working ones first, that opens one agent's conversation in the
 * pane, with a way back to the list. The pane opens on the list unless it was opened for a particular agent.
 */
export function AgentPane({ session, context, views, history, focused, choose, connected, epoch, messages, onLatest, renderMessage, answer, openView }: {
	context: string;
	session: SessionView; views: ViewSnapshot[]; history?: ViewSnapshot;
	focused: string; choose: (id: string) => void; connected: boolean; epoch: number;
	messages: Record<string, CachedMessage[]>; onLatest: (source: string | undefined, page: HistoryPage) => void;
	renderMessage: (message: ChatMessage, source: string, results: Record<string, ChatMessage>, thinking?: ChatMessage[], traceContinues?: boolean) => ReactNode; answer: (id: string) => void;
	openView: (id: string) => void;
}) {
	const [search, setSearch] = useState(""), [failed, setFailed] = useState("");
	const requested = useRef(new Set<string>()), pane = useRef<HTMLDivElement>(null);
	const confirmation = useConfirmation(`${session.key}:${session.activation}:${session.ui?.generation}:${connected}`);
	const { current, history: previous, historyView } = agentInventory([...views, ...(history ? [history] : [])]);
	const selected = views.find(view => view.id === focused);
	const matches = (row: AgentRow) => `${row.title} ${row.subtitle ?? ""}`.toLowerCase().includes(search.toLowerCase());
	// A working agent that asked a question shows that, as its conversation does.
	const asking = (view: ViewSnapshot) => !!data(view).scope && !!session.ui?.interactions.some(question => question.scope?.id === data(view).scope);
	const working = current.map(view => ({ id: view.id, title: view.title, subtitle: data(view).activity, status: asking(view) ? "waiting" : data(view).status, view }));
	// What the pane shows now, for an action sent after its confirmation: agents' activity changes the view meanwhile.
	const latest = useRef({ historyView, connected, generation: session.ui?.generation });
	latest.current = { historyView, connected, generation: session.ui?.generation };
	const manage = async (action: UiAction) => {
		if (!historyView || !session.ui || !connected || historyView.working) return;
		if (action.destructive && !await confirmation.request({ title: `${action.label}?`, context, accept: action.label,
			body: <p>Changes this conversation's agent launch settings. Existing agents keep their saved settings.</p> })) return;
		const { historyView: view, connected: online, generation } = latest.current;
		if (!view || !online || !generation || view.working || !view.actions?.some(item => item.id === action.id)) return;
		try { await api(`/sessions/${session.key}/command`, { id: crypto.randomUUID(), generation,
			command: { kind: "action", view: view.id, revision: view.revision, action: action.id } }); }
		catch (error) { reportDeskError(error); }
	};
	// A finished agent's conversation is loaded from its saved history when it is first opened.
	const open = async (row: AgentRow) => {
		choose(row.id);
		if (row.view || !row.action || !historyView || !connected || !session.ui) return;
		requested.current.add(row.id); setFailed("");
		try {
			await api(`/sessions/${session.key}/command`, { id: crypto.randomUUID(), generation: session.ui.generation,
				command: { kind: "action", view: historyView.id, revision: historyView.revision, action: row.action.id } });
		} catch (error) { reportDeskError(error); setFailed(row.id); }
	};
	useEffect(() => {
		const row = previous.find(row => row.id === focused);
		if (!selected && row && connected && !requested.current.has(focused)) {
			requested.current.add(focused); void open(row);
		}
	}, [focused, selected, historyView, connected]);
	// Moving between the list and a conversation keeps the keyboard in the pane, unless it is elsewhere. A layout effect,
	// so that it runs before the panel's own, which would otherwise focus the panel's heading.
	useLayoutEffect(() => {
		const active = document.activeElement;
		if (active && active !== document.body && !pane.current?.contains(active)) return;
		pane.current?.querySelector<HTMLElement>(focused ? ".agent-back" : ".agent-row")?.focus({ preventScroll: true });
	}, [focused]);
	// A finished agent's conversation arrives a moment after it is asked for.
	const loading = !selected && failed !== focused && previous.some(row => row.id === focused);
	if (focused) return <div className="agent-pane" ref={pane}>
		{selected && session.ui ? <AgentConversation key={`${selected.id}:${session.ui.generation}`} session={session} context={context} view={selected}
			connected={connected} epoch={epoch} messages={messages} onLatest={onLatest} renderMessage={renderMessage} answer={answer} back={() => choose("")} openView={openView} />
			: <><header className="agent-conversation-heading"><button type="button" className="agent-back" onClick={() => choose("")}>← Agents</button></header>
				<p className="muted">{loading ? "Opening its conversation…" : "This agent's conversation isn't available."}</p></>}
		{confirmation.dialog}
	</div>;
	return <div className="agent-pane" ref={pane}>
		<div className="agent-toolbar">
			{working.length + previous.length > 12 && <input aria-label="Find an agent" placeholder="Find an agent" value={search} onChange={event => setSearch(event.target.value)} />}
			{historyView && <WorkspaceActions view={historyView} disabled={!connected || !!historyView.working} invoke={action => void manage(action)} />}
		</div>
		<div className="agent-lists">
			<AgentList rows={working.filter(matches)} label="Working" empty={search ? "No working agents match." : "No agents are working."} open={row => void open(row)} activity />
			{previous.length > 0 && <>
				<h3 className="agent-section">Finished</h3>
				<AgentList rows={previous.filter(matches)} label="Finished" empty="No finished agents match." open={row => void open(row)} />
			</>}
		</div>
		{confirmation.dialog}
	</div>;
}

/** An agent's state in words; the runtime's own names for a finished or stopped agent mean nothing to Jordan. */
function agentState(status: string): string {
	return status === "settled" ? "Finished" : status === "aborted" ? "Stopped" : activityLabel(status);
}

/** What a row says of an agent's state: only what needs a look, since its place in the list says the rest. */
function rowState(status: string): string {
	return ["waiting", "attention", "error", "failed", "interrupted", "aborted"].includes(status) ? agentState(status) : "";
}

/** Agents as rows of a name and what they are doing; a working agent's activity shows under its name. */
function AgentList({ rows, label, empty, open, activity = false }: {
	rows: AgentRow[]; label: string; empty: string; open: (row: AgentRow) => void; activity?: boolean;
}) {
	if (!rows.length) return <p className="muted agent-empty">{empty}</p>;
	return <ul className="agent-rows" aria-label={label}>
		{rows.map(row => <li key={row.id}><button type="button" className="agent-row" title={row.subtitle} onClick={() => open(row)}>
			<span className={`status-dot ${row.status}`} /><span className="agent-row-text"><strong>{row.title}</strong>
				{activity && row.subtitle && <small>{row.subtitle}</small>}</span>
			{rowState(row.status) && <span className="agent-row-status">{rowState(row.status)}</span>}</button></li>)}
	</ul>;
}

function AgentConversation({ session, context, view, connected, epoch, messages, onLatest, renderMessage, answer, back, openView }: {
	context: string;
	session: SessionView; view: ViewSnapshot; connected: boolean; epoch: number; messages: Record<string, CachedMessage[]>;
	onLatest: (source: string | undefined, page: HistoryPage) => void; renderMessage: (message: ChatMessage, source: string, results: Record<string, ChatMessage>, thinking?: ChatMessage[], traceContinues?: boolean) => ReactNode;
	answer: (id: string) => void;
	back: () => void;
	openView: (id: string) => void;
}) {
	const item = data(view), source = item.transcript;
	const key = `pi-desk:agent-draft:${session.key}:${view.id}`, receiptKey = `${key}:receipt`;
	const [draft, setDraft] = useState(() => localStorage.getItem(key) ?? "");
	const [receipt, setReceipt] = useState<Receipt | undefined>(() => {
		try { return JSON.parse(localStorage.getItem(receiptKey) ?? "null") ?? undefined; } catch { return undefined; }
	});
	const [sending, setSending] = useState(false), [latest, setLatest] = useState(0), [facts, setFacts] = useState(false);
	const inFlight = useRef(false), live = useRef(true);
	const currentView = useRef(view); currentView.current = view;
	useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
	const confirmation = useConfirmation(`${session.key}:${session.activation}:${session.ui!.generation}:${view.id}:${connected}`);
	const actions = view.actions ?? [], messaging = actions.filter(action => action.input === "message");
	const primary = messaging.find(action => action.delivery === "steer") ?? messaging[0];
	const followup = messaging.find(action => action.delivery === "followUp");
	const questions = item.scope ? session.ui!.interactions.filter(question => question.scope?.id === item.scope) : [];
	const disabled = !connected || session.state !== "ready" || !!view.working || sending;
	const edit = (value: string) => { setDraft(value); localStorage.setItem(key, value); };
	const invoke = async (operation: Receipt) => {
		if (inFlight.current || !connected) return;
		inFlight.current = true; setSending(true);
		try {
			await api(`/sessions/${session.key}/command`, { id: operation.id, generation: operation.generation, command: operation.command });
			if (!live.current) return;
			localStorage.removeItem(receiptKey); setReceipt(undefined);
			const text = operation.command.kind === "action" ? operation.command.value : undefined;
			if (localStorage.getItem(key) === text) { localStorage.removeItem(key); setDraft(""); }
			setLatest(value => value + 1);
		} catch (error) { if (live.current) reportDeskError(error); }
		finally { inFlight.current = false; if (live.current) setSending(false); }
	};
	// "Send now" interrupts a conversation's own turn; an agent is steered instead.
	const [delivery, setDelivery] = useState<Delivery>(() => { const saved = readDelivery(localStorage); return saved === "now" ? "steer" : saved; });
	const busy = item.status === "running" || item.status === "working";
	const send = async (mode: Delivery) => {
		const action = mode === "followUp" ? followup ?? primary : primary;
		if (!action || disabled || inFlight.current || !draft.trim() || !session.activation) return;
		if (receipt && !await confirmation.request({ title: "Send as a new message?", context: `${context} · ${view.title}`, accept: "Send new message",
			body: <><p>The earlier delivery is not confirmed. Check this agent's transcript before sending again.</p><pre className="confirmation-preview">{draft.slice(0, 2000)}</pre></> })) return;
		if (!live.current || inFlight.current) return;
		const current = currentView.current;
		if (!current.actions?.some(candidate => candidate.id === action.id && candidate.input === "message")) {
			reportDeskError("This agent's controls changed. Check its current state before sending."); return;
		}
		const operation: Receipt = { id: crypto.randomUUID(), activation: session.activation, generation: session.ui!.generation,
			command: { kind: "action", view: view.id, revision: current.revision, action: action.id, value: draft } };
		try { localStorage.setItem(receiptKey, JSON.stringify(operation)); setReceipt(operation); await invoke(operation); }
		catch (error) { reportDeskError(error); }
	};
	const control = async (action: UiAction) => {
		if (disabled) return;
		if (action.destructive && !await confirmation.request({ title: `${action.label}?`, context: `${context} · ${view.title}`, accept: action.label,
			body: <p>Stops this agent's current work. Other agents keep running. Queued tasks stay saved.</p> })) return;
		if (!live.current) return;
		const current = currentView.current;
		if (!current.actions?.some(candidate => candidate.id === action.id)) { reportDeskError("This agent's controls changed."); return; }
		try { await api(`/sessions/${session.key}/command`, { id: crypto.randomUUID(), generation: session.ui!.generation,
			command: { kind: "action", view: view.id, revision: current.revision, action: action.id } }); }
		catch (error) { if (live.current) reportDeskError(error); }
	};
	return <div className="agent-conversation">
		<header className="agent-conversation-heading"><button type="button" className="agent-back" aria-label="All agents" title="All agents" onClick={back}>←</button>
			<span className={`status-dot ${questions.length ? "waiting" : item.status}`} />
			<h3 title={view.title}>{view.title}</h3>
			<span className="agent-current-status">{questions.length ? "Needs input" : agentState(item.status)}{item.activity ? ` · ${item.activity}` : ""}</span>
			<button type="button" className="quiet-action" aria-expanded={facts} onClick={() => setFacts(!facts)}>Details</button>
			<ActionMenu actions={actions.filter(action => !action.input)} disabled={disabled} invoke={action => void control(action)} label="Agent controls" /></header>
		{facts && <div className="agent-facts"><p>{item.subtitle}</p>
			<dl className="detail-fields">{item.fields?.map(field => <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}</dl>
			{item.scope && <ViewPreviews views={session.ui!.views.filter(view => view.scope?.id === item.scope)} open={openView} />}
		</div>}
		{(item.error || view.actionError) && <p className="error-text" role="alert">{view.actionError || item.error}</p>}
		{view.working && <p className="muted" role="status">{view.working}…</p>}
		{questions.map(question => <button type="button" className="question-banner" key={question.id} onClick={() => answer(question.id)}>
			{question.form.title}<span>Answer →</span>
		</button>)}
		{source ? <TranscriptView key={source} session={session.key} source={source} generation={session.ui!.generation}
			connected={connected && session.state === "ready"} epoch={epoch} messages={messages[transcriptKey(session.key, source)] ?? empty}
			onLatest={onLatest} renderMessage={(message, results, thinking, traceContinues) => renderMessage(message, source, results, thinking, traceContinues)} latestRequest={latest} />
			: <p className="muted">This agent has no available transcript.</p>}
		{receipt && <div className="agent-receipt" role="status">
			<p>{sending ? "Confirming message admission…" : "Delivery is not confirmed. The draft is retained; check the transcript before sending again."}</p>
			<button type="button" disabled={disabled || receipt.activation !== session.activation} onClick={() => void invoke(receipt)}>Check delivery</button>
			<button type="button" disabled={sending} onClick={() => void (async () => {
				if (!await confirmation.request({ title: "Discard this draft?", context: `${context} · ${view.title}`, accept: "Discard draft",
					body: <p>This removes the local draft and delivery notice. It cannot cancel a message already accepted.</p> })) return;
				localStorage.removeItem(receiptKey); localStorage.removeItem(key); setReceipt(undefined); setDraft("");
			})()}>Discard draft</button>
		</div>}
		{(messaging.length > 0 || draft || receipt) && <form className="composer agent-composer"
			onSubmit={event => { event.preventDefault(); void send(delivery); }}>
			<textarea aria-label={`Message ${view.title}`} placeholder={primary ? `Message ${view.title}…` : "This agent cannot receive messages now"}
				value={draft} disabled={sending} rows={2} maxLength={1_000_000} onChange={event => edit(event.target.value)}
				onKeyDown={event => {
					const action = composerKey({ key: event.key, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
						shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing }, matchMedia("(pointer:fine)").matches, delivery);
					if (!action) return;
					event.preventDefault();
					if (action === "newline") {
						const editor = event.currentTarget, start = editor.selectionStart;
						edit(`${draft.slice(0, start)}\n${draft.slice(editor.selectionEnd)}`);
						requestAnimationFrame(() => editor.setSelectionRange(start + 1, start + 1));
					} else void send(action);
				}} />
			<div className="composer-controls"><div className="send-controls">
				{/* The main message box's send control and saved default; an agent has no "send now". */}
				<DeliveryControl value={delivery} scope={`${session.key}:${view.id}`} busy={busy} canSendNow={false} send={value => void send(value)}
					choose={value => { setDelivery(value); localStorage.setItem(deliveryPreferenceKey, value); }}
					disabled={disabled || !draft.trim() || !primary} />
			</div></div>
		</form>}
		{confirmation.dialog}
	</div>;
}
