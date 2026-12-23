import { localDateTime } from "./local-format.ts";
import { useState } from "react";
import { api } from "./connection.ts";
import { rowStatus, sidebarGroup } from "./activity.ts";
import { useAppUpdate } from "./app-update.ts";
import { CloseConversationButton } from "./close-conversation.tsx";
import { connectionLabel, connectionTone } from "./connection-state.ts";
import { VersionTag } from "./conversation-version.tsx";

import { Icon, ProviderIcon } from "./icons.tsx";
import type { MoveRequest } from "./move-conversation.tsx";
import type { NewConversation } from "./new-conversation.tsx";
import { OsIcon } from "./os-icon.tsx";
import { ComputerNotices, keptCopies, SidebarRename, useToggled } from "./sidebar-parts.tsx";
import { useSidebarMode } from "./sidebar-mode.ts";
import { GroupList, useGroups } from "./group-list.tsx";
import { Banner } from "./picture.tsx";

import type { SessionView } from "../shared/protocol.ts";
import { unseen } from "../shared/attention.ts";
import { Navigation } from "./surfaces.tsx";
import { conversationTitle, folderName, type Computer, type WorkspaceState } from "./workspace.ts";

/**
 * The conversation list: Home, then the conversations in groups (group-list.tsx) or by computer, as chosen in
 * Settings → Appearance (sidebar-mode.ts), with copies of an off computer's conversations to move elsewhere; a drawer
 * on phones.
 */
