import { useState } from "react";
import { api } from "./connection.ts";
import { isOffline } from "./connection-state.ts";
import { Icon } from "./icons.tsx";
import type { Computer, WorkspaceState } from "./workspace.ts";

/** Parts of the sidebar that have been toggled, by ID or name; kept per browser under `key`. */
export function useToggled(key: string): [Set<string>, (id: string) => void] {
  const [ids, setIds] = useState<Set<string>>(() => { try { return new Set(JSON.parse(localStorage.getItem(key) ?? "[]")); } catch { return new Set(); } });
  const toggle = (id: string) => setIds(previous => {
    const next = new Set(previous); if (!next.delete(id)) next.add(id);
    localStorage.setItem(key, JSON.stringify([...next])); return next;
  });
  return [ids, toggle];
}

/** Renames a conversation or a group in place in the sidebar: Enter saves, Escape or leaving the field cancels. */
export function SidebarRename({ title, label = "Conversation name", limit = 300, rename, close }: { title: string; label?: string; limit?: number; rename: (name: string) => Promise<unknown>; close: () => void }) {
  const [draft, setDraft] = useState(title), [saving, setSaving] = useState(false), [error, setError] = useState("");
  const save = async () => {
    if (saving) return;
    if (!draft.trim() || draft.trim() === title) { close(); return; }
    setSaving(true); setError("");
    try { await rename(draft.trim()); close(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); setSaving(false); }
  };
  return <form className="session-rename-form" onSubmit={event => { event.preventDefault(); void save(); }}>
    <input autoFocus aria-label={label} maxLength={limit} value={draft} disabled={saving} onFocus={event => event.currentTarget.select()}
      onChange={event => setDraft(event.target.value)} onBlur={() => { if (!saving && !error) close(); }}
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }} />
    {error && <small className="error-text" role="alert">{error}</small>}
  </form>;
}

/** An off computer's conversations that another computer keeps copies of, for recovery: those open there first. */
export function keptCopies(host: WorkspaceState, computer: { id?: string; connected?: boolean; loaded?: boolean; presence?: { online: boolean } }) {
  // Only once it is known to be off: a computer reconnecting for a moment still has its own list.
  if (!computer.id || computer.loaded || computer.connected || !isOffline(computer)) return [];
  const seen = new Set<string>();
  return (host.computers ?? []).flatMap(holder => holder.connected ? (holder.teleport?.copies ?? []).map(copy => ({ ...copy, holder: holder.id })) : [])
    .sort((a, b) => b.updated - a.updated || b.size - a.size)
    .filter(copy => copy.computer === computer.id && !copy.moved && !seen.has(copy.session) && !!seen.add(copy.session))
    .sort((a, b) => Number(!!b.open) - Number(!!a.open) || b.updated - a.updated);
}

/** What a computer needs the user to know: saving failed, an update, or a version this app can't talk to. */
export function ComputerNotices({ computer, openSettings }: {
  computer: Pick<Computer, "connected" | "connection" | "updates" | "storageError"> & { id?: string }; openSettings: (section: string) => void;
}) {
  return <>
    {computer.storageError && <details className="computer-storage-error"><summary><Icon name="warning" />Session save delayed</summary>
      <p>{computer.storageError}</p><button disabled={!computer.connected} onClick={() => void api("/storage/retry", {}, computer.id).catch(error => console.error("Catalog retry failed:", error))}>Retry saving</button>
    </details>}
    {(computer.updates?.available || computer.updates?.pending || computer.updates?.phase === "preparing") &&
      <button className="sidebar-update" onClick={() => openSettings("computers")}>
        {computer.updates.phase === "applying" ? "Applying update…" : computer.updates.phase === "preparing" ? "Preparing update…"
          : computer.updates.pending ? "Update ready" : "Update available"} →
      </button>}
    {computer.connection === "upgrade" && <div className="sidebar-hint upgrade-hint"><p>Update this computer and the app. Native conversations are retained.</p>
      <button onClick={() => location.reload()}>Reload app</button></div>}
  </>;
}
