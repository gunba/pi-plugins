import type { HostEvent, HostState } from "../shared/protocol.ts";
import type { ApiResponse } from "../shared/relay-protocol.ts";
import { deviceKey, identifier, workspaceIdentity } from "../shared/account.ts";
import type { BrowserAccount, AccountDirectory } from "./account.ts";
import { RemoteClient, RemoteError } from "./remote.ts";
import { sessionKey, type WorkspaceEvent, type WorkspaceState } from "./workspace.ts";
import { surfaces } from "./surfaces.tsx";
import { forgetList, savedList, saveList, type SavedList } from "./saved-list.ts";
import { BlobPool, decodeBase64, type BlobLease } from "./blob-pool.ts";
import { API_HEADER, API_VERSION, RELEASE, apiMatches, upgradeMessage } from "../shared/release.ts";

export class ApiError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; }
}
interface ComputerConnection { device: AccountDirectory["devices"][number]; checked: number; client: RemoteClient; state?: HostState; epoch: number; unlisten: () => void }
const remotes = new Map<string, ComputerConnection>();
let mode: "local" | "account" | undefined;
let account: BrowserAccount | undefined;
let directoryError: string | undefined;
let generation = 0, directoryTimer: ReturnType<typeof setInterval> | undefined;
let syncing: Promise<void> | undefined, unwatchAccount: (() => void) | undefined;
const consumers = new Set<(event: WorkspaceEvent, accepted?: () => void) => void>();
const upgrades = new Set<(message: string) => void>();
let upgrade: string | undefined;
function incompatible(message: string): ApiError {
	upgrade = message;
	for (const handler of upgrades) handler(message);
	return new ApiError(426, message);
}
export function onUpgrade(handler: (message: string) => void): () => void {
	upgrades.add(handler); if (upgrade) handler(upgrade);
	return () => { upgrades.delete(handler); };
}
function workspace(): WorkspaceState {
	return {
		release: RELEASE, name: "Workspace", cwd: "", directoryError, sessions: [...remotes.entries()].flatMap(([id, remote]) =>
			(remote.state?.sessions ?? []).map(session => ({ ...session, computer: id, key: sessionKey(id, session.key) }))),
		computers: [...remotes.entries()].map(([id, remote]) => ({
			id, name: remote.device.name, cwd: remote.state?.cwd ?? "", connected: remote.client.connected, connection: remote.client.state, loaded: !!remote.state,
			latency: remote.client.latency, direct: remote.client.direct,
			platform: remote.state?.platform, epoch: remote.epoch, error: remote.client.error, relay: remote.state?.relay,
			release: remote.state?.release, operator: remote.state?.operator, groups: remote.state?.groups, dashboards: remote.state?.dashboards, updates: remote.state?.updates, storageError: remote.state?.storageError, parties: remote.state?.parties, dictation: remote.state?.dictation, cacheCompaction: remote.state?.cacheCompaction, settingsSync: remote.state?.settingsSync, teleport: remote.state?.teleport, watches: remote.state?.watches, refusedSignIns: remote.state?.refusedSignIns, githubProxy: remote.state?.githubProxy, remoteDesktop: remote.state?.remoteDesktop, diagnostics: remote.client.diagnostics,
			presence: { online: remote.device.online, seen: remote.device.seen, checked: remote.checked },
		})).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
	};
}
function emit(event: WorkspaceEvent, accepted?: () => void): void {
	if (!consumers.size) { accepted?.(); return; }
	for (const consume of consumers) consume(event, accepted);
}
function emitWorkspace(): void { emit({ type: "state", state: workspace() }); }
function reconcile(devices: AccountDirectory["devices"], saved?: SavedList): void {
	const checked = Date.now();
	for (const [id, remote] of remotes) {
		const value = devices.find(item => item.id === id);
		if (!value || value.thumbprint !== remote.device.thumbprint) {
			remote.unlisten(); remote.client.close(); remotes.delete(id);
		} else { remote.device = value; remote.checked = checked; }
	}
	for (const computer of devices) {
		const id = computer.id;
		if (remotes.has(id)) continue;
		const state = saved?.states[id], client = new RemoteClient(account!, { id, thumbprint: computer.thumbprint }, !!state);
		client.show(viewedOn(id));
		const remote: ComputerConnection = { device: computer, checked, client, state, epoch: 0, unlisten: () => {} };
		remotes.set(id, remote);
		remote.unlisten = client.subscribe((event, sequence) => {
			const epoch = remote.epoch;
			const accepted = () => { if (remote.epoch === epoch) client.acknowledge(sequence); };
			if (event.type === "state") {
				remote.state = event.state;
				emit({ type: "state", state: workspace() }, accepted);
			} else if (event.type === "session") {
				if (remote.state) remote.state = { ...remote.state, sessions: [
					...remote.state.sessions.filter(item => item.key !== event.session.key), event.session,
				] };
				emit({ type: "session", session: { ...event.session, key: sessionKey(id, event.session.key), computer: id } }, accepted);
			} else emit({ ...event, key: sessionKey(id, event.key) }, accepted);
		}, () => {
			// A new connection missed events while it was down, so views reload; the client tells only real ones.
			remote.epoch = client.established; reported.delete(id);
			emitWorkspace();
		});
	}
	emitWorkspace();
}
/** The conversations last on screen, most recent first; switching among these needs nothing from their computers. */
let viewed: string[] = [];
const viewedOn = (computer: string) => viewed.filter(key => key.startsWith(`${computer}:`)).map(key => key.slice(computer.length + 1));
/** Has a conversation's computer send it whole, as it is on screen; the others arrive as rows of the list. */
export function showConversation(key: string): void {
	if (!key || viewed[0] === key) return;
	viewed = [key, ...viewed.filter(item => item !== key)].slice(0, 6);
	for (const [id, remote] of remotes) remote.client.show(viewedOn(id));
}
export async function refreshDirectory(force = false): Promise<void> {
	if (!account) return;
	if (syncing) { if (!force) return syncing; await syncing.catch(() => {}); }
	if (!account) return;
	const current = account, epoch = generation;
	const job = (async () => {
		const result = await current.directory();
		if (current !== account || epoch !== generation) return;
		if (result.account !== workspaceIdentity(current.config) || !Array.isArray(result.devices) || result.devices.length > 1000) {
			throw new Error("Invalid account directory.");
		}
		const devices = await Promise.all(result.devices.filter(device => device.kind === "host" && device.revoked === undefined).map(async device => {
			identifier(device.id);
			if (typeof device.name !== "string" || device.name.length > 100 || typeof device.online !== "boolean"
				|| !Number.isFinite(device.seen) || Math.abs(device.seen) > 8.64e15 || (await deviceKey(device.key)).thumbprint !== device.thumbprint) {
				throw new Error("Invalid computer identity.");
			}
			return device;
		}));
		if (current !== account || epoch !== generation) return;
		directoryError = undefined; reconcile(devices);
	})().catch(error => {
		if (current === account && epoch === generation) { directoryError = "Account directory unavailable. Retrying."; emitWorkspace(); }
		throw error;
	}).finally(() => { if (syncing === job) syncing = undefined; });
	syncing = job; return job;
}
/** Saves the list as the page leaves the screen, when it may be about to close. */
const keepList = (event: Event) => {
	if (!account?.signedIn() || event.type !== "pagehide" && !document.hidden) return;
	saveList(account, [...remotes.values()].map(remote => remote.device), Object.fromEntries([...remotes].flatMap(([id, remote]) => remote.state ? [[id, remote.state]] : [])));
};
const syncDirectory = () => { if (mode === "account" && !document.hidden) void refreshDirectory().catch(() => {}); };
export async function renameComputer(id: string, name: string): Promise<void> {
	if (!account || !remotes.has(id)) throw new Error("Unknown computer.");
	await account.request(`/devices/${identifier(id)}/rename`, { name: name.trim() }); await refreshDirectory(true);
}
export async function removeComputer(id: string): Promise<void> {
	if (!account || !remotes.has(id)) throw new Error("Unknown computer.");
	await account.request(`/devices/${identifier(id)}/revoke`, {});
	const remote = remotes.get(id);
	remote?.unlisten(); remote?.client.close(); remotes.delete(id); emitWorkspace();
	await refreshDirectory(true);
}
export async function initialize(identity?: BrowserAccount): Promise<void> {
	dispose();
	const epoch = generation;
	account = identity; mode = identity ? "account" : "local";
	await surfaces.prepare();
	if (epoch !== generation) return;
	if (mode === "account") {
		if (/^#(?:remote|pair)=/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
		unwatchAccount = account!.watch(() => { if (!account?.signedIn()) { forgetList(); dispose(); } });
		// Known from the last visit: its list shows, and its computers connect, while the account service answers.
		const saved = savedList(account!);
		if (saved) reconcile(saved.devices, saved);
		const directory = refreshDirectory();
		if (saved) void directory.catch(() => {}); else await directory;
		if (epoch !== generation) return;
		directoryTimer = setInterval(syncDirectory, 20_000);
		addEventListener("online", syncDirectory); document.addEventListener("visibilitychange", syncDirectory);
		addEventListener("pagehide", keepList); document.addEventListener("visibilitychange", keepList);
	} else {
		const token = new URLSearchParams(location.hash.slice(1)).get("pair");
		if (token) {
			history.replaceState(null, "", location.pathname + location.search);
			await api("/pair", { token, label: navigator.platform || "Browser" });
		}
		await api("/state");
	}
}
export function dispose(): void {
	generation++; clearInterval(directoryTimer); unwatchAccount?.(); unwatchAccount = undefined;
	removeEventListener("online", syncDirectory); document.removeEventListener("visibilitychange", syncDirectory);
	removeEventListener("pagehide", keepList); document.removeEventListener("visibilitychange", keepList);
	for (const remote of remotes.values()) { remote.unlisten(); remote.client.close(); }
	remotes.clear(); viewed = []; syncing = undefined; directoryError = undefined; upgrade = undefined; account = undefined; mode = undefined;
}
function convert(error: unknown): Error {
	return error instanceof RemoteError ? new ApiError(error.status, error.message) : error instanceof Error ? error : new Error(String(error));
}
/**
 * The computer this window runs on. Undefined in a window a computer serves itself, which shows only that computer's
 * conversations; in the account app, the computer it reaches over the loopback port, or null when it reaches none.
 */
export function computerHere(): { id: string; name: string } | null | undefined {
	if (mode !== "account") return undefined;
	for (const [id, remote] of remotes) if (remote.client.direct) return { id, name: remote.device.name };
	return null;
}
/** Where a dashboard of another computer is framed: the relay's site, apart from Desk's own (host dashboard-frame.ts). None without an account. */
export const dashboardSite = (): string | undefined => account?.config.relayOrigin;
export function fileComputerName(session: string): string | undefined {
	const computer = /^([a-f0-9-]{36}):/.exec(session)?.[1];
	return computer ? remotes.get(computer)?.device.name : undefined;
}
function route(path: string, computer?: string): { remote: ComputerConnection; path: string; computer: string } {
	const match = /^\/sessions\/([a-f0-9-]{36}):([a-f0-9-]{36})(\/.*)?$/.exec(path);
	if (match) { computer = match[1]; path = `/sessions/${match[2]}${match[3] ?? ""}`; }
	if (!computer) throw new ApiError(400, "Choose a computer.");
	const remote = remotes.get(computer);
	if (!remote) throw new ApiError(403, "This computer is not in your account workspace.");
	return { remote, path, computer };
}
function body<T>(result: ApiResponse): T {
	if (result.status >= 400) throw new ApiError(result.status, (result.body as { error?: string }).error ?? "Request failed.");
	return result.body as T;
}
/** The last use each computer was told of (presence.ts); cleared when its connection is new, as the host may have restarted. */
const reported = new Map<string, number>();
/** Tells every connected computer when this window was last used, once per change. */
export function reportUse(window: string, used: number, device: string): void {
	const send = (id: string, request: () => Promise<unknown>) => {
		if (reported.get(id) === used) return;
		reported.set(id, used);
		// A computer on an older Desk does not know the route; it is told again once its connection is new.
		void request().catch(() => {});
	};
	const body = () => ({ window, ago: Date.now() - used, device });
	if (mode === "local") send("local", () => api("/presence", body()));
	else for (const [id, remote] of remotes) if (remote.client.connected) send(id, () => remote.client.request({ path: "/api/presence", method: "POST", body: body() }));
}
/** Tells every connected computer about an error that stopped this window; computers on older releases ignore it. */
export function reportCrash(report: Record<string, string | undefined>): void {
	if (mode === "local") void api("/client-error", report).catch(() => {});
	else for (const remote of remotes.values()) if (remote.client.connected) void remote.client.request({ path: "/api/client-error", method: "POST", body: report }).catch(() => {});
}
export async function api<T>(path: string, data?: unknown, computer?: string): Promise<T> {
	try {
		if (!mode) throw new ApiError(401, "Workspace access is not active.");
		if (mode === "account") {
			if (path === "/state" && data === undefined) return workspace() as T;
			const target = route(path, computer);
			const result = body<Record<string, unknown>>(await target.remote.client.request({
				path: `/api${target.path}`, method: data === undefined ? "GET" : "POST",
				...(data === undefined ? {} : { body: data as Record<string, unknown> }),
			}));
			if ((path === "/sessions" || path === "/resume") && typeof result.key === "string") {
				return { ...result, key: sessionKey(target.computer, result.key) } as T;
			}
			return result as T;
		}
		const response = await fetch(`/api${path}`, data === undefined ? { cache: "no-store", headers: { [API_HEADER]: String(API_VERSION) } } : {
			method: "POST", headers: { "Content-Type": "application/json", [API_HEADER]: String(API_VERSION) }, body: JSON.stringify(data),
		});
		const value = await response.json();
		if (response.status === 426) throw incompatible(value.error ?? "Update Pi Desk and reload the app.");
		if (!response.ok) throw new ApiError(response.status, value.error ?? "Request failed.");
		if (path === "/state" && !apiMatches(value.release?.api)) throw incompatible(upgradeMessage("This computer", value.release?.api));
		return value as T;
	} catch (error) { throw convert(error); }
}
async function assetBlob(session: string, asset: string, origin: string): Promise<Blob> {
	const path = `/sessions/${session}/assets/${asset}?${origin}`;
	if (mode === "local") {
		const response = await fetch(`/api${path}`, { cache: "no-store", headers: { [API_HEADER]: String(API_VERSION) } });
		if (response.status === 426) throw incompatible((await response.json()).error ?? "Update Pi Desk and reload the app.");
		if (!response.ok) throw new Error((await response.json()).error ?? "Asset unavailable.");
		return response.blob();
	}
	const target = route(path);
	const result = await target.remote.client.request({ path: `/api${target.path}`, method: "GET" });
	if (!result.asset) throw new Error((result.body as { error?: string }).error ?? "Asset unavailable.");
	return new Blob([decodeBase64(result.asset.base64)], { type: result.asset.mimeType });
}
const assetBlobs = new BlobPool();
export function acquireAsset(session: string, asset: string, origin: string): BlobLease {
	return assetBlobs.acquire(`${session}/${asset}?${origin}`, () => assetBlob(session, asset, origin));
}
/** Banner pictures kept by this browser, named by version, so each is fetched once per device (public/sw.js keeps them). */
const PICTURE_CACHE = "pi-desk-pictures";
async function pictureBlob(session: string, version: string): Promise<Blob> {
	// Cache Storage exists only on secure origins, and can be refused; without it the picture is fetched each time.
	const cache = typeof caches === "undefined" ? undefined : await caches.open(PICTURE_CACHE).catch(() => undefined);
	const name = `/pictures/${version}`;
	const cached = await cache?.match(name).catch(() => undefined);
	if (cached) return cached.blob();
	const path = `/sessions/${session}/picture`;
	let blob: Blob;
	if (mode === "local") {
		const response = await fetch(`/api${path}`, { cache: "no-store", headers: { [API_HEADER]: String(API_VERSION) } });
		if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? "Picture unavailable.");
		blob = await response.blob();
	} else {
		const target = route(path);
		const result = await target.remote.client.request({ path: `/api${target.path}`, method: "GET" });
		if (!result.asset) throw new Error((result.body as { error?: string }).error ?? "Picture unavailable.");
		blob = new Blob([decodeBase64(result.asset.base64)], { type: result.asset.mimeType });
	}
	if (cache) void (async () => {
		await cache.put(name, new Response(blob, { headers: { "Content-Type": blob.type } }));
		// The oldest go first once there are more than a few computers' worth.
		const kept = await cache.keys();
		for (const old of kept.slice(0, Math.max(0, kept.length - 200))) await cache.delete(old);
	})().catch(() => {});
	return blob;
}
// Banners stay loaded for a while after their rows go, as when a folded section is opened again; each is about 70 KB.
const pictureBlobs = new BlobPool(4, 64);
/** A conversation's banner picture (SessionView.picture); the URL lasts until every lease on it is released. */
export function acquirePicture(session: string, version: string): BlobLease {
	return pictureBlobs.acquire(`${session}/${version}`, () => pictureBlob(session, version));
}
export interface RemoteDesktopContext {
	targetName: string;
	targetHost?: { id: string; thumbprint: string };
	account?: BrowserAccount;
	localBridge?: { computerId?: string; wsBase: string };
}
export function getRemoteDesktopContext(computerId: string): RemoteDesktopContext | undefined {
	if (mode === "local") {
		return { targetName: "This computer", localBridge: { wsBase: location.origin.replace(/^http/, "ws") } };
	}
	const target = remotes.get(computerId);
	if (!target) return undefined;
	let localBridge: { computerId?: string; wsBase: string } | undefined;
	for (const [id, remote] of remotes) {
		const port = remote.client.localPort;
		if (port) { localBridge = { computerId: id, wsBase: `ws://127.0.0.1:${port}` }; break; }
	}
	return {
		targetName: target.device.name,
		targetHost: { id: target.device.id, thumbprint: target.device.thumbprint },
		account,
		localBridge,
	};
}
export async function waitForRemoteDesktopReady(computerId: string, timeoutMs = 4_000): Promise<RemoteDesktopContext | undefined> {
	if (mode === "local") return getRemoteDesktopContext(computerId);
	const start = performance.now();
	while (performance.now() - start < timeoutMs) {
		const target = remotes.get(computerId);
		const hasDirectHint = [...remotes.values()].some(r => r.client.hasDirectHint);
		const hasDirectReady = [...remotes.values()].some(r => !!r.client.localPort);
		if (target?.client.connected && (hasDirectReady || !hasDirectHint || performance.now() - start >= 2_500)) {
			return getRemoteDesktopContext(computerId);
		}
		await new Promise(resolve => setTimeout(resolve, 50));
	}
	return getRemoteDesktopContext(computerId);
}
/** A banner picture already loaded, and when it loaded (performance.now()). */
export function loadedPicture(session: string, version: string): { url: string; at: number } | undefined {
	return pictureBlobs.peek(`${session}/${version}`);
}
export function subscribe(events: (batch: WorkspaceEvent[]) => void, connection: (connected: boolean) => void): () => void {
	if (!mode) { connection(false); return () => {}; }
	let frame: number | undefined, source: EventSource | undefined;
	let pending: WorkspaceEvent[] = [], weights: number[] = [], acknowledgements: (() => void)[] = [], size = 0;
	const flush = () => {
		if (frame === undefined) return;
		const batch = pending, delivered = acknowledgements; clear();
		events(batch); for (const acknowledge of delivered) acknowledge();
	};
	const clear = () => { if (frame) cancelAnimationFrame(frame); frame = undefined; pending = []; weights = []; acknowledgements = []; size = 0; };
	const receive = (event: WorkspaceEvent, accepted?: () => void) => {
		const bytes = JSON.stringify(event).length * 2;
		if (event.type === "state" && pending.at(-1)?.type === "state") { size -= weights.pop()!; pending.pop(); }
		// Each computer sends at most 128 events or 8 MB before this browser acknowledges them (host EventWindow), so
		// that much from every computer at once is no sign of trouble.
		const computers = mode === "account" ? Math.max(1, remotes.size) : 1;
		if (pending.length >= 128 * computers || pending.length > 0 && size + bytes > 8 * 1024 * 1024 * computers) {
			clear();
			if (mode === "account") { for (const remote of remotes.values()) remote.client.reconnect("Display update buffer filled; refreshing the connection"); }
			else { source?.close(); source = undefined; openLocal(); }
			return;
		}
		pending.push(event); weights.push(bytes); size += bytes;
		if (accepted) acknowledgements.push(accepted);
		// The next frame shows all that has arrived by then; a hidden page draws none.
		if (frame !== undefined) return;
		if (document.hidden) { frame = 0; queueMicrotask(flush); } else frame = requestAnimationFrame(flush);
	};
	const relayReceive = (event: WorkspaceEvent, accepted?: () => void) => {
		receive(event, accepted);
		if (event.type === "state") connection(event.state.computers?.some(computer => computer.connected) ?? false);
	};
	const openLocal = () => {
		if (document.hidden || source || upgrade) return;
		source = new EventSource(`/api/events?api=${API_VERSION}`);
		source.onmessage = message => {
			const event = JSON.parse(message.data) as HostEvent;
			if (event.type === "state" && !apiMatches(event.state.release?.api)) {
				incompatible(upgradeMessage("This computer", event.state.release?.api));
				source?.close(); source = undefined; connection(false); return;
			}
			receive(event);
		};
		source.onopen = () => { reported.delete("local"); connection(true); };
		source.onerror = () => connection(false);
	};
	// Account connections pause themselves (RemoteClient). The local event stream likewise stays open while the app is
	// briefly hidden, so switching windows or tabs does not reconnect.
	let pause: ReturnType<typeof setTimeout> | undefined;
	const visibility = () => {
		if (document.hidden) flush();
		if (mode !== "local") return;
		clearTimeout(pause);
		if (!document.hidden) openLocal();
		else pause = setTimeout(() => { if (document.hidden) hide(); }, 4 * 60_000);
	};
	const hide = () => { clear(); source?.close(); source = undefined; connection(false); };
	if (mode === "account") { consumers.add(relayReceive); relayReceive({ type: "state", state: workspace() }); }
	else openLocal();
	document.addEventListener("visibilitychange", visibility);
	addEventListener("pagehide", hide); addEventListener("pageshow", visibility);
	return () => {
		consumers.delete(relayReceive); source?.close(); clear(); clearTimeout(pause);
		document.removeEventListener("visibilitychange", visibility);
		removeEventListener("pagehide", hide); removeEventListener("pageshow", visibility);
	};
}
