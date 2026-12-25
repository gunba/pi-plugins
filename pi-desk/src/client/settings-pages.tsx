import { useEffect, useState, type ReactNode } from "react";
import type { UiAction, UiDetails } from "../../../pi-ui/index.ts";
import type { SessionView, ViewSnapshot, WorkerCommand } from "../shared/protocol.ts";
import type { WatchRecord, WatchSummary } from "../shared/watches.ts";
import { GROUP_NAME_LIMIT, groupKey } from "../../../pi-agents/groups.ts";
import { api } from "./connection.ts";
import { DetailsView } from "./details-view.tsx";
import { conversationGroups, type ConversationGroup } from "./groups.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { VersionBanner } from "./conversation-version.tsx";
import { Icon } from "./icons.tsx";
import { ContextPanel } from "./context-panel.tsx";
import { ControlHistory } from "./control-status.tsx";
import { DraftRecovery } from "./draft-recovery.tsx";
import { Disclosure } from "./disclosure.tsx";
import { toolAvailability } from "./tool-availability.ts";
import { usePicture } from "./picture.tsx";
import { SettingControl } from "./settings-controls.tsx";
import { conversationTitle, type Computer, type WorkspaceState, type WorkspaceSession } from "./workspace.ts";
import { Row } from "./settings-row.tsx";

