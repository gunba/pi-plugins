import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { UiAction, UiDetails } from "../../../pi-ui/index.ts";
import { asksInBackground, openQuestions } from "../shared/attention.ts";
import type { ViewSnapshot, WorkerCommand } from "../shared/protocol.ts";
import { RELEASE } from "../shared/release.ts";
import { openableViews } from "../shared/session-row.ts";
import type { BrowserAccount } from "./account.ts";
import { Appearance } from "./appearance.tsx";
import { BrowserAccess, Computers, GitHubProxyControl, RemoteDesktopControl, SoftwareUpdate } from "./computers.tsx";
import { DetailsView } from "./details-view.tsx";
import { showConversation } from "./connection.ts";
import { Devices } from "./devices.tsx";
import { DictationKey } from "./dictation.tsx";
import { EfficiencyPanel } from "./efficiency.tsx";
import { Icon } from "./icons.tsx";
import { LoginsPanel } from "./logins.tsx";
import type { MoveRequest } from "./move-conversation.tsx";
import { PhoneNotifications } from "./phone-notifications.tsx";
import { ServiceAccounts } from "./service-accounts.tsx";
import { aliases, pages, perComputer, SettingsNav } from "./settings-navigation.tsx";
import { CodexSettings, Connections, ConversationPage, Presence, SyncSettings, WatchList } from "./settings-pages.tsx";
import { Row } from "./settings-row.tsx";
import { Inspector, useMedia } from "./surfaces.tsx";
import { conversationTitle, folderName, type WorkspaceSession, type WorkspaceState } from "./workspace.ts";

export interface SettingsRequest { section: string; session?: string; provider?: string; computer?: string }
const tabs = [
	{ id: "conversation", title: "General" }, { id: "context", title: "Context" }, { id: "activity", title: "Activity" },
];

function Conversations({ host, current, inspect }: { host: WorkspaceState; current?: string; inspect: (key: string) => void }) {
	const [filter, setFilter] = useState("");
	const list = host.sessions.filter(item => !item.home && `${conversationTitle(item)} ${item.cwd}`.toLowerCase().includes(filter.trim().toLowerCase()));
	const row = (item: WorkspaceSession) => <button key={item.key} className="settings-link" onClick={() => inspect(item.key)}>
		<Icon name="chat" /><span>{conversationTitle(item)}
			<small>{[folderName(item.cwd), item.snapshot?.model?.name, item.key === current ? "Current" : item.state === "closed" ? "Closed" : ""].filter(Boolean).join(" · ")}</small>
		</span><Icon name="chevron" /></button>;
	return <div className="settings-page">
		<input type="search" placeholder="Find a conversation or folder" aria-label="Find a conversation or folder" value={filter} onChange={event => setFilter(event.target.value)} />
		{(host.computers ?? [undefined]).map(computer => {
			const rows = list.filter(item => item.computer === computer?.id)
				.sort((a, b) => Number(b.key === current) - Number(a.key === current) || Number(a.state === "closed") - Number(b.state === "closed") || b.created - a.created);
			return rows.length > 0 && <section key={computer?.id ?? "local"}>
				<h3 className="settings-list-heading">{computer?.name ?? host.name}</h3>
				<div className="settings-group">{rows.filter(item => item.state !== "closed" || item.key === current || filter).map(row)}
					{!filter && rows.some(item => item.state === "closed" && item.key !== current) && <details className="settings-disclosure closed-conversations">
						<summary>Closed conversations</summary>
						<div>{rows.filter(item => item.state === "closed" && item.key !== current).map(row)}</div>
					</details>}
				</div>
			</section>;
		})}
		{!list.length && <p className="muted">{filter ? "No matching conversations." : "No conversations yet."}</p>}
	</div>;
}