export function Sidebar({ open, close, host, connected, transportConnected, selected, sending, select, newConversation, resume, openSettings, move, moves, report, closed }: {
  open: boolean; close: () => void; host: WorkspaceState; connected: boolean;
  /** This browser's own connection, for a workspace without separate computers. */
  transportConnected: boolean;
  selected: string; sending: boolean;
  /** Shows a conversation or Home. */
  select: (key: string) => void;
  newConversation: NewConversation; resume: () => void; openSettings: (section: string, key?: string) => void;
  move: (request: MoveRequest) => void; report: (error: string) => void;
  /** Conversations on their way to a computer, by that computer's id. */
  moves: { id: string; title: string; computer: string; recovery: boolean }[];
  /** A conversation was closed from its row. */
  closed: (key: string) => void;
}) {
  const homeSelected = selected === "home", appUpdate = useAppUpdate();
  const groups = useGroups(host), grouped = useSidebarMode() === "groups" && groups;
  /** The conversation being renamed. */
  const [renaming, setRenaming] = useState("");
  // Sections folded away; and off computers whose closed conversations are listed too.
  const [folded, toggleFolded] = useToggled("pi-desk-folded-computers");
  const [closedShown, setClosedShown] = useState<Set<string>>(() => new Set());
  // Conversations waiting for a watch or timer, and closed ones, each fold under a heading per computer unless shown.
  const [waitingShown, toggleWaiting] = useToggled("pi-desk-resting-shown");
  const [closedRowsShown, toggleClosedRows] = useToggled("pi-desk-closed-shown");
  const computers = host.computers ?? [{ id: undefined, name: host.name, platform: host.platform, connected, updates: host.updates, storageError: host.storageError,
    connection: connected ? "connected" as const : "reconnecting" as const, parties: host.parties, release: host.release }];
  /** A conversation's row in its computer's list. */
  const sessionRow = (item: SessionView, computer: (typeof computers)[number]) => {
    const renamable = computer.connected && item.state === "ready" && !!item.ui;
    if (renaming === item.key && renamable) return <div className="session-row" key={item.key}>
      <SidebarRename title={conversationTitle(item)} close={() => setRenaming("")}
        rename={name => api(`/sessions/${item.key}/command`, { id: crypto.randomUUID(), generation: item.ui!.generation, command: { kind: "name", name } })} />
    </div>;
    const status = rowStatus(item, unseen(item));
    // Questions asked without waiting: the agent works on, so they show beside its activity rather than as it.
    const asked = status.questions === 1 ? "Question" : `${status.questions} questions`;
    // A conversation that isn't running shows the model it resumes with.
    const model = item.snapshot?.model ?? item.lastModel, thinking = item.snapshot ? item.snapshot.thinking : item.lastModel?.thinking;
    return <div className="session-row" key={item.key}>
      <button className={`session-item ${selected === item.key ? "selected" : ""}${status.finished ? " unseen" : ""}`} onClick={() => select(item.key)} onDoubleClick={() => { if (renamable) setRenaming(item.key); }}>
        <Banner session={item} className="session-picture" />
        <span className={`status-dot ${status.dot}`} role="img" aria-label={status.questions ? asked : status.label} title={status.questions ? asked : status.label} />
        <span><span className="session-label-line"><strong>{item.pinned ? "★ " : ""}{conversationTitle(item)}</strong></span>
          <small className="session-metadata"><span className="session-activity" title={status.title}>
            {status.label}</span>{status.questions > 0 && <><span aria-hidden="true">·</span><span className="session-question" title="The agent asked you something and carries on meanwhile">
            {asked}</span></>}<span aria-hidden="true">·</span><span className="session-folder" title={item.cwd}>{folderName(item.cwd)}</span>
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
    <div className="sidebar-actions">
      <button className={`icon-button home-button${homeSelected ? " selected" : ""}`} aria-label="Home" title="Home"
        aria-current={homeSelected ? "page" : undefined} onClick={() => select("home")}>
        <Icon name="home" />
        {host.sessions.some(item => item.home && unseen(item)) && <span className="home-unread" title="New in Home" />}
      </button>
      <button className="new-chat" aria-label="New conversation" title="New conversation (Ctrl+T)" onClick={() => newConversation()}>
        <Icon name="plus" /> New chat
      </button>
      <button className="resume-chat" title="Resume conversation" aria-label="Resume conversation" onClick={resume}>
        <Icon name="clock" /> Resume
      </button>
    </div>
    {grouped ? <GroupList host={host} computers={computers} groups={grouped} selected={selected} sending={sending} select={select}
      newConversation={newConversation} openSettings={openSettings} move={move} moves={moves} report={report} closed={closed} /> :
    <div className="sidebar-scroll">
    <nav className="session-list" aria-label="Computers">
      {computers.map(computer => <section key={computer.id ?? "local"} aria-label={computer.name}>
      <div className="computer-heading">
        <button type="button" className="computer-name" aria-expanded={!folded.has(computer.id ?? "local")}
          title={folded.has(computer.id ?? "local") ? `Show ${computer.name}'s conversations` : `Hide ${computer.name}'s conversations`}
          onClick={() => toggleFolded(computer.id ?? "local")}><OsIcon platform={computer.platform} /><strong>{computer.name}</strong>
          {folded.has(computer.id ?? "local") && host.sessions.some(item => item.computer === computer.id) &&
            <span className="computer-count">{host.sessions.filter(item => !item.home && item.computer === computer.id).length}</span>}
          <Icon name="chevron" /></button>
        <small title={"latency" in computer && computer.latency !== undefined ? `Connected; round trip to ${computer.name} ${computer.direct ? "directly on this computer" : "through the relay"}: ${computer.latency} ms` : connectionLabel(computer)}>
          <span className={`status-dot ${connectionTone(computer)}`} role="img" aria-label={connectionLabel(computer)} />
          {/* The green dot says connected; words only when something is wrong, so the name has the room. */}
          {computer.connection !== "connected" && connectionLabel(computer)}</small>
        <button className="icon-button computer-create" aria-label={`New agent on ${computer.name}`} title={`New agent on ${computer.name}`}
          disabled={!computer.connected} onClick={() => newConversation(computer.id)}><Icon name="plus" /></button>
      </div>
      {!folded.has(computer.id ?? "local") && <>
      <ComputerNotices computer={computer} openSettings={openSettings} />
      {(() => {
        // Within each group, open ones first.
        const rows = host.sessions.filter(item => !item.home && item.computer === computer.id)
          .sort((a, b) => sidebarGroup(a) - sidebarGroup(b) || Number(a.state === "closed") - Number(b.state === "closed")
            || Number(!!b.pinned) - Number(!!a.pinned) || b.created - a.created);
        const id = computer.id ?? "local";
        /** A folded group's heading and rows. Folded away, a conversation still shows while it is open here or has something new. */
        const group = (rank: number, shown: boolean, toggle: () => void, label: string, what: string) => {
          const items = rows.filter(item => sidebarGroup(item) === rank);
          if (!items.length) return null;
          return <>
            <button type="button" className="resting-toggle" aria-expanded={shown} title={`${shown ? "Hide" : "Show"} ${what}`} onClick={toggle}>
              <Icon name="chevron" /><span>{label}</span><span className="computer-count">{items.length}</span></button>
            {(shown ? items : items.filter(item => item.key === selected || unseen(item))).map(item => sessionRow(item, computer))}
          </>;
        };
        return <>
          {rows.filter(item => sidebarGroup(item) === 0).map(item => sessionRow(item, computer))}
          {moves.filter(item => item.computer === computer.id).map(item => <div className="session-row kept-copy" key={item.id} role="status">
            <span className="kept-copy-name"><strong>{item.title}</strong><small>{item.recovery ? "Recovering a copy…" : "Moving here…"}</small></span></div>)}
          {group(1, waitingShown.has(id), () => toggleWaiting(id), "Waiting", "conversations a watch or timer will wake")}
          {group(2, closedRowsShown.has(id), () => toggleClosedRows(id), "Closed", "closed conversations")}
        </>;
      })()}
      {computer.connection !== "upgrade" && !host.sessions.some(item => item.computer === computer.id) &&
        (keptCopies(host, computer).length > 0 ? <>{keptCopies(host, computer).filter(copy => copy.open || closedShown.has(computer.id!)).map(copy => <div className="session-row kept-copy" key={copy.session}>
          <span className="kept-copy-name" title={`${copy.cwd} · last active ${localDateTime(copy.updated)}`}>
            <strong>{copy.title || folderName(copy.cwd)}</strong><small>{folderName(copy.cwd)} · {new Date(copy.updated).toLocaleDateString([], { day: "numeric", month: "short" })}</small></span>
          <button type="button" className="quiet-action" onClick={() => move({ source: computer as Computer, session: copy.session, title: copy.title || folderName(copy.cwd), cwd: copy.cwd, copy: { holder: copy.holder, updated: copy.updated } })}>Recover a copy…</button>
        </div>)}
        {/* Only what was open there is listed; the rest of what is kept, on asking. */}
        {keptCopies(host, computer).some(copy => !copy.open) && <button type="button" className="quiet-action kept-more"
          onClick={() => setClosedShown(previous => { const next = new Set(previous); if (!next.delete(computer.id!)) next.add(computer.id!); return next; })}>
          {closedShown.has(computer.id!) ? "Hide closed conversations" : `Closed conversations (${keptCopies(host, computer).filter(copy => !copy.open).length})…`}</button>}</> :
        <p className="sidebar-hint">{"loaded" in computer && computer.loaded === false && computer.presence?.online !== false
          ? <span className="sidebar-loading"><span className="loading-spinner" aria-hidden="true" />Loading conversations…</span>
          : computer.connected ? "No open sessions." : "Connect to see open sessions."}</p>)}
      </>}
      </section>)}
    </nav>
    </div>}
    <div className="sidebar-bottom">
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
