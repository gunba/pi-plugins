import { localDateTime } from "./local-format.ts";
import { useEffect, useState } from "react";
import { api } from "./connection.ts";
import { needsUser, refusedSince, rowStatus, sidebarGroup } from "./activity.ts";
import { useAppUpdate } from "./app-update.ts";
import { CloseConversationButton } from "./close-conversation.tsx";
import { openRemoteDesktop } from "./computers.tsx";
import { connectionLabel, connectionTone, isOffline } from "./connection-state.ts";
import { VersionTag } from "./conversation-version.tsx";
import { conversationGroups, GroupButton, GroupHandbook, GroupMark, NewGroup } from "./groups.tsx";
import { Icon, ProviderIcon } from "./icons.tsx";
import type { MoveRequest } from "./move-conversation.tsx";
import type { ModelChoice } from "./new-model.tsx";
import { OsIcon } from "./os-icon.tsx";
import { Banner } from "./picture.tsx";
import { CallStrip } from "./call-strip.tsx";

import type { SessionView } from "../shared/protocol.ts";
import { unseen } from "../shared/attention.ts";
import { Navigation } from "./surfaces.tsx";
import { conversationTitle, folderName, type Computer, type WorkspaceState } from "./workspace.ts";

/**
 * A list's order: pinned conversations first, then those the user has written in most, so that the main ones lead and
 * nothing moves as conversations start and stop work. Among equals, such as new ones, the newest is first.
 */
const rowOrder = (a: SessionView, b: SessionView) => Number(!!b.pinned) - Number(!!a.pinned)
  || (b.written?.messages ?? 0) - (a.written?.messages ?? 0) || b.created - a.created;
/** A group's, which lists its conversations whole: the same, with closed ones after the rest. */
const groupOrder = (a: SessionView, b: SessionView) => Number(sidebarGroup(a) === 2) - Number(sidebarGroup(b) === 2) || rowOrder(a, b);

/** Computers whose section, or one of its folded parts, has been toggled; kept per browser under `key`. */
function useComputerSet(key: string): [Set<string>, (id: string) => void] {
  const saved = () => { try { return new Set<string>(JSON.parse(localStorage.getItem(key) ?? "[]")); } catch { return new Set<string>(); } };
  const [ids, setIds] = useState(saved);
  // Open tabs share what is saved: a change in one shows in the others, and saving it leaves theirs as they are.
  useEffect(() => {
    const changed = (event: StorageEvent) => { if (event.key === key || event.key === null) setIds(saved()); };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const toggle = (id: string) => {
    const next = saved();
    if (ids.has(id)) next.delete(id); else next.add(id);
    localStorage.setItem(key, JSON.stringify([...next])); setIds(next);
  };
  return [ids, toggle];
}

/** Renames a conversation in place in the sidebar: Enter saves, Escape or leaving the field cancels. */
function SidebarRename({ title, rename, close }: { title: string; rename: (name: string) => Promise<unknown>; close: () => void }) {
  const [draft, setDraft] = useState(title), [saving, setSaving] = useState(false), [error, setError] = useState("");
  const save = async () => {
    if (saving) return;
    if (!draft.trim() || draft.trim() === title) { close(); return; }
    setSaving(true); setError("");
    try { await rename(draft.trim()); close(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); setSaving(false); }
  };
  return <form className="session-rename-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <input autoFocus aria-label="Conversation name" maxLength={300} value={draft} disabled={saving} onFocus={event => event.currentTarget.select()}
      onChange={event => setDraft(event.target.value)} onBlur={() => { if (!saving && !error) close(); }}
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }} />
    {error && <small className="error-text" role="alert">{error}</small>}
  </form>;
}

/**
 * The conversation list: Home, then each computer's conversations, all of them or one group's, with copies of an off
 * computer's conversations to move elsewhere; a drawer on phones.
 */
