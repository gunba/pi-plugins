import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "./connection.ts";
import { connectionLabel } from "./connection-state.ts";
import { FolderField } from "./folder-picker.tsx";
import { NewConversationModel, rememberModel, rememberedModel, type ModelChoice } from "./new-model.tsx";
import { Modal } from "./surfaces.tsx";
import type { Computer, WorkspaceSession, WorkspaceState } from "./workspace.ts";

/** Opens the dialog, on a computer, in a folder, with a model and for one of the sidebar's groups, each optional. */
export type NewConversation = (computer?: string, folder?: string, model?: ModelChoice, group?: string) => void;

/**
 * "New conversation": its dialog and state. `open` starts on a computer (by default the current conversation's, or
 * the first connected one) in a folder (by default the current conversation's on that computer, or the computer's),
 * with a model (by default the last one chosen on that computer), and an optional name, which otherwise comes from the first
 * message. Opened from one of the sidebar's groups, the conversation joins that group. Ctrl+T opens it too.
 */
export function useNewConversation({ host, session, current, created }: {
  host?: WorkspaceState; session?: WorkspaceSession; current?: Computer;
  /** The conversation was created: show it. */
  created: (key: string) => void;
}) {
  const [shown, setShown] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const createRequest = useRef(0);
  const [cwd, setCwd] = useState(""), [name, setName] = useState("");
  const [newComputer, setNewComputer] = useState<string>();
  const [newModel, setNewModel] = useState<ModelChoice>({ model: "", reasoning: "" });
  const [newGroup, setNewGroup] = useState("");
  // Conversations created for a group, until they have the native ID that groups name them by.
  const joining = useRef(new Map<string, string>());
  const keeper = host?.computers?.find(computer => computer.groups);
  useEffect(() => {
    for (const [key, group] of joining.current) {
      const item = host?.sessions.find(entry => entry.key === key), id = item?.agentId ?? item?.snapshot?.id;
      if (!id) continue;
      joining.current.delete(key);
      // Left out, it is on its own until Home sorts it.
      void api("/home/groups", { conversations: [id], group }, keeper?.id).catch(error => console.error("The conversation didn't join its group:", error));
    }
  }, [host?.sessions, keeper?.id]);
  async function create(event: FormEvent) {
    event.preventDefault();
    if (creating) return;
    const request = ++createRequest.current;
    setCreating(true); setCreateError("");
    try {
      rememberModel(newComputer, newModel);
      const result = await api<{ key: string }>("/sessions", { cwd, ...(name.trim() ? { name: name.trim() } : {}), ...(newModel.model ? { model: newModel.model } : {}),
        ...(newModel.reasoning ? { reasoning: newModel.reasoning } : {}) }, newComputer);
      if (request !== createRequest.current) return;
      if (newGroup) joining.current.set(result.key, newGroup);
      setShown(false);
      created(result.key);
    } catch (error) {
      if (request === createRequest.current) setCreateError(error instanceof Error ? error.message : String(error));
    } finally { if (request === createRequest.current) setCreating(false); }
  }
  const open: NewConversation = (computerId, folder, model, group) => {
    const computer = computerId ? host?.computers?.find(computer => computer.id === computerId)
      : current?.connected ? current : host?.computers?.find(computer => computer.connected);
    createRequest.current++; setCreateError(""); setCreating(false);
    setNewComputer(computer?.id);
    setNewModel(model ?? rememberedModel(computer?.id));
    setCwd(folder ?? (session && session.computer === computer?.id ? session.cwd : computer?.cwd ?? host?.cwd ?? ""));
    setName(""); setNewGroup(group ?? "");
    setShown(true);
  };
  function close() { createRequest.current++; setShown(false); setCreating(false); }
  // Ctrl+T starts a new conversation. Chrome passes it to pages in app windows (--app); in a tab it keeps it for itself.
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const pressed = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "t") { event.preventDefault(); latest.current(); }
    };
    window.addEventListener("keydown", pressed);
    return () => window.removeEventListener("keydown", pressed);
  }, []);
  const unavailable = !!host?.computers && !host.computers.some(computer => computer.id === newComputer && computer.connected);
  const dialog = shown && host && <Modal title={newGroup ? `New conversation in ${newGroup}` : "New conversation"} close={close}>
    <form onSubmit={event => void create(event)}>
      <label>Name
        <input aria-label="Name for new conversation" data-autofocus maxLength={300} placeholder="Optional: otherwise from the first message"
          disabled={creating} value={name} onChange={event => setName(event.target.value)} />
      </label>
      {host.computers && <label>Computer
        <select aria-label="Computer for new conversation" disabled={creating} value={newComputer ?? ""} onChange={event => {
          setNewComputer(event.target.value);
          setNewModel(rememberedModel(event.target.value));
          setCwd(host.computers!.find(computer => computer.id === event.target.value)?.cwd ?? "");
        }}>
          {!newComputer && <option value="">Choose a connected computer</option>}
          {host.computers.map(computer => <option key={computer.id} value={computer.id} disabled={!computer.connected}>
            {computer.name}{computer.connected ? "" : ` · ${connectionLabel(computer)}`}
          </option>)}
        </select>
      </label>}
      <FolderField key={newComputer ?? "local"} value={cwd} onChange={setCwd} computer={newComputer} disabled={creating || unavailable} />
      <NewConversationModel sessions={host.sessions} computer={newComputer} value={newModel} change={setNewModel} disabled={creating} />
      <p className="muted">
        Pi loads this project's instructions, tools, and settings. Your model choice is remembered for next time.
      </p>
      {createError && <p className="error-text" role="alert">{createError}</p>}
      <div className="dialog-actions">
        <button type="button" onClick={close}>Cancel</button>
        <button className="primary" disabled={!cwd || creating || unavailable}>{creating ? "Creating…" : "Create conversation"}</button>
      </div>
    </form>
  </Modal>;
  return { open, dialog };
}