const tokens = (value: number) => value >= 1_000_000 ? `${+(value / 1_000_000).toFixed(value % 1_000_000 ? 2 : 0)}M` : value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
const money = (value: number) => `$${value < 10 ? value.toFixed(2) : Math.round(value).toLocaleString()}`;
const when = (ms: number) => {
	const date = new Date(ms), today = new Date().toDateString() === date.toDateString();
	// A weekday alone reads as this week's, so a time six or more days away names its date.
	return date.toLocaleString([], today ? { hour: "2-digit", minute: "2-digit" } : Math.abs(ms - Date.now()) >= 6 * 86_400_000
		? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
};

const merged = new Set(["context-window", "pi-usage", "desk-browser", "desk-mcp", "agent-limit", "web-search"]);
const isSettingsPage = (view: ViewSnapshot) => view.surface === "settings" && !view.scope && !merged.has(view.id);

type Act = (view: ViewSnapshot, action: UiAction | string, value?: unknown) => Promise<unknown>;

export function ConversationPage({ section, choose, session, computer, host, views, connected, busy, settingBusy, invoke, act, available, restore, move }: {
	section: string; choose: (id: string) => void; session: WorkspaceSession; computer?: Computer; host: WorkspaceState; views: ViewSnapshot[]; connected: boolean; busy: boolean; settingBusy: boolean;
	invoke: (command: WorkerCommand) => Promise<unknown>; act: Act; available: string[]; restore: (target: string, text: string) => void;
	move?: () => void;
}) {
	const [error, setError] = useState("");
	const run = (work: Promise<unknown>) => { setError(""); void work.catch(failure => setError(failure instanceof Error ? failure.message : String(failure))); };
	const snapshot = session.snapshot, ui = session.ui, view = (id: string) => views.find(item => item.id === id && !item.scope);
	const window = view("context-window"), usageView = view("pi-usage"), agentLimit = view("agent-limit");
	const ready = session.state === "ready" && !!ui, locked = busy || !connected;
	return <div className="settings-page">
		{error && <p className="error-text" role="alert">{error}</p>}
		{section === "conversation" && <>
			<VersionBanner session={session} computer={computer ?? host} busy={locked || settingBusy} report={setError} />
			<section className="settings-group">
				{snapshot && ready ? <>
					<Row label="Model"><ModelPicker snapshot={snapshot} disabled={settingBusy || !connected}
						select={(model, context) => run(invoke({ kind: "model", provider: model.provider, id: model.id, ...(context ? { context } : {}) }))}
						refresh={() => run(invoke({ kind: "models" }))} /></Row>
					{!!snapshot.thinkingLevels.length && <Row label="Reasoning"><select value={snapshot.thinking ?? ""} aria-label="Reasoning level"
						disabled={settingBusy || !connected} onChange={event => run(invoke({ kind: "thinking", level: event.target.value }))}>
						{snapshot.thinkingLevels.map(level => <option key={level} value={level}>{level.charAt(0).toUpperCase() + level.slice(1)}</option>)}
					</select></Row>}
				</> : <Row label="Model">{snapshot?.model?.name ?? session.lastModel?.name ?? "Not started"}</Row>}
				{session.workerRuntime?.learn && <Row label="Learn mode" hint="Get explanations after about 90 seconds of new activity. They use extra model calls and stay out of the agent’s context.">
					<input type="checkbox" role="switch" aria-label="Learn mode" checked={!!snapshot?.learn?.enabled} disabled={!ready || !connected}
						onChange={event => run(invoke({ kind: "learn", enabled: event.target.checked }))} />
					{snapshot?.learn?.writing && <span role="status">Writing an explanation…</span>}
					{snapshot?.learn?.error && <span className="error-text" role="alert">{snapshot.learn.error}</span>}
				</Row>}
				{ready && agentLimit && <div className="settings-agent-limit">
					{(agentLimit.data as UiDetails).controls?.map(control => <SettingControl key={control.action.id} control={control}
						disabled={!connected || !!agentLimit.working} invoke={(action, value) => run(act(agentLimit, action, value))} />)}
					{agentLimit.actionError && <p className="error-text" role="alert">{agentLimit.actionError}</p>}
				</div>}
			</section>
			{views.some(isSettingsPage) && <section className="settings-group">{views.filter(isSettingsPage).map(item =>
				<button className="settings-link" key={item.id} onClick={() => choose(item.id)}>
					<Icon name={item.id === "config" ? "sliders" : "plug"} /><span>{item.id === "config" ? "Pi settings & files" : item.title}</span><Icon name="chevron" /></button>)}</section>}
			<section className="settings-group">
				<Row label="Pinned"><input type="checkbox" role="switch" aria-label="Pin conversation" checked={!!session.pinned} disabled={!connected}
					onChange={event => run(api(`/sessions/${session.key}/metadata`, { generation: ui?.generation, pinned: event.target.checked }))} /></Row>
				<GroupRow session={session} groups={conversationGroups(host)} connected={connected} run={run} />
				<BannerRow session={session} connected={connected} run={run} />
				<Row label="Computer"><span>{computer?.name ?? host.name}</span>
					{move && <button className="quiet-action" disabled={busy} onClick={move}>Move…</button>}</Row>
				{session.workerRuntime && <Row label="Version"><span>Desk {session.workerRuntime.version} · Pi {session.workerRuntime.engine}</span></Row>}
			</section>
		</>}
		{section === "context" && (ready ? <ContextGroup session={session} window={window} capacity={() => choose("context-window")}
			locked={locked || settingBusy} invoke={invoke} act={act} run={run} /> : <p className="muted">Context is available when the conversation is running.</p>)}
		{section === "activity" && <>
			{snapshot?.usage && <SpendGroup usage={snapshot.usage} allowances={usageView} />}
			<section className="settings-group settings-more">
				{snapshot && <Disclosure id={`settings:${session.key}:tools`} className="settings-disclosure" summary={<><span>Tools and extensions</span>
					<small>{snapshot.tools.filter(tool => tool.active).length} active of {snapshot.tools.length} · {snapshot.extensions.length} extensions{snapshot.extensions.some(item => item.error) ? " · errors" : ""}</small></>}>
					<ul className="settings-inventory-list">{snapshot.tools.map(tool => <li key={tool.name} title={[tool.description, tool.source].filter(Boolean).join("\n")}>
						<span>{tool.name}</span><small>{toolAvailability(tool)}</small></li>)}</ul>
					<ul className="settings-inventory-list">{snapshot.extensions.map(extension => <li key={extension.path} className={extension.error ? "error-text" : ""} title={extension.path}>
						<span>{extension.path.split(/[\\/]/).at(-1)}</span>{extension.error && <small>{extension.error}</small>}</li>)}</ul>
					<div className="settings-actions">
						<button className="quiet-action" disabled={locked || !view("config") && !snapshot.commands.some(command => command.name === "pi-config")} onClick={() => {
							if (view("config")) choose("config");
							else run(invoke({ kind: "native", name: "pi-config", args: "" }).then(() => choose("config")));
						}}><Icon name="settings" />Edit Pi defaults</button>
						<button className="quiet-action" disabled={locked} onClick={() => run(invoke({ kind: "reload" }))}><Icon name="refresh" />Reload Pi resources</button>
					</div>
				</Disclosure>}
				{!!ui?.notifications.length && <Disclosure id={`settings:${session.key}:notices`} className="settings-disclosure" summary={<><span>Notices</span><small>{ui.notifications.length}</small></>}>
					<ul className="activity-notifications">{ui.notifications.slice().reverse().map(item => <li key={item.id} className={`notification-${item.level}`}>
						<Icon name={item.level === "info" ? "info" : "warning"} /><div>{item.text}</div>
						{item.timestamp && <time>{when(item.timestamp)}</time>}</li>)}</ul>
				</Disclosure>}
				{!!session.controls?.length && <ControlHistory controls={session.controls} />}
				<DraftRecovery available={available} target={session.key} name={conversationTitle(session)} busy={busy} restored={restore} />
			</section>
			<p className="muted empty-activity">No recent activity.</p>
		</>}
	</div>;
}

/** The group the conversation is in: one there is, a new one, or none. */
function GroupRow({ session, groups, connected, run }: { session: WorkspaceSession; groups: ConversationGroup[]; connected: boolean; run: (work: Promise<unknown>) => void }) {
	const [naming, setNaming] = useState<string>();
	// A Desk from before groups takes a change without `pinned` as unpinning it.
	const save = (group: string) => run(set(group)), set = (group: string) => api(`/sessions/${session.key}/metadata`, { generation: session.ui?.generation, pinned: !!session.pinned, group });
	return <Row label="Group" hint="A group has a button at the top of the sidebar that lists only its conversations, whichever computers they run on. They share a handbook, and an agent that one of them starts joins the group.">
		{naming === undefined ? <select aria-label="Group" value={session.group ? groupKey(session.group) : ""} disabled={!connected}
			onChange={event => { const value = event.target.value; if (value === "+") setNaming(""); else save(groups.find(group => group.key === value)?.name ?? ""); }}>
			<option value="">None</option>
			{groups.map(group => <option key={group.key} value={group.key}>{group.name}</option>)}
			<option value="+">New group…</option>
		</select> : <form className="group-naming" onSubmit={event => { event.preventDefault(); if (naming.trim()) run(api<{ group: string }>("/groups", { group: naming }, session.computer).then(made => set(made.group))); setNaming(undefined); }}>
			<input autoFocus aria-label="Name of the new group" placeholder="Such as Tax" maxLength={GROUP_NAME_LIMIT} value={naming} onChange={event => setNaming(event.target.value)}
				onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setNaming(undefined); } }} />
			<button className="quiet-action">Create</button></form>}
	</Row>;
}

