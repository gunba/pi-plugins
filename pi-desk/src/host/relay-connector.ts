import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { ProxyAgent } from "proxy-agent";
import { object, string } from "./commands.ts";
import { SecureChannel, validId, MAX_WIRE, PROTOCOL_VERSION } from "../shared/secure-channel.ts";
import { acceptChannelOffer, ClientHandshake, hostAdmission, ChannelVersionError, type ChannelIdentity, type ChannelPurpose } from "../shared/account-channel.ts";
import type { AccountConfiguration, MembershipLease, MembershipPeer } from "../shared/account.ts";
import { accountNow } from "../shared/account-clock.ts";
import { CredentialVerifier, type DeviceCredential } from "../shared/device-credential.ts";
import { membershipDeadline, MembershipDenied } from "../shared/membership.ts";
import { EventDelivery, EventWindow } from "./event-window.ts";
import { remoteOrigins, socketUrl, type ApiRequest, type ApiResponse, type RemotePayload, type SessionPatchEvent, type StatePatchEvent } from "../shared/relay-protocol.ts";
import type { HostEvent, HostState, SessionView } from "../shared/protocol.ts";
import { sessionChanges, stateChanges } from "../shared/session-patch.ts";
import { sessionRow } from "../shared/session-row.ts";
import { API_VERSION, RELEASE, apiMatches } from "../shared/release.ts";
import { AccountSignInRequired } from "./account-errors.ts";
import { MAX_NETWORK_PACKET } from "../../../pi-agents/network.ts";
import type { RemoteDesktopSink } from "./remote-desktop-lan.ts";

interface Peer {
	id: string; purpose: ChannelPurpose; initiator?: boolean; handshake?: ClientHandshake; device?: DeviceCredential; channel?: SecureChannel; ready: boolean;
	timer: ReturnType<typeof setTimeout>; unwatch?: () => void; pending: number; events: EventWindow; delivery?: EventDelivery;
	leaseUntil: number; ownExpires: number; sentCredential?: string; handshaking: boolean; renewing: boolean;
	/** A browser on this computer connected straight to the host; otherwise frames go through the relay. */
	local?: WebSocket;
	/**
	 * The browser applies conversation changes alone; `sent` is what it was last sent of each conversation. A compact
	 * browser ("session-patch-2") also takes compact changes and the workspace state as changes against `state`.
	 */
	patches?: boolean; compact?: boolean; sent?: Map<string, SessionView>; state?: HostState;
	/**
	 * For a browser that says what it has on screen ("shown"): those conversations, each conversation as it is now, to
	 * send whole once it is shown, and the last row sent of the others.
	 */
	screen?: { shown: Set<string>; latest: Map<string, SessionView>; rows: Map<string, string> };
	/** Dedicated remote-desktop peer: carries binary screen/input frames without chat/state events. */
	remoteDesktop?: { receive: (frame: Uint8Array) => void; notifyClose: () => void };
}
/** What this browser is sent of an event: all of what is on its screen, and only the rows of other conversations. */
function onScreen(peer: Peer, event: HostEvent): HostEvent | undefined {
	const screen = peer.screen;
	if (!screen) return event;
	if (event.type === "state") {
		screen.latest = new Map(event.state.sessions.map(session => [session.key, session])); screen.rows.clear();
		return { ...event, state: { ...event.state, sessions: event.state.sessions.map(session => screen.shown.has(session.key) ? session : sessionRow(session)) } };
	}
	if (event.type === "worker") return screen.shown.has(event.key) ? event : undefined;
	const { key } = event.session;
	screen.latest.set(key, event.session);
	if (screen.shown.has(key)) return event;
	const session = sessionRow(event.session), row = JSON.stringify(session);
	if (screen.rows.get(key) === row) return;
	screen.rows.set(key, row);
	return { type: "session", session };
}
function shownKeys(value: unknown): Set<string> {
	if (!Array.isArray(value) || value.length > 32 || !value.every(validId)) throw new Error("Invalid conversations on screen.");
	return new Set(value as string[]);
}
/** An event as this browser receives it: a conversation or state it already has comes as its changes. */
function forBrowser(peer: Peer, event: HostEvent): HostEvent | SessionPatchEvent | StatePatchEvent {
	if (!peer.patches || !peer.sent) return event;
	if (event.type === "state") {
		const changes = peer.compact && peer.state ? stateChanges(peer.state, event.state, peer.sent) : undefined;
		peer.sent = new Map(event.state.sessions.map(session => [session.key, session]));
		if (peer.compact) peer.state = event.state;
		return changes ? { type: "state_patch", changes } : event;
	}
	if (event.type !== "session") return event;
	const before = peer.sent.get(event.session.key);
	peer.sent.set(event.session.key, event.session);
	return before ? { type: "session_patch", key: event.session.key, changes: sessionChanges(before, event.session, [], peer.compact) } : event;
}
/** local: the browser reached this host over its loopback port, so it runs on this computer. */
export interface RemoteAccess { id: string; authorized: () => boolean; local?: boolean }
export interface HostAccount extends ChannelIdentity {
	config: AccountConfiguration; device: { id: string; thumbprint: string };
	verifier(): CredentialVerifier;
	lease(peers: MembershipPeer[], purpose?: "party"): Promise<MembershipLease>;
	heartbeat(connected: boolean): Promise<unknown>;
	/** Replaces this computer's key when it is on a weaker curve than new ones are. */
	strengthen?(): Promise<void>;
}
export interface RelayStatus { origin: string; appOrigin: string; state: "connecting" | "online" | "offline"; error?: string }
interface Options {
	appOrigin: string; proxy?: string; account: HostAccount;
	request: (access: RemoteAccess, request: ApiRequest) => Promise<ApiResponse>;
	watch: (handler: (event: HostEvent) => void) => () => void;
	status: (status: RelayStatus) => void;
	party?: {
		connected: (id: string, send: (payload: unknown) => Promise<void>, close: () => void) => () => void;
		receive: (id: string, payload: unknown) => void | Promise<void>;
	};
	/** Attach a dedicated remote-desktop browser peer over the relay. */
	remoteDesktop?: (sink: RemoteDesktopSink) => () => void;
	/** The loopback port where a browser on this computer can connect directly (see {@link RelayConnector.direct}). */
	direct?: number;
}

