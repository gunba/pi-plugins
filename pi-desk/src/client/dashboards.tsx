import { useRef, useState } from "react";
import type { DashboardView } from "../shared/dashboards.ts";
import { useConfirmation } from "./confirmation.tsx";
import { api, computerHere } from "./connection.ts";
import { Icon } from "./icons.tsx";
import { Loading } from "./loading.tsx";
import { useMedia } from "./surfaces.tsx";
import { conversationTitle, type WorkspaceState } from "./workspace.ts";
import "./dashboards.css";

const CHOSEN = "pi-desk:dashboard";
/** What a dashboard may do in its frame. It can't take this window elsewhere. */
const FRAME = "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";
interface Dashboard extends DashboardView { id: string; computer?: string; place: string; connected: boolean }

/** The dashboards of every computer: the list, and beside it the one chosen, in a frame. */
export function Dashboards({ host, connected, openConversation, openNavigation }: {
	host: WorkspaceState; connected: boolean; openConversation: (key: string) => void; openNavigation: () => void;
}) {
	const phone = useMedia("(max-width: 760px)");
	const [chosen, setChosen] = useState(() => localStorage.getItem(CHOSEN) ?? "");
	const [busy, setBusy] = useState(""), [error, setError] = useState("");
	const confirmation = useConfirmation("dashboards");
	// A dashboard answers on 127.0.0.1, so it opens only in a window on its computer. While the connection to that
	// computer is interrupted, computerHere doesn't know it, and the dashboard stays open.
	const here = computerHere(), window = useRef(here);
	if (here) window.current = here;
	const list = (computer: string | undefined, place: string, connected: boolean, items: DashboardView[] = []): Dashboard[] =>
		items.map(item => ({ ...item, id: `${computer ?? "local"}/${item.key}`, computer, place, connected }));
	const all = host.computers ? host.computers.flatMap(item => list(item.id, item.name, item.connected, item.dashboards)) : list(undefined, host.name, connected, host.dashboards);
	const shown = all.find(item => item.id === chosen) ?? all[0];
	const opens = shown && (window.current === undefined || window.current?.id === shown.computer);
	const agent = shown?.agent && host.sessions.find(item => item.agentId === shown.agent && item.computer === shown.computer);
	const places = [...new Set(all.map(item => item.place))];

	const act = async (item: Dashboard, action: "start" | "stop" | "remove") => {
		setBusy(item.id); setError("");
		try { await api("/dashboards", { key: item.key, action }, item.computer); }
		catch (failure) { setError(`${item.name}: ${failure instanceof Error ? failure.message : String(failure)}`); }
		finally { setBusy(""); }
	};
	const remove = async (item: Dashboard) => {
		if (await confirmation.request({ title: `Remove ${item.name}?`, context: `Dashboard on ${item.place}`, accept: "Remove",
			body: <p>Desk stops it and takes it off the list. Its files stay, and an agent can add it again.</p> })) await act(item, "remove");
	};
	/** Stop while it runs, otherwise Start: an icon in the list, with its word in the header. */
	const power = (item: Dashboard, className: string, word = false) => {
		const on = item.state === "running" || item.state === "starting", label = on ? "Stop" : "Start";
		return <button type="button" className={`dashboard-power ${className}`} aria-label={`${label} ${item.name}`} title={`${label} ${item.name}`} disabled={!item.connected || busy === item.id}
			onClick={() => void act(item, on ? "stop" : "start")}><Icon name={on ? "stop" : "play"} />{word && label}</button>;
	};
	const row = (item: Dashboard) => {
		const text = <><span className={`status-dot ${item.state === "running" ? "online" : item.state === "stopped" ? "offline" : item.state}`} title={item.state} />
			<span><strong>{item.name}</strong>{item.state === "failed" ? <small className="error-text">{["Not running", item.error?.split("\n")[0]].filter(Boolean).join(": ")}</small> : item.about && <small>{item.about}</small>}</span></>;
		return <li key={item.id} className={`dashboard-row${!phone && item === shown ? " selected" : ""}`}>
			{phone ? <div className="dashboard-name">{text}</div>
				: <button type="button" className="dashboard-name" aria-current={item === shown ? "true" : undefined}
					onClick={() => { setChosen(item.id); localStorage.setItem(CHOSEN, item.id); setError(""); }}>{text}</button>}
			{power(item, "icon-button")}
		</li>;
	};

	return <div className="dashboards">
		<section className="dashboard-list" aria-label="Dashboards">
			<header className="topbar"><button type="button" className="icon-button mobile-nav" aria-label="Open navigation" onClick={openNavigation}>☰</button>
				<div className="conversation-heading"><strong>Dashboards</strong></div></header>
			<div className="dashboard-rows">
				{places.map(place => <section key={place} aria-label={place}>
					{places.length > 1 && <h2>{place}</h2>}
					<ul>{all.filter(item => item.place === place).map(row)}</ul></section>)}
				{!all.length && <p className="muted">None yet. When an agent makes a page for you to look at, it goes here.</p>}
				{phone && all.length > 0 && <p className="muted">A dashboard opens in Desk on the computer that runs it.</p>}
				{phone && error && <p role="alert" className="error-text">{error}</p>}
			</div>
		</section>
		{!phone && shown && <section className="dashboard-view" aria-label={shown.name}>
			<header className="topbar">
				<div className="dashboard-heading"><strong>{shown.name}</strong>{shown.about && <span title={shown.about}>{shown.about}</span>}</div>
				<div className="top-actions">
					{agent && <button type="button" className="header-chip" title="Open the conversation that set it up" onClick={() => openConversation(agent.key)}><Icon name="chat" />{conversationTitle(agent)}</button>}
					{opens && shown.state === "running" && <a className="header-chip" href={shown.url} target="_blank" rel="noreferrer" title={`Open ${shown.url} in a tab`}><Icon name="expand" />Open in a tab</a>}
					{power(shown, "header-chip", true)}
					<button type="button" className="icon-button" aria-label={`Remove ${shown.name}`} title={`Remove ${shown.name} from the list`} disabled={!shown.connected || busy === shown.id}
						onClick={() => void remove(shown)}><Icon name="trash" /></button>
				</div>
			</header>
			{error && <p role="alert" className="error-text dashboard-error">{error}</p>}
			{shown.state === "running" && opens ? <iframe key={`${shown.id} ${shown.since}`} title={shown.name} src={shown.url} sandbox={FRAME} allow="clipboard-read; clipboard-write; fullscreen" />
				: <div className="dashboard-off">
					{shown.state === "running" ? <p>{shown.name} runs on {shown.place}, and opens in Desk there.</p>
						: shown.state === "starting" ? <Loading label={`Starting ${shown.name}…`} />
						: <>
							<p>{shown.name} {shown.state === "failed" ? "isn’t running, although it should be." : "is stopped."}</p>
							{shown.error && <pre>{shown.error}</pre>}
							<div className="dialog-actions">
								{shown.state === "failed" && <button type="button" disabled={!shown.connected || busy === shown.id} onClick={() => void act(shown, "stop")}>Leave it stopped</button>}
								<button type="button" className="primary" disabled={!shown.connected || busy === shown.id} onClick={() => void act(shown, "start")}>Start</button>
							</div>
						</>}
				</div>}
		</section>}
		{confirmation.dialog}
	</div>;
}
