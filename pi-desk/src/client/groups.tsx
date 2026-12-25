import { useEffect, useState, type FormEvent } from "react";
import { groupKey } from "../../../pi-agents/groups.ts";
import { api } from "./connection.ts";
import { Modal } from "./surfaces.tsx";
import type { WorkspaceSession } from "./workspace.ts";

export interface ConversationGroup { key: string; name: string; items: WorkspaceSession[] }

/** The user's groups by name, each with its conversations from every computer. */
export function conversationGroups(sessions: readonly WorkspaceSession[]): ConversationGroup[] {
  const groups = new Map<string, ConversationGroup>();
  for (const item of sessions) if (item.group && !item.home) {
    const key = groupKey(item.group), group = groups.get(key);
    if (group) group.items.push(item); else groups.set(key, { key, name: item.group, items: [item] });
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Group icons loaded so far, by group. */
const icons = new Map<string, string>();
/**
 * A group's icon once a computer has it. `computers` are the connected ones, separated by spaces: the first draws the
 * icon if there is none, or the next when it can't. `asked` changes when a new icon was asked for.
 */
function useGroupIcon(name: string, computers: string, asked: number): string | undefined {
  const key = groupKey(name), [, loaded] = useState("");
  useEffect(() => {
    const ids = computers.split(" ");
    let timer: ReturnType<typeof setTimeout> | undefined, left = false, at = 0, tries = 0;
    const ask = (): void => void api<{ icon?: string; drawing?: boolean }>(`/groups/icon?group=${encodeURIComponent(name)}`, undefined, ids[at] || undefined).catch(() => ({}))
      .then((result: { icon?: string; drawing?: boolean }) => {
        if (left) return;
        if (result.icon) { icons.set(key, result.icon); loaded(result.icon); }
        if (result.drawing && ++tries < 60) timer = setTimeout(ask, 4_000);
        else if (!result.icon && ++at < ids.length) ask();
      });
    if (computers || !ids[0]) ask();
    return () => { left = true; clearTimeout(timer); };
  }, [key, computers, asked]);
  return icons.get(key);
}

/** A group's button: pressed, only its conversations are listed; pressed again, all are. */
export function GroupButton({ group, on, faded, news, computers, asked, press }: {
  group: ConversationGroup; on: boolean; faded: boolean; news: boolean; computers: string; asked: number; press: () => void;
}) {
  const icon = useGroupIcon(group.name, computers, asked);
  return <button type="button" className={`group-button${faded ? " faded" : ""}`} aria-pressed={on} aria-label={group.name} onClick={press}
    title={on ? `${group.name}: press again for all conversations` : `${group.name}: ${group.items.length} conversation${group.items.length === 1 ? "" : "s"}${news ? ", something needs you" : ""}`}
    style={icon ? { backgroundImage: `url("${icon}")` } : undefined}>{!icon && <span>{group.name.slice(0, 1).toUpperCase()}</span>}{news && <i className="group-news" />}</button>;
}

/** A group's handbook, to read and edit. `computer` is any connected one: each has the file, and a change reaches the others. */
export function GroupHandbook({ group, computer, redrawn, close }: { group: string; computer?: string; redrawn: () => void; close: () => void }) {
  const [was, setWas] = useState<string>(), [text, setText] = useState(""), [saving, setSaving] = useState(false), [error, setError] = useState("");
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
        <button type="button" className="quiet-action group-redraw" onClick={() => void api("/groups/icon", { group }, computer).then(() => { redrawn(); close(); }, failed)}>Draw a new icon</button>
        <button type="button" onClick={close}>Cancel</button>
        <button className="primary" disabled={was === undefined || saving || text.trim() === was}>{saving ? "Saving…" : "Save"}</button>
      </div>
    </form>
  </Modal>;
}
