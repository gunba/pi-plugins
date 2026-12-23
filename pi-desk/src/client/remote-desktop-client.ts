import { ClientHandshake } from "../shared/account-channel.ts";
import { membershipDeadline } from "../shared/membership.ts";
import {
	RD,
	decodeJsonFrame,
	decodeTextFrame,
	decodeU32Frame,
	encodeJsonFrame,
	encodeKey,
	encodeMouse,
	encodeTextFrame,
	encodeU32Frame,
	parseCursorFrame,
	parseH264Frame,
	parsePngFrame,
	type KeyInput,
	type MouseInput,
	type ParsedCursorFrame,
	type ParsedH264Frame,
	type ParsedPngFrame,
	type RemoteDesktopConfig,
	type RemoteDesktopInfo,
	type RemoteDesktopStatus,
} from "../shared/remote-desktop.ts";
import { socketUrl, type RemotePayload } from "../shared/relay-protocol.ts";
import { API_VERSION } from "../shared/release.ts";
import { MAX_WIRE, SecureChannel, base64 } from "../shared/secure-channel.ts";
import { api, waitForRemoteDesktopReady, type RemoteDesktopContext } from "./connection.ts";

export interface RemoteDesktopCallbacks {
	onPhase(phase: "connecting-lan" | "connecting-relay" | "connected" | "disconnected", detail?: string): void;
	onInfo(info: RemoteDesktopInfo): void;
	onH264(frame: ParsedH264Frame): void;
	onPng(frame: ParsedPngFrame): void;
	onCursor(cursor: ParsedCursorFrame): void;
	onClipboard(text: string): void;
	onStatus(status: RemoteDesktopStatus): void;
	onRtt(ms: number): void;
}