export function Settings({ request, host, account, online, sending, close, invoke, move, restore, renderView }: {
	request: SettingsRequest; host: WorkspaceState; account?: BrowserAccount; online: boolean; sending?: string;
	close: () => void; invoke: (session: WorkspaceSession, command: WorkerCommand) => Promise<unknown>;
	move: (request: MoveRequest) => void; restore: (target: string, text: string) => void;
	renderView: (view: ViewSnapshot, session: WorkspaceSession, connected: boolean, run: (command: WorkerCommand) => void) => ReactNode;
}) {
	const phone = useMedia("(max-width: 760px)");

	const [section, setSection] = useState(() => aliases[request.section] ?? request.section);
	const [index, setIndex] = useState(request.section === "index");
	const [target, setTarget] = useState(request.session);
	const [fromDirectory, setFromDirectory] = useState(false);
	const [machine, setMachine] = useState(() => request.computer ?? host.sessions.find(item => item.key === request.session)?.computer ?? host.computers?.find(item => item.connected)?.id ?? host.computers?.[0]?.id);
	const [worker, setWorker] = useState<string>();
	const [error, setError] = useState("");
	const heading = useRef<HTMLHeadingElement>(null);
	const pane = useRef<HTMLDivElement>(null);
	const page = pages.find(item => item.id === (section === "index" ? "general" : section));
	const id = page?.id ?? section;
	const conversation = !page;
	const tab = tabs.find(item => item.id === id);
	const inspected = conversation ? host.sessions.find(item => item.key === target) : undefined;
	const computer = host.computers?.find(item => item.id === (conversation ? inspected?.computer : machine));
	const connected = host.computers ? !!computer?.connected : online;
	const name = computer?.name ?? host.name;
	const workers = id === "connections" || id === "services"
		? host.sessions.filter(item => !item.home && item.computer === machine && item.state === "ready" && item.ui) : [];
	const session = conversation ? inspected
		: worker && id === "connections" ? workers.find(item => item.key === worker)
		: workers.find(item => item.key === request.session) ?? workers[0];
	const views = openableViews(session);
	useLayoutEffect(() => { if (session) showConversation(session.key); }, [session?.key]);
	const view = views.find(item => item.id === id && item.surface === "settings");
	const scoped = perComputer(id);
	const wide = id === "config";
	const title = conversation ? wide ? "Pi settings & files" : tab ? "Conversation settings" : view?.title ?? "Extension settings" : "Settings";
	const choose = (next: string) => { setIndex(false); setSection(next); setError(""); };
	const inspect = (key: string) => { setTarget(key); setFromDirectory(true); choose("conversation"); };
	const back = conversation ? !tab ? () => choose(id === "context-window" ? "context" : "conversation") : fromDirectory ? () => choose("conversations") : undefined
		: phone && !index ? () => setIndex(true) : undefined;
	useLayoutEffect(() => {
		pane.current?.scrollTo(0, 0);
		if (!tab || !pane.current?.contains(document.activeElement)) heading.current?.focus({ preventScroll: true });
	}, [id, target, index]);

	const command = (value: WorkerCommand) => session ? invoke(session, value) : Promise.reject(Error("Choose a conversation first."));
	const run = (work: Promise<unknown>) => { setError(""); void work.catch(failure => setError(failure instanceof Error ? failure.message : String(failure))); };
	const act = (item: ViewSnapshot, action: UiAction | string, value?: unknown) =>
		command({ kind: "action", view: item.id, revision: item.revision, action: typeof action === "string" ? action : action.id, value: value as never });
	const web = views.find(item => item.id === "web-search" && !item.scope && item.kind === "details");
	const closing = session?.controls?.some(control => control.state === "running" && control.kind === "close");
	const working = !!session && (session.key === sending || session.controls?.some(control => control.state === "running")
		|| session.snapshot?.activity === "waiting" || !!session.inputs?.some(input => input.state === "sending")
		|| openQuestions(session).some(item => !asksInBackground(item.form)));
	const agent = session?.agentId ?? session?.snapshot?.id;
	const closeButton = <button type="button" className="icon-button" aria-label="Close settings" onClick={close}><Icon name="close" /></button>;
	const backButton = back && <button type="button" className="icon-button" aria-label="Back" onClick={back}><Icon name="back" /></button>;
	const alert = error && <p role="alert" className="error-text">{error}</p>;
	if (conversation) return <Inspector title={title} settings={wide} className="conversation-settings" close={close} back={back}>
		<div className="panel-title">{backButton}<h2 ref={heading} data-surface-heading tabIndex={-1}>{title}</h2>{closeButton}</div>
		<div className="settings-content" ref={pane} key={`${target}:${session?.ui?.generation}`}>
			{session ? <>
				<button className="conversation-target" title="Choose another conversation" aria-label={`Choose another conversation. Settings for ${conversationTitle(session)} on ${name}`} onClick={() => choose("conversations")}>
					<Icon name="chat" /><span><strong>{conversationTitle(session)}</strong><small>{name} · {folderName(session.cwd)}</small></span><Icon name="switch" />
				</button>
				{tab && <nav className="conversation-tabs" aria-label="Conversation settings">{tabs.map(item =>
					<button key={item.id} aria-current={item === tab ? "page" : undefined} onClick={() => choose(item.id)}>{item.title}</button>)}</nav>}
				{!connected && <p className="muted" role="status">{name} is disconnected.</p>}
				{alert}
				{tab ? <ConversationPage key={id} session={session} section={id} choose={choose} computer={computer} host={host} views={views}
					connected={connected && !closing} busy={working || session.snapshot?.activity === "running"}
					settingBusy={working || !!session.ui?.interactions.some(item => item.settings) || views.some(item => !item.scope && !!item.working)}
					invoke={command} act={act} available={host.sessions.map(item => item.key)} restore={restore}
					move={computer?.teleport && agent ? () => move({ source: computer, session: agent, title: conversationTitle(session), cwd: session.cwd }) : undefined} />
					: view?.id === "codex-wire" && view.kind === "details"
						? <CodexSettings view={view} name={name} connected={connected && !closing} act={(item, action, value) => run(act(item, action, value))} />
					: view ? renderView(view, session, connected && !closing, value => run(command(value)))
					: <p className="muted">This conversation doesn’t provide these settings.</p>}
			</> : <button onClick={() => choose("conversations")}>Choose a conversation</button>}
		</div>
	</Inspector>;

	return <Inspector title="Settings" settings close={close} back={back}>
		<div className="settings-layout">
			{(!phone || index) && <div className="settings-rail">
				<header><h2 data-surface-heading tabIndex={-1}>Settings</h2>{phone && closeButton}</header>
				<SettingsNav active={phone ? "" : id} choose={choose} host={host} inspect={inspect} />
			</div>}
			{(!phone || !index) && <div className="settings-content" ref={pane}>
				<header className="settings-page-heading">{backButton}<h2 ref={heading} data-surface-heading tabIndex={-1}>{page.title}</h2>{closeButton}</header>
				{scoped && <div className="settings-scope"><Icon name="computer" />Computer
					{host.computers ? <select aria-label="Computer" value={computer?.id ?? ""} onChange={event => {
						setMachine(event.target.value); setWorker(undefined); setError("");
					}}>
						{!computer && <option value="" disabled>Choose a computer</option>}
						{host.computers.map(item => <option key={item.id} value={item.id}>{item.name}{item.connected ? "" : " · Offline"}</option>)}
					</select> : <b>{host.name}</b>}
				</div>}
				{alert}
				{scoped && !connected ? <p className="muted" role="status">{computer || !host.computers ? `${name} is disconnected.` : "Choose a connected computer."}</p>
					: <div className="settings-page" key={`${machine}:${id}`}>
						{id === "general" && <Appearance />}
						{id === "notifications" && <>
							<section className="settings-group">
								<Row label="Push notifications"><PhoneNotifications account={account} /></Row>
								<Presence operator={host.computers?.find(item => item.connected && item.operator)?.operator ?? host.operator} />
							</section>
							<p className="settings-note">Desk sends questions and finished work to this device at any time, even while you’re using Desk. On Android you can answer two-choice questions in the notification.</p>
						</>}
						{id === "conversations" && <Conversations host={host} current={request.session} inspect={inspect} />}
						{id === "computers" && <>
							<section className="settings-group"><Row label="This app"><span>Desk {RELEASE.version}</span>
								<button className="quiet-action" onClick={() => location.reload()}><Icon name="refresh" />Reload app</button></Row></section>
							{account ? <Computers computers={host.computers ?? []} /> : <section className="panel-card">
								<h3>{host.name} · Desk {host.release.version} · Pi {host.release.engine}</h3>
								<SoftwareUpdate computer={{ name: host.name, connected, updates: host.updates }} />
								<RemoteDesktopControl computer={{ connected, remoteDesktop: host.remoteDesktop }} />
								<GitHubProxyControl computer={{ connected, githubProxy: host.githubProxy }} /></section>}
						</>}
						{id === "access" && (account ? <BrowserAccess account={account} /> : <Devices />)}
						{id === "accounts" && <>
							<LoginsPanel computer={machine} connected={connected} provider={request.provider} refused={(computer ?? host).refusedSignIns} />
							<p className="settings-note">All conversations on {name} and Pi in the terminal share these accounts.</p>
						</>}
						{id === "services" && <ServiceAccounts computer={machine} name={name} connected={connected}
							legacy={web && <><DetailsView data={web.data as UiDetails} disabled={!connected || !!web.working} invoke={(action, value) => run(act(web, action, value))} />
								{web.actions?.map(action => <button key={action.id} disabled={!connected || !!web.working} onClick={() => run(act(web, action))}>{action.label}</button>)}</>} />}
						{id === "dictation" && <DictationKey computer={machine} name={name} connected={connected} />}
						{id === "connections" && <>
							<label className="settings-scope"><Icon name="chat" />Run commands in
								<select aria-label="Run commands in" value={session?.key ?? ""} onChange={event => setWorker(event.target.value)}>
									{!session && <option value="" disabled>Choose a conversation</option>}
									{workers.map(item => <option key={item.key} value={item.key}>{conversationTitle(item)}</option>)}
								</select></label>
							<Connections key={session?.key} views={views} connected={connected && !closing} act={(item, action) => run(act(item, action))} />
						</>}
						{id === "sync" && <SyncSettings host={host} computer={computer} connected={connected} />}
						{id === "watches" && <WatchList sources={host.computers ?? [{ name: host.name, connected, watches: host.watches }]} />}
						{id === "efficiency" && <EfficiencyPanel computer={computer} connected={connected} />}
					</div>}
			</div>}
		</div>
	</Inspector>;
}
