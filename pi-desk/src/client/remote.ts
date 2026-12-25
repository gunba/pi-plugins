import { SecureChannel, validId, MAX_WIRE } from "../shared/secure-channel.ts";
import { ClientHandshake, ChannelVersionError, type ChannelIdentity } from "../shared/account-channel.ts";
import type { AccountConfiguration, MembershipLease, MembershipPeer } from "../shared/account.ts";
import { accountNow } from "../shared/account-clock.ts";
import { CredentialVerifier, type DeviceCredential } from "../shared/device-credential.ts";
import { membershipDeadline, MembershipDenied } from "../shared/membership.ts";
import { socketUrl, type ApiRequest, type ApiResponse, type RemotePayload, type SessionPatchEvent, type StatePatchEvent } from "../shared/relay-protocol.ts";
import type { HostEvent, HostState, SessionView } from "../shared/protocol.ts";
import { applySessionChanges, applyStateChanges } from "../shared/session-patch.ts";
import { API_VERSION, apiMatches, upgradeMessage } from "../shared/release.ts";
import { interruptionReason, type ConnectionInterruption, type ConnectionState } from "./connection-state.ts";

export interface RemoteAccount extends ChannelIdentity {
	config: AccountConfiguration;
	verifier(): CredentialVerifier;
	lease(peers: MembershipPeer[]): Promise<MembershipLease>;
}
export class RemoteError extends Error {
	status: number;
	constructor(status: number, message: string) { super(message); this.status = status; }
}
interface Pending { request: ApiRequest; resolve: (value: ApiResponse) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

/** Whether this browser may be on a computer of this platform, so worth trying its host's loopback port. */
function samePlatform(platform: unknown): boolean {
	const agent = typeof navigator.userAgent === "string" ? navigator.userAgent : "";
	if (/Android|iPhone|iPad|iPod|Mobile|CrOS/.test(agent)) return false;
	return platform === "linux" ? /Linux|X11/.test(agent) : platform === "win32" ? /Windows/.test(agent) : platform === "darwin" && /Macintosh/.test(agent);
}
/**
 * A hidden app keeps its connection this long, so switching windows or tabs does not reconnect. Chrome slows a hidden
 * tab's timers to once a minute after five minutes, too slow to renew the one-minute membership lease.
 */
const PAUSE_AFTER_MS = 4 * 60_000;
/** Returning after a pause, the app shows its previous state this long while it reconnects, then the real state. */
const QUIET_MS = 5_000;
/** A request waits as long as the computer keeps sending; it is abandoned after this long with nothing arriving. */
const REQUEST_QUIET_MS = 60_000;
/**
 * After an open connection drops, the app stays usable this long while it reconnects: requests made meanwhile wait and
 * go once it is back, rather than failing, as a busy computer can miss the relay's keep-alive for a while.
 */
const HOLD_MS = 2 * 60_000;

export class RemoteClient {
	private account: RemoteAccount;
	private host: MembershipPeer;
	private verifier: CredentialVerifier;
	private peer?: DeviceCredential;
	private own?: DeviceCredential;
	private leaseUntil = 0;
	private sentCredential?: string;
	private socket?: WebSocket;
	private channel?: SecureChannel;
	private pending = new Map<string, Pending>();
	/** Requests beyond the 32 in flight, waiting in order; each goes when an earlier one finishes. */
	private queued: (() => void)[] = [];
	private handlers = new Set<(event: HostEvent, sequence: number) => void>();
	private connections = new Set<(online: boolean) => void>();
	private timer?: ReturnType<typeof setTimeout>;
	private deadline?: ReturnType<typeof setTimeout>;
	private refresh?: ReturnType<typeof setInterval>;
	private expiry?: ReturnType<typeof setInterval>;
	private closed = false;
	private starting = false;
	private generation = 0;
	private failure?: RemoteError;
	private lastError?: string;
	private online = false;
	private phase: ConnectionState = "connecting";
	private attempts = 0;
	private interruptionCount = 0;
	private lastInterruption?: ConnectionInterruption;
	private backoff = 1000;
	/** Each conversation as last received, which its changes apply to. */
	private sessions = new Map<string, SessionView>();
	private lastState?: HostState;
	/** When anything last arrived from the computer. */
	private heard = 0;
	private received = 0;
	private acknowledged = 0;
	private ackScheduled = false;
	private renewing = false;
	/**
	 * A browser on the host's own computer connects to its loopback port instead of through the relay: no round trip
	 * to the relay, and no relay traffic. The host offers the port over the relay; a failed attempt falls back to it.
	 */
	private preferDirect = true;
	private via: "direct" | "relay" = "relay";
	private reached = false;
	/** Round-trip time over this connection, measured with pings every 10 seconds while visible. */
	private pingable = false;
	private pingTimer?: ReturnType<typeof setInterval>;
	private pingSent?: { id: number; at: number };
	private pingId = 0;
	private rtt?: number;
	/** Paused while it looked connected: on return it keeps looking connected until {@link quietUntil}. */
	private resumable = false;
	private quietUntil = 0;
	private quietTimer?: ReturnType<typeof setTimeout>;
	private pauseTimer?: ReturnType<typeof setTimeout>;
	/** An open connection dropped: until then requests wait for it to come back (HOLD_MS). */
	private holdUntil = 0;
	private holdTimer?: ReturnType<typeof setTimeout>;
	/** Connections made; a new one means events were missed, so the app reloads what it shows. */
	established = 0;
	private shown?: string;
	/** The conversations on screen, which the host sends whole, and whether it takes changes to them. */
	private viewing: string[] = [];
	private takesShow = false;
	/** What this connection's greeting said was on screen. */
	private greeted: string[] = [];
	private waiters = new Set<() => void>();
	private onlineListener = () => { clearTimeout(this.timer); this.resume(); };
	private visibilityListener = () => {
		clearTimeout(this.pauseTimer);
		if (!document.hidden) { this.resume(); return; }
		this.pauseTimer = setTimeout(() => { if (document.hidden) this.pause("App paused; delivery of pending commands is uncertain."); }, PAUSE_AFTER_MS);
	};
	private pageHideListener = () => this.pause("App closed; delivery of pending commands is uncertain.");
	private offlineListener = () => {
		this.interrupted("This device lost its network connection");
		this.disconnect("This device is offline; delivery of pending commands is uncertain.", "network-offline");
	};