function decodeBase64Bytes(input: string): Uint8Array {
	const bin = atob(input);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

interface ActiveTransport {
	route: "lan" | "relay";
	send(frame: Uint8Array): void;
	close(): void;
}

interface LanBridgeOffer {
	bridgeId: string;
	wsToken: string;
	addresses: string[];
	port: number;
	key: string;
}

export class RemoteDesktopClient {
	private computerId: string;
	private callbacks: RemoteDesktopCallbacks;
	private transport?: ActiveTransport;
	private closed = false;
	private pingTimer?: ReturnType<typeof setInterval>;
	private pendingPings = new Map<number, number>();
	private pingSeq = 1;

	constructor(computerId: string, callbacks: RemoteDesktopCallbacks) {
		this.computerId = computerId;
		this.callbacks = callbacks;
	}

	async connect(): Promise<void> {
		this.closeTransport();
		if (this.closed) return;

		const ctx = await waitForRemoteDesktopReady(this.computerId);
		if (!ctx) {
			this.callbacks.onPhase("disconnected", "Computer is not found in this workspace.");
			return;
		}

		// 1. Try direct encrypted LAN bridge through local Desk host if available.
		if (ctx.localBridge && ctx.localBridge.computerId !== this.computerId) {
			this.callbacks.onPhase("connecting-lan", "Trying direct LAN connection…");
			try {
				const transport = await this.connectViaLan(ctx.localBridge);
				if (this.closed) { transport.close(); return; }
				this.setTransport(transport);
				return;
			} catch {
				if (this.closed) return;
				// Fall through to Sydney relay seamlessly.
			}
		}

		// 2. Fallback: dedicated encrypted SecureChannel WebSocket over Sydney relay.
		if (ctx.account && ctx.targetHost) {
			this.callbacks.onPhase("connecting-relay", "Connecting via relay…");
			try {
				const transport = await this.connectViaRelay(ctx.account, ctx.targetHost);
				if (this.closed) { transport.close(); return; }
				this.setTransport(transport);
				return;
			} catch (error) {
				if (this.closed) return;
				this.callbacks.onPhase("disconnected", error instanceof Error ? error.message : String(error));
				return;
			}
		}

		this.callbacks.onPhase("disconnected", "Could not establish a remote desktop transport.");
	}

	sendMouse(input: MouseInput): void {
		this.transport?.send(encodeMouse(input));
	}

	sendKey(input: KeyInput): void {
		this.transport?.send(encodeKey(input));
	}

	sendClipboard(text: string): void {
		this.transport?.send(encodeTextFrame(RD.CLIPBOARD_SET, text));
	}

	sendConfig(config: RemoteDesktopConfig): void {
		this.transport?.send(encodeJsonFrame(RD.CONFIG, config));
	}

	sendCommand(action: string, value?: unknown): void {
		this.transport?.send(encodeJsonFrame(RD.COMMAND, value === undefined ? { action } : { action, value }));
	}

	sendAck(seq: number): void {
		this.transport?.send(encodeU32Frame(RD.ACK, seq));
	}

	close(): void {
		this.closed = true;
		this.closeTransport();
	}

	private setTransport(transport: ActiveTransport): void {
		this.transport = transport;
		this.callbacks.onPhase("connected", transport.route === "lan" ? "Direct LAN" : "Relay");
		this.startPingLoop();
		this.sendCommand("refresh-monitors");
		this.sendCommand("keyframe");
	}

	private closeTransport(): void {
		clearInterval(this.pingTimer);
		this.pingTimer = undefined;
		this.pendingPings.clear();
		const t = this.transport;
		this.transport = undefined;
		t?.close();
	}

	private startPingLoop(): void {
		clearInterval(this.pingTimer);
		const sendPing = () => {
			if (!this.transport || this.closed) return;
			const id = (this.pingSeq++) >>> 0;
			this.pendingPings.set(id, performance.now());
			if (this.pendingPings.size > 16) {
				const oldest = this.pendingPings.keys().next().value;
				if (oldest !== undefined) this.pendingPings.delete(oldest);
			}
			this.transport.send(encodeU32Frame(RD.PING, id));
		};
		sendPing();
		this.pingTimer = setInterval(sendPing, 2_000);
	}

	private handleIncoming(frame: Uint8Array): void {
		if (this.closed || frame.length === 0) return;
		const type = frame[0];
		switch (type) {
			case RD.INFO: {
				try { this.callbacks.onInfo(decodeJsonFrame<RemoteDesktopInfo>(frame)); } catch { /* ignore */ }
				break;
			}
			case RD.H264: {
				const parsed = parseH264Frame(frame);
				if (parsed) this.callbacks.onH264(parsed);
				break;
			}
			case RD.PNG: {
				const parsed = parsePngFrame(frame);
				if (parsed) this.callbacks.onPng(parsed);
				break;
			}
			case RD.CURSOR: {
				const parsed = parseCursorFrame(frame);
				if (parsed) this.callbacks.onCursor(parsed);
				break;
			}
			case RD.CLIPBOARD: {
				this.callbacks.onClipboard(decodeTextFrame(frame));
				break;
			}
			case RD.STATUS: {
				try { this.callbacks.onStatus(decodeJsonFrame<RemoteDesktopStatus>(frame)); } catch { /* ignore */ }
				break;
			}
			case RD.PONG: {
				const id = decodeU32Frame(frame);
				if (id !== undefined) {
					const sentAt = this.pendingPings.get(id);
					if (sentAt !== undefined) {
						this.pendingPings.delete(id);
						this.callbacks.onRtt(Math.max(0, Math.round(performance.now() - sentAt)));
					}
				}
				break;
			}
		}
	}

	private async connectViaLan(localBridge: { computerId?: string; wsBase: string }): Promise<ActiveTransport> {
		const offer = await api<LanBridgeOffer>("/remote-desktop/bridge", {}, localBridge.computerId);
		const wsUrl = `${localBridge.wsBase}/rd-bridge?id=${encodeURIComponent(offer.bridgeId)}&token=${encodeURIComponent(offer.wsToken)}`;
		const ws = new WebSocket(wsUrl);
		ws.binaryType = "arraybuffer";

		const earlyFrames: Uint8Array[] = [];
		let attached = false;
		ws.onmessage = event => {
			if (!(event.data instanceof ArrayBuffer)) return;
			const bytes = new Uint8Array(event.data);
			if (attached) this.handleIncoming(bytes);
			else earlyFrames.push(bytes);
		};

		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => { ws.close(); reject(new Error("Local bridge socket timed out.")); }, 2_000);
			ws.onopen = () => { clearTimeout(timer); resolve(); };
			ws.onerror = () => { clearTimeout(timer); reject(new Error("Local bridge socket failed.")); };
		});

		try {
			await Promise.race([
				api("/remote-desktop/connect-lan", { addresses: offer.addresses, port: offer.port, key: offer.key }, this.computerId),
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Direct LAN dial timed out.")), 3_000)),
			]);
		} catch (error) {
			ws.close();
			throw error;
		}

		ws.onclose = () => {
			if (this.transport?.route === "lan" && !this.closed) {
				this.closeTransport();
				this.callbacks.onPhase("disconnected", "Direct LAN connection closed.");
			}
		};
		ws.onerror = () => {
			try { ws.close(); } catch { /* ignore */ }
		};

		// Replay frames that arrived over the 1-3 ms LAN bridge before connect-lan's relay HTTP response returned.
		attached = true;
		for (const frame of earlyFrames) {
			if (this.closed) break;
			this.handleIncoming(frame);
		}

		return {
			route: "lan",
			send: frame => {
				if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 4 * 1024 * 1024) {
					ws.send(frame);
				}
			},
			close: () => {
				ws.onclose = null;
				ws.onmessage = null;
				try { ws.close(); } catch { /* ignore */ }
			},
		};
	}

	private async connectViaRelay(
		account: NonNullable<RemoteDesktopContext["account"]>,
		host: NonNullable<RemoteDesktopContext["targetHost"]>,
	): Promise<ActiveTransport> {
		const verifier = account.verifier();
		const started = performance.now();
		const lease = await account.lease([host]);
		let leaseUntil = membershipDeadline(lease, started, host.id);
		if (leaseUntil <= performance.now()) throw new Error("Workspace authorization expired.");

		const handshake = await ClientHandshake.create(host.id, account, verifier);
		const socket = new WebSocket(socketUrl(account.config.relayOrigin, "/connect", host.id));

		let channel: SecureChannel | undefined;
		let peerExpires = 0;
		let ownId = "";
		let ownThumbprint = "";
		let ownExpires = 0;
		let sentCredential = handshake.offer.credential;
		let refreshTimer: ReturnType<typeof setInterval> | undefined;
		let closedLocal = false;

		const cleanup = (notify: boolean, reason?: string) => {
			if (closedLocal) return;
			closedLocal = true;
			clearInterval(refreshTimer);
			handshake.close();
			channel?.close();
			try { socket.close(); } catch { /* ignore */ }
			if (notify && !this.closed) {
				this.closeTransport();
				this.callbacks.onPhase("disconnected", reason ?? "Relay connection closed.");
			}
		};

		await new Promise<void>((resolve, reject) => {
			let settled = false;
			let processing = Promise.resolve();
			const deadline = setTimeout(() => {
				if (!settled) { settled = true; cleanup(false); reject(new Error("Relay handshake timed out.")); }
			}, 20_000);

			const fail = (err: Error) => {
				clearTimeout(deadline);
				if (!settled) { settled = true; cleanup(false); reject(err); }
				else cleanup(true, err.message);
			};

			socket.onopen = () => {
				if (closedLocal) { socket.close(); return; }
				socket.send(JSON.stringify(handshake.offer));
			};

			socket.onerror = () => fail(new Error("Relay WebSocket error."));
			socket.onclose = () => {
				if (!settled) fail(new Error("Relay closed during handshake."));
				else cleanup(true, "Relay connection closed.");
			};

			socket.onmessage = event => {
				if (closedLocal) return;
				if (typeof event.data !== "string" || event.data.length > MAX_WIRE) { fail(new Error("Invalid relay frame.")); return; }
				if (channel) { channel.receive(event.data); return; }
				processing = processing.then(async () => {
					if (closedLocal || channel) return;
					const msg = JSON.parse(event.data);
					if (msg.type === "upgrade-required") { fail(new Error("Computer needs a Desk update for remote desktop.")); return; }
					const session = await handshake.finish(msg, {
						output: wire => {
							if (closedLocal || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 4 * 1024 * 1024) {
								throw new Error("Relay capacity unavailable.");
							}
							socket.send(wire);
						},
						input: raw => {
							if (closedLocal || !raw || typeof raw !== "object") return;
							const payload = raw as RemotePayload;
							if (payload.type === "ready") {
								clearTimeout(deadline);
								if (!settled) { settled = true; resolve(); }
								return;
							}
							if (payload.type === "upgrade-required") {
								fail(new Error("Computer needs a Desk update for remote desktop."));
								return;
							}
							if (payload.type === "authorize") {
								void verifier.verify(payload.credential, "host", host.id).then(cred => {
									if (cred.thumbprint !== host.thumbprint) throw new Error("Computer identity changed.");
									peerExpires = cred.expires;
								}).catch(() => fail(new Error("Host authorization expired.")));
								return;
							}
							if (payload.type === "rd" && typeof payload.d === "string") {
								this.handleIncoming(decodeBase64Bytes(payload.d));
							}
						},
						failed: () => fail(new Error("Encrypted relay channel rejected.")),
					});
					if (closedLocal) { session.channel.close(); return; }
					channel = session.channel;
					peerExpires = session.peer.expires;
					ownId = session.own.id;
					ownThumbprint = session.own.thumbprint;
					ownExpires = session.own.expires;
					await channel.send({ type: "hello", api: API_VERSION, features: ["remote-desktop"] } satisfies RemotePayload);
				}).catch(err => fail(err instanceof Error ? err : new Error(String(err))));
			};
		});

		// Renew membership lease & device credential every 20 s so long sessions stay open.
		refreshTimer = setInterval(() => {
			if (closedLocal || !channel || socket.readyState !== WebSocket.OPEN) return;
			const start = performance.now();
			void account.lease([host]).then(async nextLease => {
				leaseUntil = membershipDeadline(nextLease, start, host.id);
				const token = await account.certificate();
				if (closedLocal || !channel || !ownId) return;
				if (token !== sentCredential) {
					const own = await verifier.verify(token, "browser", ownId);
					if (own.thumbprint !== ownThumbprint) throw new Error("Browser identity changed.");
					if (closedLocal || !channel) return;
					await channel.send({ type: "authorize", credential: token } satisfies RemotePayload);
					sentCredential = token;
					ownExpires = own.expires;
				}
			}).catch(() => {
				if (performance.now() >= leaseUntil || ownExpires * 1000 <= Date.now() || peerExpires * 1000 <= Date.now()) {
					cleanup(true, "Workspace session authorization expired.");
				}
			});
		}, 20_000);

		return {
			route: "relay",
			send: frame => {
				if (closedLocal || !channel || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 2 * 1024 * 1024) return;
				void channel.send({ type: "rd", d: base64(frame) } satisfies RemotePayload).catch(() => cleanup(true, "Relay send failed."));
			},
			close: () => cleanup(false),
		};
	}
}
