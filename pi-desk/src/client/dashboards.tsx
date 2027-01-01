import { useRef, useState } from "react";
import type { DashboardView } from "../shared/dashboards.ts";
import { useConfirmation } from "./confirmation.tsx";
import { api, computerHere, dashboardSite } from "./connection.ts";
import { iconStyle, initial, useDrawnIcon } from "./drawn-icon.ts";
import { Icon } from "./icons.tsx";
import { Loading } from "./loading.tsx";
import { RemoteDashboard } from "./remote-dashboard.tsx";
import { SurfaceFrame, useMedia } from "./surfaces.tsx";
import { conversationTitle, type WorkspaceState } from "./workspace.ts";
import "./dashboards.css";

const CHOSEN = "pi-desk:dashboard";
/** What a dashboard may do in its frame. It can't take this window elsewhere. */
const FRAME = "allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox";
interface Dashboard extends DashboardView { id: string; computer?: string; place: string; connected: boolean }

/** The dashboards of every computer, in the order they are listed. */
function dashboardsOf(host: WorkspaceState, connected: boolean): Dashboard[] {
	const list = (computer: string | undefined, place: string, connected: boolean, items: DashboardView[] = []): Dashboard[] =>
		items.map(item => ({ ...item, id: `${computer ?? "local"}/${item.key}`, computer, place, connected }));
	return host.computers ? host.computers.flatMap(item => list(item.id, item.name, item.connected, item.dashboards)) : list(undefined, host.name, connected, host.dashboards);
}

/** A dashboard's picture, or the first letter of its name until its computer has drawn one. `asked` changes when a new one was asked for. */
function DashboardPicture({ item, asked }: { item: Dashboard; asked?: number }) {
	const icon = useDrawnIcon(`dashboard-icon:${item.id}`, `/dashboards/icon?key=${encodeURIComponent(item.key)}`, item.connected ? item.computer ?? "" : undefined, asked);
	return <span className="dashboard-picture" aria-hidden="true" style={iconStyle(icon)}>{!icon && initial(item.name)}</span>;
}

/** The dashboards, each with its picture, for Home's top bar. open says whether one was chosen or the whole list. */
export function DashboardLinks({ host, connected, open }: { host: WorkspaceState; connected: boolean; open: (chosen: boolean) => void }) {
	const all = dashboardsOf(host, connected);
	if (!all.length) return null;
	const note = (item: Dashboard) => !item.connected ? `${item.place} is offline` : item.state === "failed" ? "Not running" : item.state === "stopped" ? "Stopped" : undefined;
	return <nav className="dashboard-links" aria-label="Dashboards">
		<button type="button" aria-label="All dashboards" title="All dashboards" onClick={() => open(false)}><Icon name="dashboards" /></button>
		<div>{all.map(item => <button key={item.id} type="button" className={note(item) && "off"} title={[item.about, note(item)].filter(Boolean).join(" · ")}
			onClick={() => { localStorage.setItem(CHOSEN, item.id); open(true); }}><DashboardPicture item={item} /><span>{item.name}</span></button>)}</div>
	</nav>;
}

/**
 * The dashboards of every computer: the list, and beside it (on a phone, over it) the last one chosen, in a frame. On a
 * phone the page starts with the list, unless start says that one was just chosen.
 */
