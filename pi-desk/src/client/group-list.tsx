import { useEffect, useRef, useState, type DragEvent } from "react";
import { openQuestions, unseen } from "../shared/attention.ts";
import type { ConversationGroups } from "../shared/groups.ts";
import { activityLabel, backgroundWork, planProgress, rowPlace, rowStatus, sessionActivity, type RowPlace } from "./activity.ts";
import { CloseConversationButton } from "./close-conversation.tsx";
import { connectionLabel, connectionTone, isOffline } from "./connection-state.ts";
import { api } from "./connection.ts";
import { Icon } from "./icons.tsx";
import type { MoveRequest } from "./move-conversation.tsx";
import type { NewConversation } from "./new-conversation.tsx";
import { OsIcon } from "./os-icon.tsx";
import { Banner } from "./picture.tsx";
import { ComputerNotices, keptCopies, SidebarRename, useToggled } from "./sidebar-parts.tsx";
import { conversationTitle, folderName, type Computer, type WorkspaceSession, type WorkspaceState } from "./workspace.ts";
import "./group-list.css";

const SAVED = "pi-desk:groups";
/** The groups Home keeps, or as this browser last had them while the computer that keeps them can't be reached. */
export function useGroups(host: WorkspaceState): ConversationGroups | undefined {
  const live = host.groups ?? host.computers?.find(computer => computer.groups)?.groups;
  const [saved] = useState<ConversationGroups | undefined>(() => { try { return JSON.parse(localStorage.getItem(SAVED) ?? "null") ?? undefined; } catch { return undefined; } });
  useEffect(() => { if (live) try { localStorage.setItem(SAVED, JSON.stringify(live)); } catch { /* Kept for this visit. */ } }, [live]);
  return live ?? saved;
}

type Machine = Pick<Computer, "name" | "platform" | "connected" | "connection" | "updates" | "storageError"> & Partial<Computer>;
const KINDS = "pi-desk:computer-kinds";
const kinds: Record<string, string> = (() => { try { return JSON.parse(localStorage.getItem(KINDS) ?? "{}"); } catch { return {}; } })();
/** The icon a row shows for its computer: the workspace server, a Windows laptop, or another. Remembered, since an off computer doesn't say. */
function computerKind(computer: Machine): "cloud" | "briefcase" | "computer" {
  const id = computer.id ?? "local", kind = computer.teleport?.hold ? "cloud" : computer.platform === "win32" ? "briefcase" : "computer";
  if (computer.platform && kinds[id] !== kind) { kinds[id] = kind; try { localStorage.setItem(KINDS, JSON.stringify(kinds)); } catch { /* Kept for this visit. */ } }
  return kinds[id] as typeof kind | undefined ?? kind;
}
/** Where a conversation runs: an icon, amber while that computer is off. The usual computer has none unless it is off. */
function ComputerMark({ computer, usual }: { computer: Machine | undefined; usual?: string }) {
  if (!computer) return null;
  const off = isOffline(computer) && !computer.connected, kind = computerKind(computer);
  if (!off && computer.id === usual) return null;
  const label = off ? `${computer.name} is offline` : `On ${computer.name}`;
  return <span className={`group-computer${off ? " off" : ""}`} role="img" aria-label={label} title={label}><Icon name={kind} /></span>;
}