/** The conversation's banner, drawn from its name by its computer with that computer's ChatGPT sign-in, and a new one on asking. */
function BannerRow({ session, connected, run }: { session: SessionView; connected: boolean; run: (work: Promise<unknown>) => void }) {
	const url = usePicture(session), picture = session.picture, named = !!session.name?.trim();
	const status = !named ? "Drawn once the conversation has a name." : picture?.drawing ? "Drawing…" : picture?.error ?? (url || picture?.version ? "" : "Not drawn yet.");
	return <Row label="Banner" hint="Drawn from the conversation's name with the ChatGPT sign-in of the computer it runs on, and drawn again when it is renamed.">
		{url && <img className="settings-banner" src={url} alt="" />}
		{status && <span className={picture?.error && !picture.drawing ? "error-text" : "muted"}>{status}</span>}
		{named && <button className="quiet-action" disabled={!connected || !!picture?.drawing}
			onClick={() => run(api(`/sessions/${session.key}/picture`, {}))}><Icon name="refresh" />Draw a new one</button>}
	</Row>;
}

/** Context in one bar: what is used, where Pi compacts, and the budget, which can be changed in place. */
function ContextGroup({ session, window, capacity, locked, invoke, act, run }: {
	session: SessionView; window?: ViewSnapshot; capacity: () => void; locked: boolean;
	invoke: (command: WorkerCommand) => Promise<unknown>; act: Act; run: (work: Promise<unknown>) => void;
}) {
	const context = session.snapshot?.context, details = window?.data as UiDetails | undefined;
	const control = details?.controls?.find(item => item.kind === "range") as Extract<NonNullable<UiDetails["controls"]>[number], { kind: "range" }> | undefined;
	const limit = window?.context?.limit ?? context?.contextWindow ?? 0, used = context?.tokens ?? 0;
	const compactAt = Number(/compaction near ([\d,]+)/i.exec(details?.summary ?? "")?.[1]?.replace(/,/g, "")) || undefined;
	const [editing, setEditing] = useState(false), [budget, setBudget] = useState(""), [instructions, setInstructions] = useState<string>();
	return <section className="settings-group">
		<Row label="Context">
			<div className="context-line">
				<div className="context-bar" role="meter" aria-valuemin={0} aria-valuemax={limit} aria-valuenow={used} aria-label="Context used">
					<span style={{ width: `${Math.min(100, used / Math.max(1, limit) * 100)}%` }} />
					{compactAt && compactAt < limit && <i style={{ left: `${compactAt / limit * 100}%` }} title={`Pi compacts at ${tokens(compactAt)}`} />}
				</div>
				<span className="context-numbers">{context?.estimated ? "~" : ""}{tokens(used)} of {tokens(limit)}{compactAt ? <span className="muted"> · compacts at {tokens(compactAt)}</span> : null}</span>
			</div>
		</Row>
		{control && <Row label="Budget" hint={control.help}>
			{editing ? <form className="inline-form" onSubmit={event => {
				event.preventDefault();
				const value = Math.round(Number(budget.replace(/[,\s]/g, "").replace(/k$/i, "e3").replace(/m$/i, "e6")));
				if (!Number.isFinite(value)) return;
				run(act(window!, control.action, Math.min(control.max, Math.max(control.min, value))).then(() => setEditing(false)));
			}}>
				<input autoFocus aria-label="Context budget in tokens" value={budget} onChange={event => setBudget(event.target.value)} placeholder={String(control.value)} />
				<span className="muted">tokens, up to {tokens(control.max)}</span>
				<button type="submit" disabled={locked || control.disabled}>Apply</button><button type="button" className="quiet-action" onClick={() => setEditing(false)}>Cancel</button>
			</form> : <><span>{tokens(Number(control.value))}{Number(control.value) === control.max ? <span className="muted"> · the model's full window</span> : <span className="muted"> of {tokens(control.max)}</span>}</span>
				<button className="quiet-action" disabled={locked || control.disabled} onClick={() => { setBudget(String(control.value)); setEditing(true); }}>Change</button></>}
		</Row>}
		{window && <Row label="Model capacity">
			<button className="quiet-action" onClick={capacity}>Budget slider &amp; details</button>
			{window.actions?.map(action => <button key={action.id} disabled={locked || !!window.working}
				onClick={() => run(act(window, action))}>{action.label}</button>)}
			<small className="muted">Budget changes apply to other conversations using this model.</small>
		</Row>}
		<Row label="Compact">
			<button disabled={locked} onClick={() => run(invoke({ kind: "compact", instructions: instructions || undefined }))}><Icon name="layers" />Compact now</button>
			{instructions === undefined ? <button className="quiet-action" onClick={() => setInstructions("")}>With instructions…</button>
				: <input className="grow" aria-label="Instructions for the summary" placeholder="What should the summary keep?" value={instructions} onChange={event => setInstructions(event.target.value)} />}
		</Row>
		<Disclosure id={`settings:${session.key}:opening`} className="settings-disclosure" summary={<><span>Opening context</span>
			<small>instructions, skills and tools</small></>}>
			<ContextPanel key={session.key} session={session} disabled={locked} invoke={invoke} />
		</Disclosure>
	</section>;
}

/** Where this conversation's money went, at API prices, and the allowance left. */
function SpendGroup({ usage, allowances }: { usage: NonNullable<NonNullable<SessionView["snapshot"]>["usage"]>; allowances?: ViewSnapshot }) {
	const parts = usage.costs ? [["Cache reads", usage.costs.cacheRead, "spend-read"], ["Cache writes", usage.costs.cacheWrite, "spend-write"],
		["Output", usage.costs.output, "spend-output"], ["Uncached input", usage.costs.input, "spend-input"]] as const : [];
	const total = usage.cost || 1;
	return <section className="settings-group">
		<Row label="Spend"><span><b>{money(usage.cost)}</b> <span className="muted">at API prices, including compaction and child agents</span></span></Row>
		{parts.length > 0 && <Row label="">
			<div className="spend-split">
				<div className="spend-bar">{parts.map(([label, value, kind]) => <span key={label} className={kind} style={{ width: `${value / total * 100}%` }} title={`${label} ${money(value)}`} />)}</div>
				<ul>{parts.map(([label, value, kind]) => <li key={label}><i className={kind} />{label} <b>{Math.round(value / total * 100)}%</b> <span className="muted">{money(value)}</span></li>)}</ul>
			</div>
		</Row>}
		<Row label="Tokens"><span>{tokens(usage.input)} input · {tokens(usage.output)} output · {tokens(usage.cacheRead)} cache read · {tokens(usage.cacheWrite)} cache write</span></Row>
		{usage.missed && <Row label="Cache misses">{usage.missed.count
			? <span><b>{money(usage.missed.cost)}</b> <span className="muted">lost to {usage.missed.count} miss{usage.missed.count === 1 ? "" : "es"} ({tokens(usage.missed.tokens)} tokens paid for again)</span></span>
			: <span className="muted">None</span>}</Row>}
		{!!allowances?.badges?.length && <Row label="Allowance">
			<span className="allowances">{allowances.badges.map(badge => <span key={badge.label} title={badge.description}><b>{badge.label === "Weekly" ? "Week" : badge.label === "Monthly" ? "Month" : badge.label} {badge.meter ? `${Math.round(badge.meter.value)}%` : badge.value}</b>
				{badge.meter?.resetsAt ? <span className="muted"> · resets {when(badge.meter.resetsAt)}</span> : null}</span>)}</span>
		</Row>}
	</section>;
}

/** Recovery copies and conversation search share the same publishing and hosting switches. */
function CopiesRow({ teleport, computer, connected }: { teleport?: { hold: boolean; send: boolean; copies: unknown[] }; computer?: string; connected: boolean }) {
	const [error, setError] = useState(""), [busy, setBusy] = useState(false);
	const set = (change: { hold?: boolean; send?: boolean }) => {
		setBusy(true); setError("");
		void api("/teleport/settings", change, computer).catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setBusy(false));
	};
	return <Row label="Copies & search" hint="Recovery copies let you open a separate copy of a conversation while its computer is off; they expire after 30 inactive days. Updated hosts also share searchable history with these switches. Search text follows the original files' retention, including older and secondary histories. Hosting search downloads a 288 MB local CPU model; no paid embedding API is used.">
		{teleport ? <>
			<label className="settings-check"><input type="checkbox" checked={teleport.send} disabled={!connected || busy} onChange={event => set({ send: event.target.checked })} />Send this computer's conversations</label>
			<label className="settings-check"><input type="checkbox" checked={teleport.hold} disabled={!connected || busy} onChange={event => set({ hold: event.target.checked })} />Keep copies and host search{teleport.hold ? ` (${teleport.copies.length} recovery copies)` : ""}</label>
			{!teleport.hold && <small className="muted">Hosting search downloads a 288 MB model.</small>}
		</> : <span className="muted">Update Desk on this computer to use conversation copies.</span>}
		{error && <span className="error-text" role="alert">{error}</span>}
	</Row>;
}
/** Where a watch list's watches come from: a computer, with the watches its host listed (none from an older Desk). */
interface WatchSource { id?: string; name: string; connected: boolean; watches?: WatchSummary[] }