export function Sidebar({ open, close, host, connected, transportConnected, selected, home, sending, select, group: filter, setGroup, waiting, openInbox, newConversation, resume, openSettings, move, moves, report, closed }: {
  open: boolean; close: () => void; host: WorkspaceState; connected: boolean;
  /** This browser's own connection, for a workspace without separate computers. */
  transportConnected: boolean;
  selected: string; /** Home is on show, perhaps with the selected conversation over it. */ home: boolean; sending: boolean;
  /** Shows a conversation or Home. */
  select: (key: string) => void;
  /** The chosen group's key: only its conversations are listed. One that is gone is no filter. */
  group: string; setGroup: (key: string) => void;
  /** How many agents wait for the user. Home lists them; on a phone they have a page of their own, which openInbox shows. */
  waiting: number; openInbox?: () => void;
  newConversation: (computer?: string, folder?: string, model?: ModelChoice, group?: string) => void; resume: () => void; openSettings: (section: string, key?: string, provider?: string, computer?: string) => void;
  move: (request: MoveRequest) => void; report: (error: string) => void;
  /** Conversations on their way to a computer, by that computer's id. */
  moves: { id: string; title: string; computer: string; recovery: boolean }[];
  /** A conversation was closed from its row. */
  closed: (key: string) => void;
}) {
  const appUpdate = useAppUpdate(), count = waiting > 0 && <span className="inbox-count">{waiting}</span>;
  /** The conversation being renamed. */
  const [renaming, setRenaming] = useState("");
  /** An off computer's conversations that another computer keeps copies of, for recovery. */
  const keptFor = (computer: { id?: string; connected?: boolean; loaded?: boolean; presence?: { online: boolean } }) => {
    // Only once it is known to be off: a computer reconnecting for a moment still has its own list.
    if (!computer.id || computer.loaded || computer.connected || !isOffline(computer)) return [];
    const seen = new Set<string>();
    return (host.computers ?? []).flatMap(holder => holder.connected ? (holder.teleport?.copies ?? []).map(copy => ({ ...copy, holder: holder.id })) : [])
      .sort((a, b) => b.updated - a.updated || b.size - a.size)
      .filter(copy => copy.computer === computer.id && !copy.moved && !seen.has(copy.session) && !!seen.add(copy.session))
      .sort((a, b) => Number(!!b.open) - Number(!!a.open) || b.updated - a.updated);
  };
  // Sections folded away; and off computers whose closed conversations are listed too.
  const [folded, toggleFolded] = useComputerSet("pi-desk-folded-computers");
  const [closedShown, setClosedShown] = useState<Set<string>>(() => new Set());
  // Conversations waiting for a watch or timer, and closed ones, each fold under a heading per computer unless shown.
  const [waitingShown, toggleWaiting] = useComputerSet("pi-desk-resting-shown");
  const [closedRowsShown, toggleClosedRows] = useComputerSet("pi-desk-closed-shown");
  const computers = host.computers ?? [{ id: undefined, name: host.name, platform: host.platform, connected, updates: host.updates, storageError: host.storageError, refusedSignIns: host.refusedSignIns,
    connection: connected ? "connected" as const : "reconnecting" as const, parties: host.parties, release: host.release, remoteDesktop: host.remoteDesktop }];
  const groups = conversationGroups(host), chosen = groups.find(group => group.key === filter);
  const choose = (key: string) => { setGroup(key); localStorage.setItem("pi-desk-group", key); };
  // Without a filter, each group's conversations are together, in the order of the icons above; those in no group come last.
  const places = new Map(groups.flatMap((group, place) => group.items.map(item => [item.key, place] as const)));
  const place = (item: SessionView) => places.get(item.key) ?? groups.length;
  const listed: WorkspaceState["sessions"] = chosen ? [...chosen.items].sort(groupOrder)
    : host.sessions.filter(item => !item.home).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || place(a) - place(b) || rowOrder(a, b));
  // A group shows only the computers its conversations are on, starting with that of its first one.
  const shownComputers = chosen ? [...new Set(listed.map(item => item.computer))].flatMap(id => computers.filter(computer => computer.id === id)) : computers;
  const [handbook, setHandbook] = useState(false), [redrawn, setRedrawn] = useState(0);
  /** Opens "New conversation", in the chosen group; on New chat, where most of that group runs unless one of its conversations is open. */
  const create = (computer?: string) => {
    const there = (item: (typeof listed)[number]) => listed.filter(other => other.computer === item.computer).length;
    const near = chosen && !computer && !listed.some(item => item.key === selected)
      ? listed.filter(item => computers.find(known => known.id === item.computer)?.connected).sort((a, b) => there(b) - there(a))[0] : undefined;
    newConversation(computer ?? near?.computer, near?.cwd, undefined, chosen?.name);
  };
  /** A conversation's row in its computer's list. */
  const sessionRow = (item: SessionView, computer: (typeof computers)[number]) => {
    const renamable = computer.connected && item.state === "ready" && !!item.ui;
    if (renaming === item.key && renamable) return <div className="session-row" key={item.key}>
      <SidebarRename title={conversationTitle(item)} close={() => setRenaming("")}
        rename={name => api(`/sessions/${item.key}/command`, { id: crypto.randomUUID(), generation: item.ui!.generation, command: { kind: "name", name } })} />
    </div>;
    const status = rowStatus(item, unseen(item));
    /** What its handbook says it is for. */
    const purpose = computer.parties?.agents.find(agent => agent.id === (item.snapshot?.id ?? item.agentId))?.description;
    // Questions asked without waiting: the agent works on, so they show beside its activity rather than as it.
    const asked = status.questions === 1 ? "Question" : `${status.questions} questions`;
    // A conversation that isn't running shows the model it resumes with.
    const model = item.snapshot?.model ?? item.lastModel, thinking = item.snapshot ? item.snapshot.thinking : item.lastModel?.thinking;
    // Only among all conversations: with a group chosen, every row is in it.
    const group = chosen ? undefined : groups.find(group => group.items.some(member => member.key === item.key));
    return <div className="session-row" key={item.key}>
      <button className={`session-item ${selected === item.key ? "selected" : ""}${status.finished ? " unseen" : ""}`} onClick={() => select(item.key)} onDoubleClick={() => { if (renamable) setRenaming(item.key); }}
        title={[conversationTitle(item), purpose].filter(Boolean).join("\n\n")}>
        <Banner session={item} className="session-picture" />
        <span className={`status-dot ${status.dot}`} role="img" aria-label={status.questions ? asked : status.label} title={status.questions ? asked : status.label} />
        <span><span className="session-label-line">{group && <GroupMark group={group} />}<strong>{item.pinned ? "★ " : ""}{conversationTitle(item)}</strong></span>
          <small className="session-metadata"><span className="session-activity" title={status.title}>
            {status.label}</span>{status.questions > 0 && <><span aria-hidden="true">·</span><span className="session-question" title="The agent asked you something and carries on meanwhile">
            {asked}</span></>}<span className="session-folder" title={item.cwd}><span aria-hidden="true">· </span>{folderName(item.cwd)}</span>
            <span className="session-marks"><VersionTag session={item} computer={computer} />
            {model && <span className="session-model" title={`${model.name}${thinking && thinking !== "off" ? ` · ${thinking} reasoning` : ""}${item.workerRuntime ? ` · Desk ${item.workerRuntime.version}` : ""}${item.snapshot ? "" : " · resumes with these"}`}>
              <ProviderIcon id={model.provider} title={model.name} />
              <span>{model.provider === "anthropic" ? model.name.replace(/^Claude\s+/i, "") : model.name}</span></span>}</span></small></span>
      </button>
      <button type="button" className="icon-button session-settings" aria-label={`Settings for ${conversationTitle(item)}`} title="Conversation settings"
        onClick={() => openSettings("conversation", item.key)}><Icon name="sliders" /></button>
      {renamable && <button type="button" className="icon-button session-rename" aria-label={`Rename ${conversationTitle(item)}`} title="Rename (or double-click the name)"
        onClick={() => setRenaming(item.key)}><Icon name="edit" /></button>}
      <CloseConversationButton icon session={item} name={conversationTitle(item)} computer={computer.name} connected={computer.connected}
         disabled={selected === item.key && sending} report={report}
        confirmed={() => closed(item.key)} />
    </div>;
  };

  return <Navigation open={open} close={close}>
    <div className="group-buttons" role="group" aria-label="List one group">
      {groups.map(group => <GroupButton key={group.key} group={group} on={group === chosen} faded={!!chosen && group !== chosen}
        news={group !== chosen && group.items.some(item => needsUser(rowStatus(item, unseen(item))))}
        computers={computers.filter(computer => computer.connected).map(computer => computer.id ?? "").join(" ")} asked={redrawn}
        press={() => choose(group === chosen ? "" : group.key)} />)}
      <NewGroup computer={computers.find(computer => computer.connected)?.id} disabled={!connected} made={choose} />
      {chosen && <span className="group-chosen"><span>{chosen.name}</span>
        <button type="button" className="icon-button" aria-label={`${chosen.name} handbook`} title={`${chosen.name} handbook: what every agent in it reads`}
          disabled={!connected} onClick={() => setHandbook(true)}><Icon name="book" /></button></span>}
    </div>
    <div className="sidebar-actions">
      <button className={`icon-button home-button${home ? " selected" : ""}`} aria-label={!openInbox && waiting ? `Home: ${waiting} waiting for you` : "Home"} title={openInbox ? "Home" : "Home (Alt+I, and again for the next agent that waits for you)"}
        aria-current={home ? "page" : undefined} onClick={() => select("home")}>
        <Icon name="home" />
        {host.sessions.some(item => item.home && unseen(item)) && <span className="home-unread" title="New in Home" />}
        {!openInbox && count}
      </button>
      {openInbox && <button className={`icon-button home-button${selected === "inbox" ? " selected" : ""}`} aria-label={waiting ? `Inbox: ${waiting} waiting` : "Inbox"} title="Inbox: what waits for you and what each agent is doing"
        aria-current={selected === "inbox" ? "page" : undefined} onClick={openInbox}><Icon name="inbox" />{count}</button>}
      <button className={`icon-button home-button${selected === "dashboards" ? " selected" : ""}`} aria-label="Dashboards" title="Dashboards"
        aria-current={selected === "dashboards" ? "page" : undefined} onClick={() => select("dashboards")}><Icon name="dashboards" /></button>
      <button className="new-chat" aria-label="New conversation" title="New conversation (Ctrl+T)" onClick={() => create()}>
        <Icon name="plus" /> New chat
      </button>
      <button className="resume-chat" title="Resume conversation" aria-label="Resume conversation" onClick={resume}>
        <Icon name="clock" /> Resume
      </button>
    </div>
    <div className="sidebar-scroll">
    <nav className="session-list" aria-label="Computers">
      {chosen && !listed.length && <p className="group-empty muted">No conversations in {chosen.name} yet. New chats you start here join it, and others join by themselves when their work fits.</p>}
      {shownComputers.map(computer => <section key={computer.id ?? "local"} aria-label={computer.name}>
      <div className="computer-heading">
        <button type="button" className="computer-name" aria-expanded={!folded.has(computer.id ?? "local")}
          title={folded.has(computer.id ?? "local") ? `Show ${computer.name}'s conversations` : `Hide ${computer.name}'s conversations`}
          onClick={() => toggleFolded(computer.id ?? "local")}><OsIcon platform={computer.platform} /><strong>{computer.name}</strong>
          {folded.has(computer.id ?? "local") && host.sessions.some(item => item.computer === computer.id) &&
            <span className="computer-count">{listed.filter(item => item.computer === computer.id).length}</span>}
          <Icon name="chevron" /></button>
        <small title={"latency" in computer && computer.latency !== undefined ? `Connected; round trip to ${computer.name} ${computer.direct ? "directly on this computer" : "through the relay"}: ${computer.latency} ms` : connectionLabel(computer)}>
          <span className={`status-dot ${connectionTone(computer)}`} role="img" aria-label={connectionLabel(computer)} />
          {/* The green dot says connected; words only when something is wrong, so the name has the room. */}
          {computer.connection !== "connected" && connectionLabel(computer)}</small>
        {computer.remoteDesktop?.available && <button type="button"
          className={`icon-button computer-create${computer.remoteDesktop.viewing > 0 ? " computer-remote-active" : ""}`}
          aria-label={`Open remote desktop on ${computer.name}`}
          title={computer.remoteDesktop.viewing > 0 ? `Open remote desktop on ${computer.name} (${computer.remoteDesktop.viewing} connected)` : `Open remote desktop on ${computer.name}`}
          disabled={!computer.connected} onClick={() => openRemoteDesktop(computer.id)}><Icon name="computer" /></button>}
        <button className="icon-button computer-create" aria-label={`New agent on ${computer.name}`} title={`New agent on ${computer.name}`}
          disabled={!computer.connected} onClick={() => create(computer.id)}><Icon name="plus" /></button>
      </div>
      {!folded.has(computer.id ?? "local") && <>
      {computer.storageError && <details className="computer-storage-error"><summary><Icon name="warning" />Session save delayed</summary>
        <p>{computer.storageError}</p><button disabled={!computer.connected} onClick={() => void api("/storage/retry", {}, computer.id).catch(error => console.error("Catalog retry failed:", error))}>Retry saving</button>
      </details>}
      {computer.refusedSignIns?.map(item => <button key={item.provider} className="sidebar-update sign-in-refused" title={`${refusedSince(item)}: ${item.error}`}
        onClick={() => openSettings("accounts", undefined, item.provider, computer.id)}><Icon name="warning" /><span>Sign in to {item.name} again</span></button>)}
      {(computer.updates?.available || computer.updates?.pending || computer.updates?.phase === "preparing") &&
        <button className="sidebar-update" onClick={() => openSettings("computers")}>
          {computer.updates.phase === "applying" ? "Applying update…" : computer.updates.phase === "preparing" ? "Preparing update…"
            : computer.updates.pending ? "Update ready" : "Update available"} →
        </button>}
      {computer.connection === "upgrade" && <div className="sidebar-hint upgrade-hint"><p>Update this computer and the app. Native conversations are retained.</p>
        <button onClick={() => location.reload()}>Reload app</button></div>}
      {(() => {
        const rows = listed.filter(item => item.computer === computer.id);
        const id = computer.id ?? "local";
        /** The heading and rows of those waiting, or closed. Folded away, one still shows while it is open here or has something new. */
        const resting = (rank: number, shown: boolean, toggle: () => void, label: string, what: string) => {
          const items = rows.filter(item => sidebarGroup(item) === rank);
          if (!items.length) return null;
          return <>
            <button type="button" className="resting-toggle" aria-expanded={shown} title={`${shown ? "Hide" : "Show"} ${what}`} onClick={toggle}>
              <Icon name="chevron" /><span>{label}</span><span className="computer-count">{items.length}</span></button>
            {(shown ? items : items.filter(item => item.key === selected || unseen(item))).map(item => sessionRow(item, computer))}
          </>;
        };
        // A group is few enough to list whole.
        if (chosen) return rows.map(item => sessionRow(item, computer));
        return <>
          {rows.filter(item => sidebarGroup(item) === 0).map(item => sessionRow(item, computer))}
          {moves.filter(item => item.computer === computer.id).map(item => <div className="session-row kept-copy" key={item.id} role="status">
            <span className="kept-copy-name"><strong>{item.title}</strong><small>{item.recovery ? "Recovering a copy…" : "Moving here…"}</small></span></div>)}
          {resting(1, waitingShown.has(id), () => toggleWaiting(id), "Waiting", "conversations a watch or timer will wake")}
          {resting(2, closedRowsShown.has(id), () => toggleClosedRows(id), "Closed", "closed conversations")}
        </>;
      })()}
      {computer.connection !== "upgrade" && !host.sessions.some(item => item.computer === computer.id) &&
        (keptFor(computer).length > 0 ? <>{keptFor(computer).filter(copy => copy.open || closedShown.has(computer.id!)).map(copy => <div className="session-row kept-copy" key={copy.session}>
          <span className="kept-copy-name" title={`${copy.cwd} · last active ${localDateTime(copy.updated)}`}>
            <strong>{copy.title || folderName(copy.cwd)}</strong><small>{folderName(copy.cwd)} · {new Date(copy.updated).toLocaleDateString([], { day: "numeric", month: "short" })}</small></span>
          <button type="button" className="quiet-action" onClick={() => move({ source: computer as Computer, session: copy.session, title: copy.title || folderName(copy.cwd), cwd: copy.cwd, copy: { holder: copy.holder, updated: copy.updated } })}>Recover a copy…</button>
        </div>)}
        {/* Only what was open there is listed; the rest of what is kept, on asking. */}
        {keptFor(computer).some(copy => !copy.open) && <button type="button" className="quiet-action kept-more"
          onClick={() => setClosedShown(previous => { const next = new Set(previous); if (!next.delete(computer.id!)) next.add(computer.id!); return next; })}>
          {closedShown.has(computer.id!) ? "Hide closed conversations" : `Closed conversations (${keptFor(computer).filter(copy => !copy.open).length})…`}</button>}</> :
        <p className="sidebar-hint">{"loaded" in computer && computer.loaded === false && computer.presence?.online !== false
          ? <span className="sidebar-loading"><span className="loading-spinner" aria-hidden="true" />Loading conversations…</span>
          : computer.connected ? "No open sessions." : "Connect to see open sessions."}</p>)}
      </>}
      </section>)}
    </nav>
    </div>
    {handbook && chosen && <GroupHandbook group={chosen.name} computer={computers.find(computer => computer.connected)?.id}
      redrawn={() => setRedrawn(count => count + 1)} close={() => setHandbook(false)} />}
    <div className="sidebar-bottom">
      <CallStrip />
      {appUpdate && <button className="sidebar-update" title="It loads by itself when this tab has been out of sight for a few minutes."
        onClick={() => location.reload()}><Icon name="update" /><span>New version of Desk: reload</span></button>}
      <button onClick={() => openSettings("index")}>
        <Icon name="settings" /><span>Settings</span>
      </button>
      <div className="host-label" title="Connections from this browser">
        <span
          className={`status-dot ${connectionTone({ connection: transportConnected ? "connected" : host.computers?.[0]?.connection ?? "connecting" })}`}
        />
        <span>{host.name}</span>
        <small>{host.computers ? `${host.computers.filter(computer => computer.connected).length}/${host.computers.length} connected` : connected ? "Connected" : "Reconnecting"}</small>
      </div>
    </div>
  </Navigation>;
}
