import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { GROUP_NAME_LIMIT, groupKey } from "../../../pi-agents/groups.ts";
import { api } from "./connection.ts";
import { Icon } from "./icons.tsx";
import { Modal } from "./surfaces.tsx";
import type { WorkspaceSession, WorkspaceState } from "./workspace.ts";

export interface ConversationGroup { key: string; name: string; items: WorkspaceSession[] }

/** The user's groups by name, each with its conversations from every computer; one made a moment ago may have reached only some of them. */
export function conversationGroups(host: WorkspaceState): ConversationGroup[] {
  const groups = new Map<string, ConversationGroup>();
  for (const name of host.computers?.flatMap(computer => computer.groups ?? []) ?? host.groups ?? []) if (!groups.has(groupKey(name))) groups.set(groupKey(name), { key: groupKey(name), name, items: [] });
  for (const item of host.sessions) if (item.group && !item.home) groups.get(groupKey(item.group))?.items.push(item);
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Group icons by group, also kept in this browser, so a page shows them at once: each group's button loads its icon, and the marks on its conversations show it too. */
const icons = new Map<string, string | undefined>(), iconListeners = new Set<() => void>();
const stored = (key: string) => `pi-desk:group-icon:${key}`;
function loadedIcon(key: string): string | undefined {
  if (!icons.has(key)) {
    let icon: string | null = null;
    try { icon = localStorage.getItem(stored(key)); } catch { /* Storage can be refused: it loads as if new. */ }
    icons.set(key, icon ?? undefined);
  }
  return icons.get(key);
}
function keepIcon(key: string, icon: string): void {
  if (loadedIcon(key) === icon) return;
  icons.set(key, icon);
  try { localStorage.setItem(stored(key), icon); } catch { /* Refused or full: it lasts as long as the page. */ }
  for (const listener of iconListeners) listener();
}
const useLoadedIcon = (key: string): string | undefined =>
  useSyncExternalStore(listener => { iconListeners.add(listener); return () => { iconListeners.delete(listener); }; }, () => loadedIcon(key));
const ICON_DRAWING_MS = 4_000, ICON_RETRY_MS = [5_000, 15_000, 60_000, 5 * 60_000];
/**
 * A group's icon once a computer has it. `computers` are the connected ones, separated by spaces: the first draws the
 * icon if there is none, or the next when it can't. When none answers with one, they are asked again later: a computer
 * still counts as connected while its connection drops for a moment, so `computers` needn't change when it is back.
 * `asked` changes when a new icon was asked for.
 */
function useGroupIcon(name: string, computers: string, asked: number): string | undefined {
  const key = groupKey(name);
  useEffect(() => {
    const ids = computers.split(" ");
    let timer: ReturnType<typeof setTimeout> | undefined, left = false, at = 0, tries = 0, rounds = 0;
    const ask = (): void => void api<{ icon?: string; drawing?: boolean }>(`/groups/icon?group=${encodeURIComponent(name)}`, undefined, ids[at] || undefined).catch(() => ({}))
      .then((result: { icon?: string; drawing?: boolean }) => {
        if (left) return;
        if (result.icon) keepIcon(key, result.icon);
        if (result.drawing && ++tries < 60) timer = setTimeout(ask, ICON_DRAWING_MS);
        else if (!result.icon) {
          if (++at < ids.length) { ask(); return; }
          at = 0;
          timer = setTimeout(ask, ICON_RETRY_MS[Math.min(rounds++, ICON_RETRY_MS.length - 1)]);
        }
      });
    if (computers || !ids[0]) ask();
    return () => { left = true; clearTimeout(timer); };
  }, [key, computers, asked]);
  return useLoadedIcon(key);
}

const iconStyle = (icon: string | undefined) => icon ? { backgroundImage: `url("${icon}")` } : undefined;
const initial = (name: string) => name.slice(0, 1).toUpperCase();

/** The small icon before a conversation's name that says which group it is in. */
export function GroupMark({ group }: { group: ConversationGroup }) {
  const icon = useLoadedIcon(group.key);
  return <span className="group-mark" role="img" aria-label={`In ${group.name}`} title={`In ${group.name}`} style={iconStyle(icon)}>{!icon && initial(group.name)}</span>;
}

/** A group's button: pressed, only its conversations are listed; pressed again, all are. */
export function GroupButton({ group, on, faded, news, computers, asked, press }: {
  group: ConversationGroup; on: boolean; faded: boolean; news: boolean; computers: string; asked: number; press: () => void;
}) {
  const icon = useGroupIcon(group.name, computers, asked);
  return <button type="button" className={`group-button${faded ? " faded" : ""}`} aria-pressed={on} aria-label={group.name} onClick={press}
    title={on ? `${group.name}: press again for all conversations` : `${group.name}: ${group.items.length} conversation${group.items.length === 1 ? "" : "s"}${news ? ", something needs you" : ""}`}
    style={iconStyle(icon)}>{!icon && <span>{initial(group.name)}</span>}{news && <i className="group-news" />}</button>;
}

/** Makes a group: a + that becomes a field for its name. `computer` is any connected one, as the others get the group from it. */
export function NewGroup({ computer, disabled, made }: { computer?: string; disabled: boolean; made: (key: string) => void }) {
  const [name, setName] = useState<string>(), [error, setError] = useState("");
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!name?.trim()) { setName(undefined); return; }
    try { made(groupKey((await api<{ group: string }>("/groups", { group: name }, computer)).group)); setName(undefined); setError(""); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  if (name === undefined) return <button type="button" className="group-add" aria-label="New group" disabled={disabled} onClick={() => setName("")}
    title="New group: conversations join the one their work belongs to"><Icon name="plus" /></button>;
  return <form className="group-naming" onSubmit={event => void create(event)}>
    <input autoFocus aria-label="Name of the new group" placeholder="New group, such as Tax" maxLength={GROUP_NAME_LIMIT} value={name} onChange={event => setName(event.target.value)}
      onBlur={() => { if (!name.trim()) setName(undefined); }}
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setName(undefined); setError(""); } }} />
    <button className="quiet-action">Create</button>
    {error && <p className="error-text" role="alert">{error}</p>}
  </form>;
}