type ListedWatch = WatchSummary & Partial<WatchRecord>;
/** When something last happened to a watch: it started, triggered or ended. */
const lastChange = (watch: ListedWatch) => Math.max(watch.created, watch.triggered?.last ?? 0, watch.ended?.at ?? 0);
/** Whether a watch has triggered, in a few words; empty for a running one whose Desk doesn't know. */
function watchStatus({ state, at, background, created, triggered, ended, unread }: ListedWatch): string {
	if (state === "new") return "Starting";
	if (triggered?.last) return `Triggered ${(triggered.times ?? 1) > 1 ? `${triggered.times} times, last ` : ""}${when(triggered.last)}${unread ? " · not read yet" : ""}`;
	if (ended) return `Ended ${when(ended.at)}${triggered ? " without triggering" : ""}`;
	return background ? `Running since ${when(created)}` : at ? `Triggers ${when(at)}` : triggered ? "Not triggered yet" : "";
}
const WatchOutput = ({ label, output }: { label: string; output?: string }) =>
	<div className="watch-output"><small>{label}</small>{output && <pre>{output}</pre>}</div>;
const WATCH_FILTERS = ["All", "Active", "Triggered"] as const, WATCH_FILTER_KEY = "pi-desk-watch-filter";

/**
 * The watches Desk runs on computers for their agents and for agents elsewhere, and those their agents asked other
 * computers to run, with whether each has triggered; ended ones stay a week. Each is listed once, by the computer
 * running it, the latest change first. Stopping one tells its agent.
 */