	/** known: its conversations are on screen from the last visit, so it shows as connected while it first connects. */
	constructor(account: RemoteAccount, host: MembershipPeer, known = false) {
		this.account = account; this.host = host; this.verifier = account.verifier();
		this.preferDirect = !this.directFailed();
		if (known) { this.resumable = true; this.expect(); }
		addEventListener("online", this.onlineListener);
		addEventListener("offline", this.offlineListener);
		document.addEventListener("visibilitychange", this.visibilityListener);
		addEventListener("pagehide", this.pageHideListener);
		addEventListener("pageshow", this.onlineListener);
		void this.connect();
	}
	get connected(): boolean { return this.online && this.valid() || this.looksConnected() || this.holding(); }
	/** Milliseconds for a message to reach the host and come back; undefined until measured or while disconnected. */
	get latency(): number | undefined { return this.online && this.valid() ? this.rtt : undefined; }
	/** Whether this browser reaches the host on its own computer rather than through the relay. */
	get direct(): boolean { return this.online && this.via === "direct"; }
	/** Loopback HTTP/WS port of this host when connected directly on the same computer. */
	get localPort(): number | undefined { return this.direct ? this.directPort() : undefined; }
	/** Whether this browser remembers a loopback port for this host from a prior connection. */
	get hasDirectHint(): boolean { return this.directPort() !== undefined; }
	private ping(): void {
		if (!this.pingable || !this.online || !this.valid() || document.hidden || !this.channel) return;
		if (this.pingSent && performance.now() - this.pingSent.at < 30_000) return;
		const id = ++this.pingId, socket = this.socket;
		this.pingSent = { id, at: performance.now() };
		void this.channel.send({ type: "ping", id }).catch(() => socket?.close());
	}
	get state(): ConnectionState {
		if (this.failure) return this.failure.status === 426 ? "upgrade" : "denied";
		if (this.looksConnected()) return "connected";
		return this.phase === "connected" && !this.valid() ? "reconnecting" : this.phase;
	}
	/** Paused, or briefly reconnecting after a pause, from a connection: shown as it was. */
	private looksConnected(): boolean {
		return this.resumable && !this.failure && !this.closed
			&& (this.phase === "paused" || (this.phase === "connecting" || this.phase === "reconnecting") && performance.now() < this.quietUntil);
	}
	/** Reconnecting after an open connection dropped a moment ago: requests wait for it, though the state says so. */
	private holding(): boolean {
		return !this.online && !this.failure && !this.closed && this.phase !== "paused" && performance.now() < this.holdUntil;
	}
	/** Starts holding as an open connection drops; one already holding keeps its deadline. */
	private hold(): void {
		if (!this.online || this.failure || this.closed) return;
		this.holdUntil = performance.now() + HOLD_MS;
		clearTimeout(this.holdTimer); this.holdTimer = setTimeout(() => this.notify(), HOLD_MS + 50);
	}
	private pause(message: string): void {
		this.resumable = this.online || this.looksConnected() || this.holding();
		this.disconnect(message, "paused");
	}
	private resume(): void {
		if (this.resumable && !this.online) this.expect();
		void this.connect();
	}
	/** Shows it as connected for a moment while it connects. */
	private expect(): void {
		this.quietUntil = performance.now() + QUIET_MS;
		clearTimeout(this.quietTimer); this.quietTimer = setTimeout(() => this.notify(), QUIET_MS + 50);
	}
	get error(): string | undefined {
		if (this.failure) return this.failure.message;
		if (this.looksConnected()) return undefined;
		if (this.phase === "paused") return "This app is paused. Pausing the browser does not stop Pi sessions.";
		if (this.phase === "network-offline") return "This device has no network connection.";
		return this.lastError;
	}
	get diagnostics() { return { interruptions: this.interruptionCount, last: this.lastInterruption }; }
	private setPhase(value: ConnectionState): void {
		this.phase = value; this.online = value === "connected";
		if (this.online) { this.lastError = undefined; this.established++; this.quietUntil = 0; this.resumable = false; this.holdUntil = 0; clearTimeout(this.holdTimer); }
		else { clearInterval(this.pingTimer); this.pingTimer = undefined; this.pingSent = undefined; this.rtt = undefined; this.pingable = false; }
		this.notify();
	}
	/** Tell subscribers when what they show changes, or a new connection means they should reload. */
	private notify(): void {
		for (const waiter of [...this.waiters]) waiter();
		const shown = `${this.state}|${this.connected}|${this.established}|${this.latency}`;
		if (shown === this.shown) return;
		this.shown = shown;
		for (const handler of this.connections) handler(this.connected);
	}
	private interrupted(reason: string, code?: number): void {
		if (!this.online) return;
		this.interruptionCount++;
		this.lastInterruption = { at: Date.now(), reason, ...(code === undefined ? {} : { code }) };
	}
	private valid(socket = this.socket): boolean {
		return !this.closed && this.socket === socket && socket?.readyState === WebSocket.OPEN
			&& !!this.peer && !!this.own && this.peer.expires > accountNow() / 1000 && this.own.expires > accountNow() / 1000
			&& this.leaseUntil > performance.now();
	}
	private retry(): void {
		if (this.closed || this.failure || document.hidden || navigator.onLine === false) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => { void this.connect(); }, this.backoff + Math.random() * 500);
		this.backoff = Math.min(30_000, this.backoff * 2);
	}
	private async connect(): Promise<void> {
		if (this.closed || this.failure || this.starting) return;
		if (document.hidden) { this.setPhase("paused"); return; }
		if (navigator.onLine === false) { this.setPhase("network-offline"); return; }
		if (this.socket && this.socket.readyState !== WebSocket.CLOSED) return;
		const generation = ++this.generation;
		this.starting = true;
		this.setPhase(this.attempts++ ? "reconnecting" : "connecting");
		let handshake: ClientHandshake | undefined;
		// The socket opens while the account service answers: neither needs the other until the offer is sent.
		const direct = this.preferDirect ? this.directPort() : undefined, socket = this.dial(direct);
		try {
			const started = performance.now();
			const [lease] = await Promise.all([this.account.lease([this.host]),
				ClientHandshake.create(this.host.id, this.account, this.verifier).then(value => { handshake = value; })]);
			const until = membershipDeadline(lease, started, this.host.id);
			if (this.closed || generation !== this.generation || document.hidden) { handshake!.close(); socket.close(); return; }
			if (until <= performance.now()) throw new Error("Account authorization expired.");
			this.leaseUntil = until;
			// The socket may have closed meanwhile, and open then connects again, which it couldn't while this was starting.
			this.starting = false;
			this.open(handshake!, socket, direct);
		} catch (error) {
			handshake?.close(); socket.close();
			if (this.closed || generation !== this.generation) return;
			if (error instanceof MembershipDenied) this.deny(403, "This computer is no longer in your account workspace.");
			else {
				this.lastError = "Account authorization is unavailable. Reconnecting.";
				this.setPhase("reconnecting"); this.retry();
			}
		} finally { if (generation === this.generation) this.starting = false; }
	}
	private directKey(): string { return `pi-desk-direct:${this.host.id}`; }
	private directPort(): number | undefined {
		try {
			const port = Number(localStorage.getItem(this.directKey()));
			return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
		} catch { return undefined; }
	}
	/** Whether the loopback port last failed to answer for this host, kept between visits: it is then most likely on another computer. */
	private directFailed(): boolean { try { return localStorage.getItem(`${this.directKey()}:failed`) !== null; } catch { return false; } }
	private noteDirect(answered: boolean): void {
		try { if (answered) localStorage.removeItem(`${this.directKey()}:failed`); else localStorage.setItem(`${this.directKey()}:failed`, "1"); } catch { /* It is tried again next time. */ }
	}
	/** Moves the connection to the host's loopback port if it answers there; until then the relay carries on. */
	private probe(port: number, relay: WebSocket): void {
		const socket = this.dial(port);
		socket.onopen = () => {
			socket.close(); this.noteDirect(true);
			if (this.socket === relay && this.online) { this.preferDirect = true; this.reconnect(); }
		};
		socket.onerror = () => this.noteDirect(false);
	}
	private dial(direct?: number): WebSocket {
		return new WebSocket(direct ? `ws://127.0.0.1:${direct}/direct?host=${encodeURIComponent(this.host.id)}`
			: socketUrl(this.account.config.relayOrigin, "/connect", this.host.id));
	}
	private open(handshake: ClientHandshake, socket: WebSocket, direct?: number): void {
		this.channel?.close(); this.channel = undefined; this.peer = undefined; this.own = undefined;
		this.received = 0; this.acknowledged = 0; this.renewing = false;
		this.via = direct ? "direct" : "relay"; this.reached = false;
		this.socket = socket;
		let processing = Promise.resolve(), handshakes = 0, maintaining = false;
		this.greeted = [];
		const maintain = () => {
			if (maintaining || !this.valid(socket) || !this.online) return;
			maintaining = true;
			void this.maintain(socket).catch(error => {
				if (this.socket !== socket || this.closed) return;
				if (error instanceof MembershipDenied) this.deny(403, "This computer was removed from your workspace.");
				// Transient account outages never extend the current authorization deadline.
			}).finally(() => { maintaining = false; });
		};
		this.deadline = setTimeout(() => socket.close(4004, "Handshake timed out"), 30_000);
		const opened = () => {
			if (this.socket !== socket || this.closed || this.leaseUntil <= performance.now()) { socket.close(); return; }
			socket.send(JSON.stringify(handshake.offer));
		};
		socket.onmessage = event => {
			if (this.socket !== socket || this.closed) return;
			this.heard = performance.now();
			if (typeof event.data !== "string" || event.data.length > MAX_WIRE) { socket.close(4002); return; }
			if (this.channel) { this.channel.receive(event.data); return; }
			if (++handshakes > 4) { socket.close(4002); return; }
			processing = processing.then(async () => {
				if (this.socket !== socket || this.closed) return;
				if (this.channel) { this.channel.receive(event.data); return; }
				const message = JSON.parse(event.data);
				if (message.type === "upgrade-required") { this.deny(426, upgradeMessage("This computer", message.api)); return; }
				const session = await handshake.finish(message, {
					output: wire => {
						if (!this.valid(socket) || socket.bufferedAmount > 2 * 1024 * 1024) throw new Error("Connection authorization or capacity unavailable.");
						socket.send(wire);
					},
					input: payload => {
						if (this.socket === socket) void this.message(payload, socket).catch(() => socket.close(4002, "Invalid host message"));
					}, failed: () => socket.close(4002, "Encrypted channel rejected"),
				});
				if (this.socket !== socket || socket.readyState !== WebSocket.OPEN || this.closed) { session.channel.close(); return; }
				if (session.peer.thumbprint !== this.host.thumbprint) { session.channel.close(); throw new Error("Computer key changed."); }
				this.channel = session.channel; this.peer = session.peer; this.own = session.own;
				this.sentCredential = handshake.offer.credential;
				this.refresh = setInterval(maintain, 20_000);
				this.expiry = setInterval(() => { if (!this.valid(socket)) socket.close(4004, "Authorization expired"); }, 1000);
				await session.channel.send({ type: "hello", api: API_VERSION, features: ["session-patch", "session-patch-2", "shown"], shown: this.greeted = this.viewing } satisfies RemotePayload);
			}).catch(error => {
				if (error instanceof ChannelVersionError) this.deny(426, error.message);
				else socket.close(4002, "Invalid host response");
			}).finally(() => { handshakes--; });
		};
		socket.onerror = () => {};
		const ended = (event: { code: number }) => {
			handshake.close();
			if (this.socket !== socket) return;
			const shown = this.online || this.looksConnected();
			this.interrupted(interruptionReason(event.code), event.code);
			clearTimeout(this.deadline); clearInterval(this.refresh); clearInterval(this.expiry);
			this.channel?.close(); this.channel = undefined; this.peer = undefined; this.own = undefined;
			if (event.code === 4003) this.failure ??= new RemoteError(426, "Update Pi Desk on the computer and reload this app.");
			this.lastError = event.code === 4001 ? "Computer access could not be authorized. Rechecking the account."
				: this.online ? "Connection interrupted. Reconnecting." : "Could not establish a connection. Retrying.";
			if (document.hidden && !this.closed && !this.failure) {
				// Lost while hidden, as when a phone freezes the app: a pause, so it reconnects quietly on return.
				this.resumable = shown;
				this.rejectPending("App paused; delivery of pending commands is uncertain.");
				this.setPhase("paused"); return;
			}
			const fallback = direct && !this.reached && !this.closed && !this.failure;
			this.hold();
			this.setPhase(fallback && !this.established ? "connecting" : "reconnecting");
			this.rejectPending("Connection lost; delivery is uncertain. Check the conversation before sending it again.");
			if (this.closed || this.failure) return;
			if (fallback) {
				// Not reachable directly (another computer, or the browser declined local access): use the relay now.
				this.preferDirect = false; this.noteDirect(false);
				if (!this.established) this.attempts = 0;
				void this.connect(); return;
			}
			// After a relay failure, try the host directly first again, as when it restarts.
			if (!direct) this.preferDirect = !this.directFailed();
			this.retry();
		};
		socket.onopen = opened; socket.onclose = ended;
		// What happened while the account service answered.
		if (socket.readyState === WebSocket.OPEN) opened(); else if (socket.readyState === WebSocket.CLOSED) ended({ code: 1006 });
	}
	private async maintain(socket: WebSocket): Promise<void> {
		const started = performance.now(), lease = await this.account.lease([this.host]);
		if (this.socket !== socket || this.closed) return;
		this.leaseUntil = membershipDeadline(lease, started, this.host.id);
		const token = await this.account.certificate();
		if (!this.valid(socket) || !this.own || token === this.sentCredential) return;
		const own = await this.verifier.verify(token, "browser", this.own.id);
		if (own.thumbprint !== this.own.thumbprint) throw new Error("Browser identity changed.");
		if (!this.valid(socket)) return;
		await this.channel!.send({ type: "authorize", credential: token });
		if (this.socket === socket) { this.own = own; this.sentCredential = token; }
	}
	private deny(status: number, message: string): void {
		this.interrupted(status === 426 ? "Application update required" : "Account access is unavailable");
		this.failure = new RemoteError(status, message);
		this.disconnect("Access unavailable; delivery of pending commands is uncertain.");
	}
	private async message(raw: unknown, socket: WebSocket): Promise<void> {
		if (!this.valid(socket)) { socket.close(4004, "Authorization expired"); return; }
		if (!raw || typeof raw !== "object") throw new Error("Invalid host response.");
		const message = raw as Record<string, unknown>;
		if (message.type === "upgrade-required") { this.deny(426, upgradeMessage("This computer", message.api)); return; }
		if (!this.online) {
			if (message.type !== "ready") throw new Error("Expected authenticated host acknowledgement.");
			if (!apiMatches((message.release as { api?: unknown } | undefined)?.api)) {
				this.deny(426, upgradeMessage("This computer", (message.release as { api?: unknown } | undefined)?.api)); return;
			}
			const direct = (message as { direct?: { port?: unknown; platform?: unknown } }).direct;
			if (this.via === "relay" && Number.isInteger(direct?.port) && samePlatform(direct?.platform)) {
				try { localStorage.setItem(this.directKey(), String(direct!.port)); } catch { /* the relay still works */ }
				this.probe(Number(direct!.port), socket);
			}
			clearTimeout(this.deadline); this.backoff = 1000; this.reached = true; this.setPhase("connected");
			this.takesShow = (message as { shown?: unknown }).shown === true;
			// What is on screen can have changed while the host answered.
			const viewing = this.viewing; this.viewing = this.greeted; this.show(viewing);
			this.pingable = (message as { ping?: unknown }).ping === true;
			if (this.pingable) { this.ping(); this.pingTimer = setInterval(() => this.ping(), 10_000); }
			return;
		}
		if (message.type === "pong") {
			const sent = this.pingSent;
			if (!sent || sent.id !== message.id) return;
			this.rtt = Math.max(1, Math.round(performance.now() - sent.at)); this.pingSent = undefined;
			this.notify(); return;
		}
		if (message.type === "authorize") {
			if (this.renewing || typeof message.credential !== "string") throw new Error("Invalid credential renewal.");
			this.renewing = true;
			try {
				const peer = await this.verifier.verify(message.credential, "host", this.host.id);
				if (peer.thumbprint !== this.host.thumbprint) throw new Error("Computer identity changed.");
				if (this.valid(socket)) this.peer = peer;
			} finally { this.renewing = false; }
		} else if (message.type === "event") {
			if (message.sequence !== this.received + 1) throw new Error("Unexpected event sequence.");
			this.received++;
			const wire = message.event as HostEvent | SessionPatchEvent | StatePatchEvent;
			// A conversation this browser already has may come as its changes alone; the app always sees whole conversations.
			let event: HostEvent;
			if (wire.type === "session_patch") {
				const before = this.sessions.get(wire.key);
				if (!before) throw new Error("A conversation change arrived before the conversation.");
				event = { type: "session", session: applySessionChanges(before, wire.changes) };
			} else if (wire.type === "state_patch") {
				if (!this.lastState) throw new Error("A workspace change arrived before the workspace.");
				event = { type: "state", state: applyStateChanges(this.lastState, wire.changes, this.sessions) };
			} else event = wire;
			if (event.type === "state" && !apiMatches(event.state.release?.api)) {
				this.deny(426, upgradeMessage("This computer", event.state.release?.api)); return;
			}
			if (event.type === "state") { this.lastState = event.state; this.sessions = new Map(event.state.sessions.map(session => [session.key, session])); }
			else if (event.type === "session") this.sessions.set(event.session.key, event.session);
			for (const handler of this.handlers) handler(event, this.received);
		} else if (message.type === "response" && validId(message.id)) {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id); clearTimeout(pending.timer); pending.resolve(message.response as ApiResponse); this.queued.shift()?.();
		} else throw new Error("Unknown host message.");
	}
	request(request: ApiRequest): Promise<ApiResponse> {
		if (this.failure) return Promise.reject(this.failure);
		// Shown as connected while reconnecting after a pause or a drop: wait for the connection rather than fail.
		if (!this.online && (this.looksConnected() && this.phase !== "paused" || this.holding())) return new Promise<void>((resolve, reject) => {
			const waiter = () => {
				if (this.online && this.valid()) { this.waiters.delete(waiter); resolve(); }
				else if (!this.looksConnected() && !this.holding()) { this.waiters.delete(waiter); reject(new RemoteError(503, "The computer is not connected or its authorization expired.")); }
			};
			this.waiters.add(waiter);
		}).then(() => this.request(request));
		if (!this.online || !this.channel || !this.valid()) return Promise.reject(new RemoteError(503, "The computer is not connected or its authorization expired."));
		if (this.pending.size >= 32) {
			if (this.queued.length >= 1000) return Promise.reject(new RemoteError(429, "Too many requests are waiting."));
			return new Promise<void>(resolve => this.queued.push(resolve)).then(() => this.request(request));
		}
		const id = crypto.randomUUID(), socket = this.socket;
		return new Promise((resolve, reject) => {
			// Abandoned only after a minute in which nothing at all arrived from the computer: on a slow link a large
			// reply takes longer than that to arrive, but it keeps arriving.
			const expire = () => {
				const quiet = performance.now() - this.heard;
				if (quiet < REQUEST_QUIET_MS) { const pending = this.pending.get(id); if (pending) pending.timer = setTimeout(expire, REQUEST_QUIET_MS - quiet); return; }
				this.pending.delete(id); this.queued.shift()?.(); reject(new RemoteError(504, "Request timed out; delivery is uncertain. Check the session before retrying."));
			};
			this.pending.set(id, { request, resolve, reject, timer: setTimeout(expire, REQUEST_QUIET_MS) });
			void this.channel!.send({ type: "request", id, request }).catch(() => socket?.close());
		});
	}
	acknowledge(sequence: number): void {
		if (!this.online || !this.valid() || sequence <= this.acknowledged) return;
		if (sequence > this.received) throw new Error("Invalid event acknowledgement.");
		this.acknowledged = sequence;
		if (this.ackScheduled) return;
		this.ackScheduled = true;
		const channel = this.channel;
		queueMicrotask(() => {
			this.ackScheduled = false;
			if (this.online && this.channel === channel && this.valid()) {
				const socket = this.socket;
				void channel?.send({ type: "events_ack", sequence: this.acknowledged }).catch(() => socket?.close());
			}
		});
	}
	subscribe(events: (event: HostEvent, sequence: number) => void, connected: (online: boolean) => void): () => void {
		this.handlers.add(events); this.connections.add(connected); connected(this.connected);
		return () => { this.handlers.delete(events); this.connections.delete(connected); };
	}
	/** The conversations now on screen: the host sends these whole, with their messages, and the others as rows of the list. */
	show(keys: string[]): void {
		if (keys.length === this.viewing.length && keys.every(key => this.viewing.includes(key))) return;
		this.viewing = keys;
		if (!this.takesShow || !this.online || !this.valid()) return;
		const socket = this.socket;
		void this.channel!.send({ type: "show", keys } satisfies RemotePayload).catch(() => socket?.close());
	}
	private rejectPending(message: string): void {
		const holding = this.holding();
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			// While holding, a read is asked again once the connection is back. A change may have arrived, so it is not resent.
			if (holding && pending.request.method === "GET") void this.request(pending.request).then(pending.resolve, pending.reject);
			else pending.reject(new RemoteError(503, message));
		}
		this.pending.clear();
		// Waiting requests try again: they fail now or wait for the connection, as new ones do.
		for (const next of this.queued.splice(0)) next();
	}
	private disconnect(message: string, phase: ConnectionState = "reconnecting"): void {
		this.generation++; this.starting = false;
		clearTimeout(this.timer); clearTimeout(this.deadline); clearInterval(this.refresh); clearInterval(this.expiry);
		const socket = this.socket; this.socket = undefined;
		socket?.close(); this.channel?.close(); this.channel = undefined; this.peer = undefined; this.own = undefined;
		if (phase === "reconnecting" || phase === "network-offline") this.hold();
		this.setPhase(phase); this.rejectPending(message);
	}
	reconnect(reason?: string): void {
		if (reason) this.interrupted(reason);
		this.disconnect("Reconnecting; delivery of pending commands is uncertain. Check the session before retrying.");
		void this.connect();
	}
	close(): void {
		this.closed = true; clearTimeout(this.pauseTimer); clearTimeout(this.quietTimer); clearTimeout(this.holdTimer); clearInterval(this.pingTimer);
		removeEventListener("online", this.onlineListener);
		removeEventListener("offline", this.offlineListener);
		document.removeEventListener("visibilitychange", this.visibilityListener);
		removeEventListener("pagehide", this.pageHideListener);
		removeEventListener("pageshow", this.onlineListener);
		this.disconnect("Computer disconnected; delivery of pending commands is uncertain.", "closed");
	}
}