/** How long ago, as briefly as a row has room for. */
const age = (since: number, now: number) => { const minutes = Math.max(0, Math.round((now - since) / 60_000));
  return minutes < 1 ? "now" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`; };
function useMinute(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  return now;
}

/** What a conversation needs the user for, in its own words where it has any. */
function need(item: WorkspaceSession): string {
  const [question, ...more] = openQuestions(item);
  if (question) return `${question.form.title}${more.length ? ` (and ${more.length} more)` : ""}`;
  if (item.signIn) return `Sign in to ${item.signIn.name} again so it can carry on.`;
  const activity = sessionActivity(item);
  if (activity === "failed" || activity === "interrupted" || activity === "unanswered") return item.error ?? activityLabel(activity);
  return item.says ?? (activity === "error" ? "Stopped on an error" : "Finished");
}
/** A row's right-hand note: how long it has waited, when it wakes, or what it is doing when that isn't plain work. */
function note(item: WorkspaceSession, place: RowPlace, now: number): string {
  if (place === "needs" || place === "idle") return item.finished && !openQuestions(item).length ? age(item.finished, now) : "";
  const background = backgroundWork(item), activity = sessionActivity(item);
  if (background) return background.label.replace(/^Wakes /, "").replace(/^Watching · (?:1 )?/, "Every ");
  return place === "working" && activity !== "running" ? activityLabel(activity) : "";
}

const idOf = (item: WorkspaceSession) => item.agentId ?? item.snapshot?.id;
const PLACES: RowPlace[] = ["needs", "working", "idle", "later", "closed"];

/**
 * The sidebar's conversations in the groups Home keeps, whichever computers they run on. A group's order never changes
 * by itself, so things stay where they were; within it, what needs the user comes first and is the only thing shown
 * large. A group with nothing under way is one line. Dragging a row to another group moves it for good.
 */
export function GroupList({ host, computers, groups, selected, sending, select, newConversation, openSettings, move, moves, report, closed }: {
  host: WorkspaceState; computers: Machine[]; groups: ConversationGroups; selected: string; sending: boolean;
  select: (key: string) => void; newConversation: NewConversation; openSettings: (section: string, key?: string) => void;
  move: (request: MoveRequest) => void; moves: { id: string; title: string; computer: string; recovery: boolean }[];
  report: (error: string) => void; closed: (key: string) => void;
}) {
  const now = useMinute();
  /** The conversation (by key) or group (as "group:<name>") being renamed. */
  const [renaming, setRenaming] = useState("");
  const [dragged, setDragged] = useState<string>(), [over, setOver] = useState<string>();
  // Groups opened or folded against their usual state, which is open while anything in them is under way.
  const [unusual, toggleUnusual] = useToggled("pi-desk:groups-unusual"), [closedShown, toggleClosed] = useToggled("pi-desk:groups-closed-shown");
  const [copiesShown, setCopiesShown] = useState("");
  const keeper = host.computers?.find(computer => computer.groups), editable = !host.computers || !!keeper?.connected;
  const change = (body: { conversations: string[]; group: string } | { from: string; to: string }) => api("/home/groups", body, keeper?.id);
  const machine = (id: string | undefined) => computers.find(computer => computer.id === id);
  // One that hasn't said what it runs may be any kind, so it is a last choice.
  const plain = computers.filter(computer => computerKind(computer) === "computer"), usual = (plain.find(computer => computer.platform) ?? plain[0])?.id;

  // Looking at a conversation that needed the user keeps its row large until they turn to another, so the list
  // doesn't move under the pointer.
  const held = useRef({ key: "", loud: false });
  const places = new Map(host.sessions.map(item => [item.key, rowPlace(item, unseen(item))]));
  if (held.current.key !== selected) held.current = { key: selected, loud: places.get(selected) === "needs" };
  const place = (item: WorkspaceSession): RowPlace => { const at = places.get(item.key)!; return (at === "idle" || at === "closed") && held.current.loud && item.key === selected ? "needs" : at; };
  /** Until Home has sorted it, a conversation an agent started is with that agent's. */
  const groupOf = (id: string | undefined, creator?: string) => {
    const name = ((id ? groups.members[id] : undefined) ?? (creator ? groups.members[creator.split("@")[0]!] : undefined))?.group ?? "";
    return groups.order.includes(name) ? name : "";
  };
  const conversations = host.sessions.filter(item => !item.home);
  const copies = computers.flatMap(computer => keptCopies(host, computer).map(copy => ({ ...copy, off: computer })));
  const sections = [...groups.order, ""].map(name => {
    const items = conversations.filter(item => groupOf(idOf(item), item.createdBy) === name).sort((a, b) => {
      const at = place(a), other = PLACES.indexOf(at) - PLACES.indexOf(place(b));
      if (other) return other;
      // Longest waiting first; soonest to wake first.
      if (at === "needs") return Number(!openQuestions(a).length) - Number(!openQuestions(b).length) || (a.finished ?? 0) - (b.finished ?? 0) || a.created - b.created;
      if (at === "later") return (a.wakes ?? Infinity) - (b.wakes ?? Infinity) || b.created - a.created;
      return Number(!!b.pinned) - Number(!!a.pinned) || b.created - a.created;
    });
    return { name, items, copies: copies.filter(copy => copy.open && groupOf(copy.session) === name) };
  }).filter(section => section.items.length || section.copies.length);

  const needing = sections.flatMap(section => section.items).filter(item => places.get(item.key) === "needs").map(item => item.key);
  const list = useRef<HTMLDivElement>(null);
  const next = () => {
    const key = needing[(needing.indexOf(selected) + 1) % needing.length]!;
    select(key);
    list.current?.querySelector(`[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const row = (item: WorkspaceSession) => {
    const computer = machine(item.computer), at = place(item), title = conversationTitle(item), activity = sessionActivity(item), status = rowStatus(item, unseen(item));
    const connected = !!computer?.connected, renamable = connected && item.state === "ready" && !!item.ui;
    if (renaming === item.key && renamable) return <div className="session-row" key={item.key}>
      <SidebarRename title={title} close={() => setRenaming("")}
        rename={name => api(`/sessions/${item.key}/command`, { id: crypto.randomUUID(), generation: item.ui!.generation, command: { kind: "name", name } })} /></div>;
    const model = item.snapshot?.model ?? item.lastModel, progress = at === "working" ? planProgress(item) : undefined, said = note(item, at, now);
    const about = [status.title ?? status.label, computer?.name, folderName(item.cwd), model?.name].filter(Boolean).join(" · ");
    return <div className={`session-row group-row ${at}${computer && isOffline(computer) && !connected ? " off" : ""}${dragged === item.key ? " dragged" : ""}`} key={item.key} data-key={item.key}
      draggable={editable && !!idOf(item)} onDragEnd={() => { setDragged(undefined); setOver(undefined); }}
      onDragStart={event => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", title); setDragged(item.key); }}>
      <button className={`group-item${selected === item.key ? " selected" : ""}`} title={about} onClick={() => select(item.key)} onDoubleClick={() => { if (renamable) setRenaming(item.key); }}>
        {at === "needs" && <Banner session={item} className="session-picture" />}
        <span className="group-line"><strong>{item.pinned ? "★ " : ""}{title}</strong>
          <span className="group-side">{said}
            {["running", "starting", "connecting", "updating", "closing"].includes(activity) && <span className={`status-dot ${activity}`} role="img" aria-label={activityLabel(activity)} />}
            <ComputerMark computer={computer} usual={usual} /></span></span>
        {at === "needs" && <span className="group-need">{need(item)}</span>}
        {progress !== undefined && <span className="group-progress" role="progressbar" aria-label="Plan" aria-valuenow={Math.round(progress * 100)}><i style={{ width: `${progress * 100}%` }} /></span>}
      </button>
      <span className="group-actions">
        <button type="button" className="icon-button" aria-label={`Settings for ${title}`} title="Conversation settings" onClick={() => openSettings("conversation", item.key)}><Icon name="sliders" /></button>
        {renamable && <button type="button" className="icon-button" aria-label={`Rename ${title}`} title="Rename (or double-click the name)" onClick={() => setRenaming(item.key)}><Icon name="edit" /></button>}
        <CloseConversationButton icon session={item} name={title} computer={computer?.name ?? ""} connected={connected}
          disabled={selected === item.key && sending} report={report} confirmed={() => closed(item.key)} /></span>
    </div>;
  };

  /** Dropping the dragged conversation on a group, which is where it stays. */
  const target = (name: string) => {
    const item = dragged ? conversations.find(entry => entry.key === dragged) : undefined;
    if (!item || groupOf(idOf(item), item.createdBy) === name) return {};
    return {
      onDragOver: (event: DragEvent) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setOver(name); },
      onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(undefined); },
      onDrop: (event: DragEvent) => { event.preventDefault(); setOver(undefined); setDragged(undefined);
        change({ conversations: [idOf(item)!], group: name }).catch(error => report(`${conversationTitle(item)} wasn't moved: ${error instanceof Error ? error.message : String(error)}`)); },
    };
  };

  return <>
    {needing.length > 0 && <button type="button" className="needs-next" title="Go to the next conversation that needs you" onClick={next}>
      <span>{needing.length === 1 ? "1 needs you" : `${needing.length} need you`}</span><Icon name="chevron" /></button>}
    <div className="sidebar-scroll" ref={list}>
      <nav className="session-list group-list" aria-label="Conversations">
        {sections.map(({ name, items, copies: copied }) => {
          const title = name || (groups.order.length ? "One-offs" : "Conversations"), key = name || "\0alone";
          const active = items.some(item => ["needs", "working", "idle"].includes(places.get(item.key)!)), shown = active !== unusual.has(key);
          const finished = items.filter(item => place(item) === "closed"), rest = items.filter(item => place(item) !== "closed");
          // Folded away, a conversation still shows while it is open here or needs the user.
          const kept = (item: WorkspaceSession) => item.key === selected || place(item) === "needs";
          // With only closed conversations, opening the group shows them.
          const all = !rest.length || closedShown.has(key), wakes = shown ? undefined : rest.find(item => item.wakes);
          const recent = items.filter(item => machine(item.computer)?.connected).sort((a, b) => Math.max(b.finished ?? 0, b.seen ?? 0, b.created) - Math.max(a.finished ?? 0, a.seen ?? 0, a.created))[0];
          return <section key={key} aria-label={title} className={over === name ? "group-over" : undefined} {...target(name)}>
            {renaming === `group:${name}` ? <SidebarRename title={name} label="Group name" limit={40} close={() => setRenaming("")} rename={to => change({ from: name, to })} /> :
            <div className="group-heading">
              <button type="button" className="group-name" aria-expanded={shown} title={`${shown ? "Hide" : "Show"} ${title}${name && editable ? " (double-click to rename)" : ""}`}
                onClick={event => { if (event.detail < 2) toggleUnusual(key); }} onDoubleClick={() => { if (!name || !editable) return; toggleUnusual(key); setRenaming(`group:${name}`); }}>
                <strong>{title}</strong><Icon name="chevron" />{!shown && <span className="computer-count">{items.length}</span>}
                {wakes && <small>Wakes {note(wakes, "later", now)}</small>}</button>
              {name && <button type="button" className="icon-button computer-create" aria-label={`New conversation in ${name}`} title={`New conversation in ${name}`}
                onClick={() => newConversation(recent?.computer, recent?.cwd, undefined, name)}><Icon name="plus" /></button>}
            </div>}
            {(shown ? rest : rest.filter(kept)).map(row)}
            {shown && copied.map(copy => <div className="session-row group-row closed off" key={copy.session}>
              <button type="button" className="group-item" title={`${copy.off.name} is offline. Recover a copy to carry on elsewhere.`}
                onClick={() => move({ source: copy.off as Computer, session: copy.session, title: copy.title || folderName(copy.cwd), cwd: copy.cwd, copy: { holder: copy.holder, updated: copy.updated } })}>
                <span className="group-line"><strong>{copy.title || folderName(copy.cwd)}</strong><span className="group-side"><ComputerMark computer={copy.off} usual={usual} /></span></span></button></div>)}
            {(shown && all ? finished : finished.filter(kept)).map(row)}
            {shown && finished.length > 0 && rest.length > 0 && <button type="button" className="group-closed" aria-expanded={all} onClick={() => toggleClosed(key)}>
              {all ? "Hide closed" : `${finished.length} closed`}</button>}
          </section>;
        })}
        {computers.map(computer => {
          const arriving = moves.filter(item => item.computer === computer.id), hidden = keptCopies(host, computer).filter(copy => !copy.open);
          const loading = computer.connected && computer.loaded === false;
          if (computer.connection === "connected" && !loading && !arriving.length && !computer.storageError && !computer.updates?.available && !computer.updates?.pending && computer.updates?.phase !== "preparing") return null;
          return <section key={computer.id ?? "local"} aria-label={computer.name} className="group-machine">
            <div className="computer-heading"><OsIcon platform={computer.platform} /><strong>{computer.name}</strong>
              <small><span className={`status-dot ${connectionTone(computer)}`} />{loading ? "Loading conversations…" : computer.connection !== "connected" && connectionLabel(computer)}</small>
              {hidden.length > 0 && <button type="button" className="quiet-action" aria-expanded={copiesShown === computer.id} onClick={() => setCopiesShown(copiesShown === computer.id ? "" : computer.id!)}>
                {copiesShown === computer.id ? "Hide copies" : `${hidden.length} copies`}</button>}</div>
            <ComputerNotices computer={computer} openSettings={openSettings} />
            {arriving.map(item => <p className="sidebar-hint" key={item.id} role="status">{item.recovery ? "Recovering a copy of" : "Moving"} {item.title}…</p>)}
            {copiesShown === computer.id && hidden.map(copy => <div className="session-row group-row closed" key={copy.session}><button type="button" className="group-item"
              onClick={() => move({ source: computer as Computer, session: copy.session, title: copy.title || folderName(copy.cwd), cwd: copy.cwd, copy: { holder: copy.holder, updated: copy.updated } })}>
              <span className="group-line"><strong>{copy.title || folderName(copy.cwd)}</strong><span className="group-side">{age(copy.updated, now)}</span></span></button></div>)}
          </section>;
        })}
      </nav>
    </div>
  </>;
}