export function WatchList({ sources }: { sources: WatchSource[] }) {
	const [shown, setShown] = useState(() => localStorage.getItem(WATCH_FILTER_KEY) ?? "All");
	const [records, setRecords] = useState<Readonly<Record<string, WatchRecord[]>>>({});
	// What triggers showed and the ended watches are read again whenever a watch starts, triggers or ends.
	const state = JSON.stringify(sources.map(source => [source.id, source.connected, source.watches]));
	useEffect(() => {
		let live = true;
		for (const { id, connected, watches } of sources) if (connected && watches) void api<WatchRecord[]>("/watches/history", undefined, id)
			.then(found => { if (live) setRecords(current => ({ ...current, [id ?? ""]: found })); }, () => { /* an older Desk lists only active watches */ });
		return () => { live = false; };
	}, [state]);
	const [error, setError] = useState(""), [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
	const stop = (id: string, computer?: string) => {
		setError(""); setStopping(current => new Set(current).add(id));
		void api(`/watches/${id}/stop`, {}, computer).catch(failure => {
			setError(failure instanceof Error ? failure.message : String(failure));
			setStopping(current => { const next = new Set(current); next.delete(id); return next; });
		});
	};
	const [filter, setFilter] = useState("");
	const several = sources.length > 1;
	const listed = sources.flatMap(source => {
		const details = new Map((records[source.id ?? ""] ?? []).map(record => [record.id, record])), active = source.watches ?? [];
		const ended = [...details.values()].filter(record => record.ended && !active.some(watch => watch.id === record.id));
		return [...active.map((watch): ListedWatch => ({ ...details.get(watch.id), ...watch })), ...ended].map(watch => ({ source, watch }));
	});
	const runner = new Set(listed.flatMap(({ watch }) => watch.runs ? [] : [watch.id]));
	const all = listed.filter(({ watch }) => !watch.runs || !runner.has(watch.id)).sort((a, b) => lastChange(b.watch) - lastChange(a.watch));
	const chosen = all.filter(({ watch }) => shown === "Active" ? !watch.ended : shown !== "Triggered" || !!watch.triggered?.last);
	const older = sources.filter(source => source.connected && !source.watches).map(source => source.name);
	const rows = chosen.filter(({ watch, source }) => [watch.agent, watch.title, watch.detail, watch.name, source.name, watch.runs, watch.home]
		.join(" ").toLowerCase().includes(filter.trim().toLowerCase()));
	return <>
		<input type="search" placeholder="Find a watch, agent or computer" aria-label="Find a watch, agent or computer" value={filter} onChange={event => setFilter(event.target.value)} />
		<nav className="watch-filters" aria-label="Watches to show">{WATCH_FILTERS.map(name => <button key={name} type="button" aria-pressed={shown === name}
			onClick={() => { setShown(name); localStorage.setItem(WATCH_FILTER_KEY, name); }}>{name}</button>)}</nav>
		<section className="settings-group">
			{!rows.length && <Row label=""><span className="muted">{chosen.length ? "No matching watches." : older.length === sources.length && older.length ? "Update Desk to see watches here."
				: shown === "Triggered" ? "No watch has triggered in the last 7 days." : "No active watches."}</span></Row>}
			{rows.map(({ source, watch }) => {
				const busy = watch.state === "stopping" || stopping.has(watch.id);
				const { ended, triggers = [], reading } = watch, last = watch.triggered?.last;
				return <details className={`watch-entry${ended ? " ended" : ""}`} key={`${source.id ?? ""}:${watch.id}`}>
					<summary><span><strong>{watch.title}</strong><small><span>{[watch.agent, watch.home].filter(Boolean).join(" · ")}</span>
						<span className={last ? "watch-triggered" : undefined}>{watchStatus(watch)}</span></small></span><Icon name="chevron" /></summary>
					{watch.detail && <p>{watch.detail}</p>}
					{triggers.filter(trigger => trigger.status || trigger.output).map(trigger => <WatchOutput key={trigger.at} label={[when(trigger.at), trigger.status].filter(Boolean).join(" · ")} output={trigger.output} />)}
					{!ended && reading && reading.at > (last ?? 0) && <WatchOutput label={`Its output since ${when(reading.at)}`} output={reading.output || "(nothing)"} />}
					<footer><span>{watch.name} · {ended ? "Ran" : "Runs"} on {watch.runs ?? source.name}</span>
						{ended ? ended.reason && <span>Ended {when(ended.at)}: {ended.reason}</span>
							: <button className="danger-action" disabled={!source.connected || busy} onClick={() => stop(watch.id, source.id)}>{busy ? "Stopping…" : "Stop watch"}</button>}
					</footer>
				</details>;
			})}
			{several && older.length > 0 && older.length < sources.length && <Row label=""><span className="muted">Update Desk on {older.join(" and ")} to see {older.length > 1 ? "their" : "its"} watches.</span></Row>}
			{error && <Row label=""><span className="error-text" role="alert">{error}</span></Row>}
		</section>
		<p className="settings-note">Ended watches stay here for 7 days. Commands that agents run in the background are listed only while they run.</p>
	</>;
}
export function Presence({ operator }: Pick<WorkspaceState, "operator">) {
	const lastUse = operator?.used ? new Date(operator.used).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : undefined;
	return <Row label="Your activity" hint="You count as away after 15 minutes without using Desk on any device. Your activity doesn’t affect when you get notifications.">
				<span className="muted">{!operator ? "Update Desk on this computer to tell when you're away."
					: operator.present ? `Here · using Desk on ${operator.device}` : lastUse ? `Away · last used ${lastUse} on ${operator.device}` : "Away"}</span></Row>;
}

export function Connections({ views, connected, act }: { views: ViewSnapshot[]; connected: boolean; act: (view: ViewSnapshot, action: UiAction) => void }) {
	const connections = ["desk-browser", "desk-mcp"].flatMap(id => views.filter(view => view.id === id && !view.scope));
	return <section className="settings-group">
			{connections.map(view => <Row key={view.id} label={view.id === "desk-browser" ? "Chrome" : "MCP servers"}>
				{(view.actions ?? []).map(action => <button key={action.id} className="quiet-action" disabled={!connected || !!view.working} onClick={() => act(view, action)}>{action.label}</button>)}
				{view.actionError && <span role="alert" className="error-text">{view.actionError}</span>}
				{view.working && <span className="muted">{view.working}…</span>}
			</Row>)}
			{!connections.length && <Row label="Connections">Choose an open conversation with Chrome or MCP tools.</Row>}
	</section>;
}

export function SyncSettings({ host, computer, connected }: { host: WorkspaceState; computer?: Computer; connected: boolean }) {
	const machine = computer ?? host;
	const [error, setError] = useState("");
	return <div className="settings-page">
		<section className="settings-group">
			<CopiesRow teleport={machine.teleport} computer={computer?.id} connected={connected} />
			<Row label="Pi setup" hint="AGENTS.md, Pi settings, keybindings, models, prompts, skills and themes are mirrored with your other computers; the newest version of each wins. Logins, MCP servers, local extensions and paths stay on each computer.">
				<span className="muted">{(() => {
					const last = machine.settingsSync;
					return last ? `Mirrored · last: ${last.key.replace(/^(agent|home|setting):/, "")} from ${last.from}, ${new Date(last.at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}`
						: "Mirrored with your other computers";
				})()}</span>
			</Row>
		</section>
		<h3 className="settings-subheading">Prompt cache</h3>
		<section className="settings-group">
		<Row label="Before cache expiry" hint="When an idle conversation's prompt cache is about to expire and its context is above this share of its budget, compact it first, so the next message doesn't pay to cache everything again.">
			<select value={String(machine.cacheCompaction ?? "")} disabled={!connected} aria-label="Compact before the cache expires"
				onChange={event => {
					setError("");
					void api("/cache-compaction", { threshold: event.target.value ? Number(event.target.value) : null }, computer?.id)
						.catch(error => setError(error instanceof Error ? error.message : String(error)));
				}}>
				<option value="">Don't compact</option>{[30, 40, 50, 60, 70, 80].map(value => <option key={value} value={value}>Compact above {value}%</option>)}
			</select>
		</Row>
			{error && <Row label=""><span className="error-text" role="alert">{error}</span></Row>}
		</section>
	</div>;
}

/** Speed is read from disk on each request. Identity and prewarming also reconfigure the worker changing them. */
export function CodexSettings({ view, name, connected, act }: { view: ViewSnapshot; name: string; connected: boolean; act: (view: ViewSnapshot, action: UiAction, value?: unknown) => void }) {
	const { controls = [], summary, ...details } = view.data as UiDetails;
	const disabled = !connected || !!view.working;
	const invoke = (action: UiAction, value?: unknown) => act(view, action, value);
	const groups = [
		{ label: "This conversation", hint: "Persistent uses more of your allowance.", items: controls.filter(item => item.action.id === "persistent") },
		{ label: `All Codex conversations on ${name}`, hint: "Faster speeds use more credits.", items: controls.filter(item => item.action.id === "fast") },
		{ label: `This conversation and new ones on ${name}`, hint: "Prewarming sends an extra request with the full prompt.",
			items: controls.filter(item => !["fast", "persistent"].includes(item.action.id)) },
	];
	return <div className="settings-page">
		{view.working && <span role="status">{view.working}…</span>}
		{view.actionError && <p role="alert" className="error-text">{view.actionError}</p>}
		{groups.map(group => !!group.items.length && <section key={group.label}>
			<h3 className="settings-list-heading">{group.label}</h3>
			<div className="panel-card">
				{group.items.map(item => <SettingControl key={item.action.id} control={item} disabled={disabled} invoke={invoke} />)}
				<p className="settings-note">{group.hint}</p>
			</div>
		</section>)}
		<section className="settings-group">
			<details className="settings-disclosure"><summary>Connection details</summary>
				<DetailsView data={{ ...details, summary }} disabled={disabled} invoke={invoke} />
				<div className="settings-actions">{view.actions?.map(action => <button key={action.id} disabled={disabled} onClick={() => invoke(action)}>{action.label}</button>)}</div>
			</details>
		</section>
	</div>;
}
