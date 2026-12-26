import type { HostState, SessionView } from "../shared/protocol.ts";
import { workspaceIdentity } from "../shared/account.ts";
import { apiMatches } from "../shared/release.ts";
import type { AccountDirectory, BrowserAccount } from "./account.ts";

/**
 * The list of conversations as this browser last had it, which the next visit shows while it connects. It holds what a
 * row says (name, folder, state), never what was said in a conversation: no messages, questions, previews or plans, and
 * of one without a name, not the opening message that stands in for it. Of a dashboard that failed, it leaves out the output.
 */
export interface SavedList { account: string; devices: AccountDirectory["devices"]; states: Record<string, HostState> }
const KEY = "pi-desk-list";

export function savedList(account: BrowserAccount): SavedList | undefined {
	try {
		const list = JSON.parse(localStorage.getItem(KEY) ?? "null") as SavedList | null;
		if (!list || list.account !== workspaceIdentity(account.config) || !Array.isArray(list.devices)) return;
		return { ...list, states: Object.fromEntries(Object.entries(list.states).filter(([, state]) => apiMatches(state.release?.api))) };
	} catch { return; }
}
export function saveList(account: BrowserAccount, devices: AccountDirectory["devices"], states: Record<string, HostState>): void {
	const list: SavedList = { account: workspaceIdentity(account.config), devices, states: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, {
		release: state.release, name: state.name, platform: state.platform, cwd: state.cwd, groups: state.groups,
		dashboards: state.dashboards?.map(({ error: _error, ...item }) => item), sessions: state.sessions.map(row) }])) };
	try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* Full, or refused: the next visit waits for the computers. */ }
}
export const forgetList = (): void => localStorage.removeItem(KEY);

const QUEUE = { count: 0, previews: [] };
function row(session: SessionView): SessionView {
	const { key, home, agentId, activation, createdBy, cwd, created, state, kept, moved, interrupted, unanswered, historyReady, wakes, watching, watchEvery, finished, seen,
		lastModel, workerRuntime, name, pinned, group, picture, written, snapshot, ui } = session;
	return { key, home, agentId, activation, createdBy, cwd, created, state, kept, moved, interrupted, unanswered, historyReady, wakes, watching, watchEvery, finished, seen,
		lastModel, workerRuntime, name, pinned, group, picture, written, partial: true,
		...(snapshot ? { snapshot: { id: snapshot.id, cwd: snapshot.cwd, name: snapshot.name, model: snapshot.model, thinking: snapshot.thinking, thinkingLevels: [],
			activity: snapshot.activity, tools: [], extensions: [], commands: [], models: [], queue: { steering: QUEUE, followUp: QUEUE } } } : {}),
		...(ui ? { ui: { generation: ui.generation, views: [], interactions: [], statuses: {}, notifications: [], editorText: "", editorId: "", title: "" } } : {}) };
}