export function Dashboards({ host, connected, start, openConversation, openNavigation }: {
	host: WorkspaceState; connected: boolean; start: boolean; openConversation: (key: string) => void; openNavigation: () => void;
}) {
	const phone = useMedia("(max-width: 760px)");
	const [chosen, setChosen] = useState(() => localStorage.getItem(CHOSEN) ?? "");
	const [busy, setBusy] = useState(""), [error, setError] = useState(""), [opened, setOpened] = useState(start);
	const confirmation = useConfirmation("dashboards");
	// A dashboard answers on 127.0.0.1: a window on its computer frames it directly, and elsewhere Desk passes its
	// requests on. While the connection to this window's computer is interrupted, computerHere doesn't know it, and the
	// dashboard stays as it is.
	const here = computerHere(), window = useRef(here);
	if (here) window.current = here;
	const all = dashboardsOf(host, connected);
	const shown = all.find(item => item.id === chosen) ?? all[0];
	const direct = shown && (window.current === undefined || window.current?.id === shown.computer), site = dashboardSite();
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
	const [redrawn, setRedrawn] = useState(0);
	const redraw = async (item: Dashboard) => {
		if (!await confirmation.request({ title: "Draw a new picture?", context: item.name, accept: "Draw", body: <p>The picture it has stays until the new one is ready, in about half a minute.</p> })) return;
		try { await api("/dashboards/icon", { key: item.key }, item.computer); setRedrawn(count => count + 1); }
		catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
	};
	/** Stop while it runs, otherwise Start: an icon in the list, with its word in the header. */
	const power = (item: Dashboard, className: string, word = false) => {
		const on = item.state === "running" || item.state === "starting", label = on ? "Stop" : "Start";
		return <button type="button" className={`dashboard-power ${className}`} aria-label={`${label} ${item.name}`} title={`${label} ${item.name}`} disabled={!item.connected || busy === item.id}
			onClick={() => void act(item, on ? "stop" : "start")}><Icon name={on ? "stop" : "play"} />{word && label}</button>;
	};
	const row = (item: Dashboard) => {
		const text = <><span className="dashboard-mark"><DashboardPicture item={item} /><span className={`status-dot ${item.state === "running" ? "online" : item.state === "stopped" ? "offline" : item.state}`} title={item.state} /></span>
			<span><strong>{item.name}</strong>{item.state === "failed" ? <small className="error-text">{["Not running", item.error?.split("\n")[0]].filter(Boolean).join(": ")}</small> : item.about && <small>{item.about}</small>}</span></>;
		return <li key={item.id} className={`dashboard-row${!phone && item === shown ? " selected" : ""}`}>
			{/* A row clicked with the mouse (detail is 0 from the keyboard) keeps no focus: any key pressed later, even Shift, would put the ring on it. */}
			<button type="button" className="dashboard-name" aria-current={!phone && item === shown ? "true" : undefined}
				onClick={event => { if (event.detail) event.currentTarget.blur(); setChosen(item.id); localStorage.setItem(CHOSEN, item.id); setError(""); setOpened(true); }}>{text}</button>
			{power(item, "icon-button")}
		</li>;
	};

	const page = shown && (direct ? <iframe key={`${shown.id} ${shown.since}`} title={shown.name} src={shown.url} sandbox={FRAME} allow="clipboard-read; clipboard-write; fullscreen" />
		: site && shown.computer ? <RemoteDashboard key={`${shown.id} ${shown.since}`} site={site} computer={shown.computer} dashboard={shown.key} name={shown.name}
			path={shown.url.slice(new URL(shown.url).origin.length)} sandbox={FRAME} />
		: <div className="dashboard-off"><p>{shown.name} runs on {shown.place}, and opens in Desk there.</p></div>);
	const view = shown && <>
			<header className="topbar">
				{phone && <button type="button" className="icon-button" aria-label="All dashboards" onClick={() => setOpened(false)}><Icon name="back" /></button>}
				<button type="button" className="dashboard-redraw" aria-label={`Draw a new picture for ${shown.name}`} title="Draw a new picture" disabled={!shown.connected}
					onClick={() => void redraw(shown)}><DashboardPicture key={shown.id} item={shown} asked={redrawn} /></button>
				<div className="dashboard-heading"><strong data-surface-heading tabIndex={-1}>{shown.name}</strong>{!phone && shown.about && <span title={shown.about}>{shown.about}</span>}</div>
				<div className="top-actions">
					{agent && <button type="button" className={phone ? "icon-button" : "header-chip"} aria-label={`Open ${conversationTitle(agent)}, the conversation that set it up`} title="Open the conversation that set it up"
						onClick={() => openConversation(agent.key)}><Icon name="chat" />{!phone && conversationTitle(agent)}</button>}
					{direct && shown.state === "running" && <a className="header-chip" href={shown.url} target="_blank" rel="noreferrer" title={`Open ${shown.url} in a tab`}><Icon name="expand" />Open in a tab</a>}
					{!phone && power(shown, "header-chip", true)}
					<button type="button" className="icon-button" aria-label={`Remove ${shown.name}`} title={`Remove ${shown.name} from the list`} disabled={!shown.connected || busy === shown.id}
						onClick={() => void remove(shown)}><Icon name="trash" /></button>
				</div>
			</header>
			{error && <p role="alert" className="error-text dashboard-error">{error}</p>}
			{shown.state === "running" ? page
				: <div className="dashboard-off">
					{shown.state === "starting" ? <Loading label={`Starting ${shown.name}…`} />
						: <>
							<p>{shown.name} {shown.state === "failed" ? "isn’t running, although it should be." : "is stopped."}</p>
							{shown.error && <pre>{shown.error}</pre>}
							<div className="dialog-actions">
								{shown.state === "failed" && <button type="button" disabled={!shown.connected || busy === shown.id} onClick={() => void act(shown, "stop")}>Leave it stopped</button>}
								<button type="button" className="primary" disabled={!shown.connected || busy === shown.id} onClick={() => void act(shown, "start")}>Start</button>
							</div>
						</>}
				</div>}
	</>;
	return <div className="dashboards">
		<section className="dashboard-list" aria-label="Dashboards">
			<header className="topbar"><button type="button" className="icon-button mobile-nav" aria-label="Open navigation" onClick={openNavigation}>☰</button>
				<div className="conversation-heading"><strong>Dashboards</strong></div></header>
			<div className="dashboard-rows">
				{places.map(place => <section key={place} aria-label={place}>
					{places.length > 1 && <h2>{place}</h2>}
					<ul>{all.filter(item => item.place === place).map(row)}</ul></section>)}
				{!all.length && <p className="muted">None yet. When an agent makes a page for you to look at, it goes here.</p>}
				{phone && error && <p role="alert" className="error-text">{error}</p>}
			</div>
		</section>
		{view && (!phone ? <section className="dashboard-view" aria-label={shown.name}>{view}</section>
			: opened && <SurfaceFrame label={shown.name} className="dashboard-view" close={() => setOpened(false)}>{view}</SurfaceFrame>)}
		{confirmation.dialog}
	</div>;
}