/** A group's handbook, to read and edit. `computer` is any connected one: each has the file, and a change reaches the others. */
export function GroupHandbook({ group, computer, redrawn, close }: { group: string; computer?: string; redrawn: () => void; close: () => void }) {
  const [was, setWas] = useState<string>(), [text, setText] = useState(""), [saving, setSaving] = useState(false), [error, setError] = useState(""), [deleting, setDeleting] = useState(false);
  const failed = (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure));
  useEffect(() => {
    let left = false;
    api<{ text: string }>(`/groups/handbook?group=${encodeURIComponent(group)}`, undefined, computer)
      .then(result => { if (!left) { setWas(result.text); setText(result.text); } }, failure => { if (!left) failed(failure); });
    return () => { left = true; };
  }, [group, computer]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true); setError("");
    try { await api("/groups/handbook", { group, text, was }, computer); close(); }
    catch (failure) { failed(failure); setSaving(false); }
  };
  return <Modal title={`${group} handbook`} className="group-handbook" close={close}>
    <form onSubmit={event => void save(event)}>
      <p className="muted">Every agent in {group} reads this. They add to it when you give an instruction meant for all of them.</p>
      <textarea aria-label={`${group} handbook`} data-autofocus disabled={was === undefined || saving} value={text} onChange={event => setText(event.target.value)}
        placeholder={was === undefined ? "" : "One line for each thing they should all know"} />
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="quiet-action" title="Its conversations stay, in no group; its handbook goes" onBlur={() => setDeleting(false)}
          onClick={() => deleting ? void api("/groups/delete", { group }, computer).then(close, failed) : setDeleting(true)}>{deleting ? "Delete it and its handbook?" : "Delete group"}</button>
        <button type="button" className="quiet-action group-redraw" onClick={() => void api("/groups/icon", { group }, computer).then(() => { redrawn(); close(); }, failed)}>Draw a new icon</button>
        <button type="button" onClick={close}>Cancel</button>
        <button className="primary" disabled={was === undefined || saving || text.trim() === was}>{saving ? "Saving…" : "Save"}</button>
      </div>
    </form>
  </Modal>;
}