export class RelayConnector {
	private options: Options;
	private verifier: CredentialVerifier;
	private socket?: WebSocket;
	private peers = new Map<string, Peer>();
	private computers: string[] = [];
	private timer?: ReturnType<typeof setTimeout>;
	private heartbeat?: ReturnType<typeof setTimeout>;
	private refresh?: ReturnType<typeof setInterval>;
	private expiry?: ReturnType<typeof setInterval>;
	private stopped = false;
	private connecting = false;
	private admitted = false;
	private hostLeaseUntil = 0;
	private backoff = 1000;
	private agent: ProxyAgent;
	status: RelayStatus;

	constructor(options: Options) {
		this.options = options;
		const origins = remoteOrigins(options.account.config.relayOrigin, options.appOrigin);
		if (!options.account.config.appOrigins.includes(origins.appOrigin)) throw new Error("Account does not authorize this app.");
		this.status = { ...origins, state: "connecting" };
		this.verifier = options.account.verifier();
		this.agent = options.proxy ? new ProxyAgent({ getProxyForUrl: () => options.proxy! }) : new ProxyAgent();
	}
	start(): void { void this.connect(); }
	private update(state: RelayStatus["state"], error?: string): void {
		this.status = { origin: this.status.origin, appOrigin: this.status.appOrigin, state, ...(error ? { error } : {}) };
		this.options.status(this.status);
	}
	private retry(): void {
		if (this.stopped) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => { void this.connect(); }, this.backoff + Math.random() * 500);
		this.timer.unref(); this.backoff = Math.min(30_000, this.backoff * 2);
	}
	private async certificate(): Promise<{ token: string; credential: DeviceCredential }> {
		const token = await this.options.account.certificate();
		const credential = await this.verifier.verify(token, "host", this.options.account.device.id);
		if (credential.thumbprint !== this.options.account.device.thumbprint) throw new Error("Computer identity changed.");
		return { token, credential };
	}
	private async connect(): Promise<void> {
		if (this.stopped || this.connecting || this.socket) return;
		this.connecting = true; this.update("connecting");
		try {
			// Without it this computer still connects, with the key it has, and tries again at its next connection.
			await this.options.account.strengthen?.().catch(error => console.error(`This computer's account key could not be replaced: ${error instanceof Error ? error.message : String(error)}`));
			await this.certificate();
			const started = performance.now(), lease = await this.options.account.lease([]);
			this.hostLeaseUntil = membershipDeadline(lease, started);
			if (this.stopped) return;
			this.open();
		} catch (error) {
			if (!this.stopped) {
				this.update("offline", error instanceof AccountSignInRequired ? error.message
					: "Account access is unavailable. Check sign-in, the account service, proxy and network policy.");
				this.retry();
			}
		} finally { this.connecting = false; }
	}
	private open(): void {
		const socket = new WebSocket(socketUrl(this.status.origin, "/host", this.options.account.device.id), {
			agent: this.agent, handshakeTimeout: 15_000, maxPayload: MAX_WIRE * 2, perMessageDeflate: false,
		});
		this.socket = socket; this.admitted = false;
		let authenticating = false, maintaining = false;
		/** Why this end closed the connection, for the log. */
		let ending: string | undefined;
		const heartbeat = () => {
			clearTimeout(this.heartbeat);
			this.heartbeat = setTimeout(() => { ending = "no keep-alive from the relay for 50 s"; socket.terminate(); }, 50_000); this.heartbeat.unref();
		};
		const maintain = () => {
			if (maintaining || this.socket !== socket || !this.admitted) return;
			maintaining = true;
			void this.maintain(socket).catch(error => {
				if (this.socket !== socket || this.stopped) return;
				if (["device_revoked", "device_not_found", "workspace_access_denied"].includes(error?.message)) {
					this.hostLeaseUntil = 0; socket.terminate();
				} else this.update("online", "Account renewal is unavailable; access pauses when its authorization expires.");
			}).finally(() => { maintaining = false; });
		};
		socket.on("open", heartbeat);
		socket.on("ping", heartbeat);
		socket.on("message", raw => {
			if (this.socket !== socket || this.stopped) return;
			try {
				const message = object(JSON.parse(raw.toString()));
				if (!this.admitted) {
					if (message.type === "admission" && !authenticating && message.protocol === PROTOCOL_VERSION) {
						authenticating = true;
						void hostAdmission(this.options.account, this.status.origin, string(message.nonce, 100)).then(proof => {
							if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(proof));
						}).catch(() => socket.terminate());
						return;
					}
					if (message.type !== "admitted" || !authenticating || message.protocol !== PROTOCOL_VERSION) throw new Error("Invalid admission.");
					this.admitted = true; this.backoff = 1000; this.update("online");
					if (this.options.party) socket.send(JSON.stringify({ type: "party-enable" }));
					this.refresh = setInterval(maintain, 20_000); this.refresh.unref();
					this.expiry = setInterval(() => {
						if (performance.now() >= this.hostLeaseUntil) { ending = "the account authorization expired"; socket.terminate(); return; }
						for (const peer of this.peers.values()) if (peer.channel && !this.valid(peer)) this.drop(peer.id, true, 1013);
					}, 1000); this.expiry.unref();
					maintain(); return;
				}
				if (message.type === "renewed") return;
				if (message.type === "hosts") {
					if (!Array.isArray(message.hosts) || message.hosts.length > 256 || !message.hosts.every(validId)) throw new Error("Invalid computer directory.");
					this.computers = message.hosts; this.connectParties(); return;
				}
				if (!validId(message.peer)) throw new Error("Invalid relay peer.");
				const id = message.peer;
				if (message.type === "opened") {
					if (this.peers.has(id) || this.peers.size >= 32) throw new Error("Too many relay peers.");
					const purpose = message.purpose === "party" ? "party" : "control";
					if (purpose === "party" && (!this.options.party || id === this.options.account.device.id)) {
						socket.send(JSON.stringify({ type: "party-close", peer: id })); return;
					}
					const peer: Peer = { id, purpose, initiator: purpose === "party" && message.initiator === true, ready: false, pending: 0, events: new EventWindow(),
						leaseUntil: 0, ownExpires: 0, handshaking: false, renewing: false,
						timer: setTimeout(() => this.drop(id, true, 1013), 30_000) };
					this.peers.set(id, peer);
					if (purpose === "party" && message.initiator === true) void this.offerParty(peer).catch(() => this.drop(id, true, 1013));
				} else if (message.type === "closed") this.drop(id);
				else if (message.type === "frame") {
					const peer = this.peers.get(id);
					if (peer && !peer.local) this.frame(peer, string(message.frame, MAX_WIRE));
				} else throw new Error("Invalid relay event.");
			} catch { socket.close(1008, "Invalid relay protocol"); }
		});
		socket.on("error", () => {
			if (this.socket === socket && !this.stopped) this.update("offline", "Relay connection failed. Check the account workspace, proxy and network policy.");
		});
		socket.on("close", (code, reason) => {
			if (this.socket !== socket) return;
			if (this.admitted && !this.stopped) console.error(`Relay connection closed: ${ending ?? `code ${code}${reason.length ? ` (${reason.toString().slice(0, 200)})` : ""}`}. Reconnecting.`);
			this.socket = undefined; this.admitted = false; this.computers = [];
			clearTimeout(this.heartbeat); clearInterval(this.refresh); clearInterval(this.expiry);
			for (const id of this.peers.keys()) this.drop(id, false, 1013);
			if (this.stopped) return;
			this.update("offline", this.status.error ?? "Relay disconnected. Retrying.");
			this.retry();
		});
	}
	private frame(peer: Peer, frame: string): void {
		if (peer.channel) { peer.channel.receive(frame); return; }
		if (peer.handshaking) { this.drop(peer.id, true); return; }
		peer.handshaking = true;
		void (peer.handshake ? this.finishParty(peer, frame) : this.identify(peer, frame)).catch(error => {
			if (this.peers.get(peer.id) !== peer) return;
			if (error instanceof ChannelVersionError) {
				this.send(peer, JSON.stringify({ type: "upgrade-required", api: API_VERSION }));
				this.drop(peer.id, true, 4003);
			} else this.drop(peer.id, true, error instanceof MembershipDenied ? 4001 : 1013);
		});
	}
	/** Send a frame without the channel checks, for refusals before the channel exists. */
	private send(peer: Peer, frame: string): void {
		if (peer.local) { if (peer.local.readyState === WebSocket.OPEN) peer.local.send(frame); return; }
		if (this.socket?.readyState === WebSocket.OPEN)
			this.socket.send(JSON.stringify({ type: peer.purpose === "party" ? "party-frame" : "frame", peer: peer.id, frame }));
	}
	/**
	 * A browser on this computer, connected to the host's loopback port instead of the relay. It is otherwise a relay
	 * browser: the same end-to-end channel, device credentials and account leases, while the host is online with its
	 * account. It saves the round trip to the relay and the relay's outbound traffic, which Azure bills.
	 */
	direct(socket: WebSocket): void {
		if (this.stopped || !this.admitted || this.peers.size >= 32) { socket.close(1013, "The computer is not connected to its account."); return; }
		const id = randomUUID();
		const peer: Peer = { id, purpose: "control", local: socket, ready: false, pending: 0, events: new EventWindow(),
			leaseUntil: 0, ownExpires: 0, handshaking: false, renewing: false, timer: setTimeout(() => this.drop(id, true, 1013), 30_000) };
		this.peers.set(id, peer);
		socket.on("message", (raw, binary) => {
			if (this.peers.get(id) !== peer) return;
			const frame = raw.toString();
			if (binary || Buffer.byteLength(frame) > MAX_WIRE) { this.drop(id, true, 1009); return; }
			this.frame(peer, frame);
		});
		socket.on("close", () => { if (this.peers.get(id) === peer) this.drop(id); });
		socket.on("error", () => {});
	}
	private async maintain(socket: WebSocket): Promise<void> {
		const peers = [...this.peers.values()].filter(peer => peer.device);
		const started = performance.now();
		const leaseFor = (purpose: ChannelPurpose) => this.options.account.lease(peers.filter(peer => peer.purpose === purpose)
			.map(peer => ({ id: peer.device!.id, thumbprint: peer.device!.thumbprint })), purpose === "party" ? "party" : undefined);
		const [control, party] = await Promise.all([leaseFor("control"), this.options.party ? leaseFor("party") : Promise.resolve(undefined)]);
		if (this.socket !== socket || this.stopped) return;
		this.hostLeaseUntil = membershipDeadline(control, started);
		for (const peer of peers) if (this.peers.get(peer.id) === peer) {
			try { peer.leaseUntil = membershipDeadline(peer.purpose === "party" ? party! : control, started, peer.device!.id); }
			catch (error) { this.drop(peer.id, true, error instanceof MembershipDenied ? 4001 : 1013); }
		}
		this.connectParties();
		const current = await this.certificate();
		if (this.socket !== socket || socket.readyState !== WebSocket.OPEN || this.stopped) return;
		socket.send(JSON.stringify({ type: "renew", credential: current.token }));
		for (const peer of this.peers.values()) if (peer.ready && peer.sentCredential !== current.token && this.valid(peer)) {
			await peer.channel!.send({ type: "authorize", credential: current.token } satisfies RemotePayload);
			if (this.peers.get(peer.id) === peer) { peer.sentCredential = current.token; peer.ownExpires = current.credential.expires; }
		}
		await this.options.account.heartbeat(true);
		if (this.socket === socket && !this.stopped) this.update("online");
	}
	private valid(peer: Peer): boolean {
		const now = accountNow() / 1000, monotonic = performance.now();
		return !this.stopped && this.admitted && this.socket?.readyState === WebSocket.OPEN && this.peers.get(peer.id) === peer
			&& !!peer.device && peer.device.expires > now && peer.ownExpires > now
			&& peer.leaseUntil > monotonic && this.hostLeaseUntil > monotonic;
	}
	private connectParties(): void {
		if (!this.options.party || !this.admitted || this.socket?.readyState !== WebSocket.OPEN
			|| performance.now() >= this.hostLeaseUntil) return;
		let capacity = 32 - this.peers.size;
		for (const id of this.computers) if (this.options.account.device.id < id && !this.peers.has(id)) {
			if (capacity-- <= 0) break;
			this.socket.send(JSON.stringify({ type: "party-open", peer: id }));
		}
	}
	private async wire(peer: Peer, frame: string): Promise<void> {
		const socket = peer.local ?? this.socket;
		if (this.stopped || !this.admitted || this.peers.get(peer.id) !== peer || socket?.readyState !== WebSocket.OPEN
			|| performance.now() >= this.hostLeaseUntil || socket.bufferedAmount > 2 * 1024 * 1024 || Buffer.byteLength(frame) > MAX_WIRE) {
			throw new Error("Connection unavailable.");
		}
		if (peer.local) { await new Promise<void>((yes, no) => socket.send(frame, error => error ? no(error) : yes())); return; }
		await new Promise<void>((yes, no) => socket.send(JSON.stringify({
			type: peer.purpose === "party" ? "party-frame" : "frame", peer: peer.id, frame,
		}), error => error ? no(error) : yes()));
	}
	private async offerParty(peer: Peer): Promise<void> {
		peer.handshaking = true;
		const handshake = await ClientHandshake.create(peer.id, this.options.account, this.verifier, "party");
		if (this.peers.get(peer.id) !== peer) { handshake.close(); return; }
		peer.handshake = handshake; peer.handshaking = false;
		await this.wire(peer, JSON.stringify(handshake.offer));
	}
	private async finishParty(peer: Peer, frame: string): Promise<void> {
		const handshake = peer.handshake!; peer.handshake = undefined;
		const session = await handshake.finish(JSON.parse(frame), {
			output: wire => this.output(peer, wire),
			input: payload => { void this.message(peer, payload).catch(() => this.drop(peer.id, true)); },
			failed: () => this.drop(peer.id, true, 1013),
		});
		try {
			const started = performance.now(), lease = await this.options.account.lease([
				{ id: session.peer.id, thumbprint: session.peer.thumbprint },
			], "party");
			const deadline = membershipDeadline(lease, started, session.peer.id);
			if (this.peers.get(peer.id) !== peer) { session.channel.close(); return; }
			peer.device = session.peer; peer.ownExpires = session.own.expires; peer.leaseUntil = deadline;
			peer.sentCredential = handshake.offer.credential; peer.channel = session.channel; peer.handshaking = false;
			await peer.channel.send({ type: "hello", api: API_VERSION } satisfies RemotePayload);
		} catch (error) { session.channel.close(); throw error; }
	}
	private async output(peer: Peer, frame: string): Promise<void> {
		const socket = peer.local ?? this.socket;
		if (!this.valid(peer) || !socket || socket.bufferedAmount > 2 * 1024 * 1024) throw new Error("Connection authorization or capacity unavailable.");
		await this.wire(peer, frame);
	}
	private async identify(peer: Peer, wire: string): Promise<void> {
		const session = await acceptChannelOffer(JSON.parse(wire), this.options.account.device.id, this.options.account, this.verifier, async device => {
			if (peer.purpose === "party" && device.id !== peer.id) throw new Error("Party computer identity changed.");
			const started = performance.now();
			const lease = await this.options.account.lease([{ id: device.id, thumbprint: device.thumbprint }], peer.purpose === "party" ? "party" : undefined);
			peer.leaseUntil = membershipDeadline(lease, started, device.id);
		}, {
			output: frame => this.output(peer, frame),
			input: payload => { void this.message(peer, payload).catch(() => this.drop(peer.id, true)); },
			failed: () => this.drop(peer.id, true, 1013),
		}, peer.purpose);
		if (this.peers.get(peer.id) !== peer) { session.channel.close(); return; }
		peer.device = session.peer; peer.ownExpires = session.own.expires; peer.sentCredential = session.accept.credential;
		peer.channel = session.channel;
		await this.output(peer, JSON.stringify(session.accept));
	}
	private async message(peer: Peer, raw: unknown): Promise<void> {
		if (!this.valid(peer)) { this.drop(peer.id, true, 1013); return; }
		const message = object(raw), device = peer.device!;
		if (!peer.ready) {
			if (message.type !== (peer.initiator ? "ready" : "hello")) throw new Error("Expected device proof.");
			if (!apiMatches(peer.initiator ? object(message.release).api : message.api)) {
				await peer.channel!.send({ type: "upgrade-required", api: API_VERSION });
				this.drop(peer.id, true, 4003); return;
			}
			peer.ready = true; clearTimeout(peer.timer);
			if (!peer.initiator && Array.isArray(message.features) && message.features.includes("session-patch")) {
				peer.patches = true; peer.sent = new Map(); peer.compact = message.features.includes("session-patch-2");
				if (message.features.includes("shown")) peer.screen = { shown: shownKeys(message.shown), latest: new Map(), rows: new Map() };
			}
			if (!peer.initiator) await peer.channel!.send({ type: "ready", release: RELEASE, ping: true, ...(peer.screen ? { shown: true } : {}),
				...(this.options.direct && !peer.local ? { direct: { port: this.options.direct, platform: process.platform } } : {}) } satisfies RemotePayload);
			if (!this.valid(peer)) return;
			if (peer.purpose === "party") {
				peer.unwatch = this.options.party!.connected(device.id, payload => {
					if (!this.valid(peer)) return Promise.reject(new Error("Party computer is offline."));
					return peer.channel!.send({ type: "party", payload });
				}, () => this.drop(peer.id, true, 1013));
				if (!this.valid(peer)) peer.unwatch();
				return;
			}
			if (!peer.initiator && Array.isArray(message.features) && message.features.includes("remote-desktop")) {
				if (!this.options.remoteDesktop) { this.drop(peer.id, true, 4004); return; }
				let onFrame: ((frame: Uint8Array) => void) | undefined;
				const closeHandlers = new Set<() => void>();
				let closed = false;
				const notifyClose = () => {
					if (closed) return;
					closed = true;
					for (const fn of closeHandlers) { try { fn(); } catch { /* ignore */ } }
					closeHandlers.clear();
				};
				const getSocket = () => peer.local ?? this.socket;
				const sink: RemoteDesktopSink = {
					get bufferedAmount() { return getSocket()?.bufferedAmount ?? 0; },
					send: (frame: Uint8Array) => {
						if (closed || !this.valid(peer)) return;
						void peer.channel!.send({ type: "rd", d: Buffer.from(frame).toString("base64") } satisfies RemotePayload)
							.catch(() => this.drop(peer.id, true, 1013));
					},
					onFrame: handler => { onFrame = handler; },
					onClose: handler => { if (closed) handler(); else closeHandlers.add(handler); },
					close: () => { notifyClose(); this.drop(peer.id, true, 1000); },
				};
				peer.remoteDesktop = { receive: frame => onFrame?.(frame), notifyClose };
				peer.unwatch = this.options.remoteDesktop(sink);
				if (!this.valid(peer)) { notifyClose(); peer.unwatch(); }
				return;
			}
			// Changes are worked out as each event is sent, against what this browser actually received: waiting
			// snapshots of a conversation may be merged before then, which changes alone could not be.
			peer.delivery = new EventDelivery(peer.events, (sequence, event) =>
				peer.channel!.send({ type: "event", sequence, event: forBrowser(peer, event) } satisfies RemotePayload),
				reason => { console.error(`A browser was disconnected so it reconnects and reloads: ${reason}.`); this.drop(peer.id, true, 1013); });
			peer.unwatch = this.options.watch(event => {
				if (!this.valid(peer)) { this.drop(peer.id, true, 1013); return; }
				const sent = onScreen(peer, event);
				if (sent) peer.delivery!.push(sent);
			});
			if (!this.valid(peer)) peer.unwatch();
			return;
		}
		if (message.type === "authorize") {
			if (peer.renewing) throw new Error("Credential renewal already in progress.");
			peer.renewing = true;
			try {
				const updated = await this.verifier.verify(string(message.credential, 8000), peer.purpose === "party" ? "host" : "browser", device.id);
				if (updated.thumbprint !== device.thumbprint) throw new Error("Device identity changed.");
				if (this.valid(peer)) peer.device = updated;
			} finally { peer.renewing = false; }
			return;
		}
		if (peer.purpose === "party") {
			if (message.type === "ready") return;
			if (message.type !== "party" || Buffer.byteLength(JSON.stringify(message.payload)) > MAX_NETWORK_PACKET) throw new Error("Invalid party payload.");
			await this.options.party!.receive(device.id, message.payload); return;
		}
		if (message.type === "ping") {
			if (!Number.isSafeInteger(message.id)) throw new Error("Invalid ping.");
			await peer.channel!.send({ type: "pong", id: message.id as number } satisfies RemotePayload); return;
		}
		if (peer.remoteDesktop) {
			if (message.type !== "rd" || typeof message.d !== "string" || message.d.length > 24 * 1024 * 1024) throw new Error("Invalid remote desktop frame.");
			peer.remoteDesktop.receive(Buffer.from(message.d, "base64"));
			return;
		}
		if (message.type === "show" && peer.screen) {
			const { shown: before, latest, rows } = peer.screen, shown = peer.screen.shown = shownKeys(message.keys);
			for (const key of new Set([...shown, ...before])) {
				const session = latest.get(key);
				if (!session || shown.has(key) === before.has(key)) continue;
				rows.delete(key);
				peer.delivery?.push({ type: "session", session: shown.has(key) ? session : sessionRow(session) });
			}
			return;
		}
		if (message.type === "events_ack") { peer.events.acknowledge(message.sequence); peer.delivery?.resume(); return; }
		if (message.type !== "request" || !validId(message.id) || peer.pending >= 32) throw new Error("Invalid remote request.");
		const request = object(message.request);
		if ((request.method !== "GET" && request.method !== "POST") || typeof request.path !== "string" || request.path.length > 5000 ||
			!request.path.startsWith("/api/") || Buffer.byteLength(JSON.stringify(request)) > 1_100_000) throw new Error("Invalid remote request.");
		peer.pending++;
		try {
			const response = await this.options.request({ id: device.id, authorized: () => peer.ready && this.valid(peer), local: !!peer.local }, {
				method: request.method, path: request.path, ...(request.body === undefined ? {} : { body: object(request.body) }),
			});
			if (this.valid(peer)) await peer.channel!.send({ type: "response", id: message.id, response } satisfies RemotePayload);
		} finally { peer.pending--; }
	}
	private drop(id: string, notify = false, code = 4001): void {
		const peer = this.peers.get(id);
		if (!peer) return;
		this.peers.delete(id); clearTimeout(peer.timer); peer.delivery?.close(); peer.handshake?.close(); peer.channel?.close(); peer.remoteDesktop?.notifyClose(); peer.unwatch?.();
		if (peer.local) { if (peer.local.readyState === WebSocket.OPEN || peer.local.readyState === WebSocket.CONNECTING) peer.local.close(code); return; }
		if (notify && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: peer.purpose === "party" ? "party-close" : "close", peer: id, code }));
	}
	close(): void {
		this.stopped = true; clearTimeout(this.timer); clearTimeout(this.heartbeat); clearInterval(this.refresh); clearInterval(this.expiry);
		// Direct browsers would keep the host's HTTP server open until they answered a close.
		for (const peer of this.peers.values()) peer.local?.terminate();
		for (const id of this.peers.keys()) this.drop(id);
		this.socket?.terminate(); this.agent.destroy();
	}
}
