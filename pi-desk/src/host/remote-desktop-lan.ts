import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createConnection, createServer, isIPv4, type Server, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { WebSocket, WebSocketServer } from "ws";

/** Preferred LAN port for direct encrypted remote desktop bridges (falls back to an ephemeral port if busy). */
export const REMOTE_DESKTOP_LAN_PORT = 8915;
const HANDSHAKE_LEN = 64; // 32B nonce + 32B HMAC-SHA256
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_BRIDGES = 4;
const BRIDGE_IDLE_MS = 15_000;

export interface RemoteDesktopSink {
	readonly bufferedAmount: number;
	send(frame: Uint8Array): void;
	onFrame(handler: (frame: Uint8Array) => void): void;
	onClose(handler: () => void): void;
	close(): void;
}

export interface LanBridgeOffer {
	bridgeId: string;
	wsToken: string;
	addresses: string[];
	port: number;
	key: string;
}

/** True only for RFC1918 / CGNAT private LAN IPv4 addresses (prevents abuse as a public/loopback scanner). */
export function isPrivateLanIPv4(ip: string): boolean {
	if (!isIPv4(ip)) return false;
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
	const [a, b] = parts as [number, number, number, number];
	if (a === 10) return true;
	if (a === 192 && b === 168) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
	return false;
}

/** Collects local private IPv4 addresses ordered with physical LAN interfaces first. */
export function localLanAddresses(): string[] {
	const ifaces = networkInterfaces();
	const primary: string[] = [];
	const secondary: string[] = [];
	const virtualRe = /^(lo|docker|br-|veth|virbr|cni|flannel|kube|podman|tun|tap|zt|wg|tailscale)/i;
	for (const [name, entries] of Object.entries(ifaces)) {
		if (!entries) continue;
		const isVirtual = virtualRe.test(name);
		for (const entry of entries) {
			if (entry.family !== "IPv4" || entry.internal) continue;
			if (!isPrivateLanIPv4(entry.address)) continue;
			if (isVirtual) secondary.push(entry.address);
			else primary.push(entry.address);
		}
	}
	return [...new Set([...primary, ...secondary])];
}

function makeNonce(counter: bigint): Buffer {
	const iv = Buffer.alloc(12);
	iv.writeBigUInt64BE(counter, 4);
	return iv;
}

function deriveKeys(secret: Buffer, bridgeNonce: Buffer, hostNonce: Buffer): { b2h: Buffer; h2b: Buffer } {
	const salt = Buffer.concat([bridgeNonce, hostNonce]);
	const b2h = Buffer.from(hkdfSync("sha256", secret, salt, Buffer.from("pi-desk-rd-b2h"), 32));
	const h2b = Buffer.from(hkdfSync("sha256", secret, salt, Buffer.from("pi-desk-rd-h2b"), 32));
	return { b2h, h2b };
}

function handshakeMac(secret: Buffer, role: "bridge" | "host", nonce: Buffer): Buffer {
	return createHmac("sha256", secret).update(role).update(nonce).digest();
}

/**
 * Authenticated, AES-256-GCM encrypted binary frame stream over a raw TCP socket.
 * Handshake: both ends send [32B random nonce][32B HMAC-SHA256(key, role || nonce)],
 * then derive directional AES-256-GCM keys with HKDF-SHA256.
 * Each frame: [4B u32be plaintextLen][16B GCM tag][ciphertext].
 */
export class LanCryptoStream implements RemoteDesktopSink {
	private socket: Socket;
	private role: "bridge" | "host";
	private secret: Buffer;
	private localNonce: Buffer;
	private sendKey?: Buffer;
	private recvKey?: Buffer;
	private sendSeq = 0n;
	private recvSeq = 0n;
	private ready = false;
	private closed = false;
	private rxBuf: Buffer = Buffer.alloc(0);
	private frameHandler?: (frame: Uint8Array) => void;
	private closeHandlers = new Set<() => void>();
	private readyResolve?: () => void;
	private readyReject?: (err: Error) => void;
	private handshakeTimer?: ReturnType<typeof setTimeout>;

	readonly readyPromise: Promise<void>;

	constructor(socket: Socket, role: "bridge" | "host", secret: Buffer, handshakeTimeoutMs = 4_000) {
		this.socket = socket;
		this.role = role;
		this.secret = secret;
		this.localNonce = randomBytes(32);
		socket.setNoDelay(true);
		socket.setKeepAlive(true, 10_000);

		this.readyPromise = new Promise<void>((resolve, reject) => {
			this.readyResolve = resolve;
			this.readyReject = reject;
		});

		this.handshakeTimer = setTimeout(() => {
			if (!this.ready) this.fail(new Error("LAN remote desktop handshake timed out."));
		}, handshakeTimeoutMs);
		this.handshakeTimer.unref();

		socket.on("data", chunk => this.onData(chunk));
		socket.on("error", () => this.fail(new Error("LAN remote desktop socket error.")));
		socket.on("close", () => this.fail(new Error("LAN remote desktop socket closed.")));

		const hello = Buffer.concat([this.localNonce, handshakeMac(this.secret, this.role, this.localNonce)]);
		try { socket.write(hello); } catch { this.fail(new Error("Failed to send handshake.")); }
	}

	get bufferedAmount(): number {
		return this.socket.writableLength;
	}

	onFrame(handler: (frame: Uint8Array) => void): void {
		this.frameHandler = handler;
	}

	onClose(handler: () => void): void {
		if (this.closed) { handler(); return; }
		this.closeHandlers.add(handler);
	}

	send(frame: Uint8Array): void {
		if (this.closed || !this.ready || !this.sendKey) return;
		if (frame.byteLength > MAX_FRAME_BYTES) return;
		const seq = this.sendSeq++;
		const iv = makeNonce(seq);
		const cipher = createCipheriv("aes-256-gcm", this.sendKey, iv);
		const header = Buffer.alloc(4);
		header.writeUInt32BE(frame.byteLength, 0);
		cipher.setAAD(header);
		const ct = Buffer.concat([cipher.update(frame), cipher.final()]);
		const tag = cipher.getAuthTag();
		try {
			this.socket.write(Buffer.concat([header, tag, ct]));
		} catch {
			this.close();
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.handshakeTimer);
		this.readyReject?.(new Error("LAN remote desktop stream closed."));
		this.readyReject = undefined;
		this.readyResolve = undefined;
		try { this.socket.destroy(); } catch { /* ignore */ }
		for (const fn of this.closeHandlers) {
			try { fn(); } catch { /* ignore */ }
		}
		this.closeHandlers.clear();
	}

	private fail(err: Error): void {
		if (!this.ready && this.readyReject) {
			const reject = this.readyReject;
			this.readyReject = undefined;
			this.readyResolve = undefined;
			reject(err);
		}
		this.close();
	}

	private onData(chunk: Buffer): void {
		if (this.closed) return;
		this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);

		if (!this.ready) {
			if (this.rxBuf.length < HANDSHAKE_LEN) return;
			const peerNonce = this.rxBuf.subarray(0, 32);
			const peerMac = this.rxBuf.subarray(32, 64);
			this.rxBuf = this.rxBuf.subarray(HANDSHAKE_LEN);

			const peerRole = this.role === "bridge" ? "host" : "bridge";
			const expected = handshakeMac(this.secret, peerRole, peerNonce);
			if (!timingSafeEqual(peerMac, expected)) {
				this.fail(new Error("LAN remote desktop authentication failed."));
				return;
			}
			const bridgeNonce = this.role === "bridge" ? this.localNonce : peerNonce;
			const hostNonce = this.role === "host" ? this.localNonce : peerNonce;
			const keys = deriveKeys(this.secret, bridgeNonce, hostNonce);
			this.sendKey = this.role === "bridge" ? keys.b2h : keys.h2b;
			this.recvKey = this.role === "bridge" ? keys.h2b : keys.b2h;
			this.ready = true;
			clearTimeout(this.handshakeTimer);
			this.readyResolve?.();
			this.readyResolve = undefined;
			this.readyReject = undefined;
		}

		while (this.ready && !this.closed && this.rxBuf.length >= 20) {
			const plainLen = this.rxBuf.readUInt32BE(0);
			if (plainLen > MAX_FRAME_BYTES) {
				this.fail(new Error("LAN remote desktop frame exceeds maximum size."));
				return;
			}
			const total = 4 + 16 + plainLen;
			if (this.rxBuf.length < total) return;

			const header = this.rxBuf.subarray(0, 4);
			const tag = this.rxBuf.subarray(4, 20);
			const ct = this.rxBuf.subarray(20, total);
			this.rxBuf = this.rxBuf.subarray(total);

			try {
				const seq = this.recvSeq++;
				const iv = makeNonce(seq);
				const decipher = createDecipheriv("aes-256-gcm", this.recvKey!, iv);
				decipher.setAAD(header);
				decipher.setAuthTag(tag);
				const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
				this.frameHandler?.(plain);
			} catch {
				this.fail(new Error("LAN remote desktop frame authentication failed."));
				return;
			}
		}
	}
}

/**
 * Dial a viewer's local Desk host LAN bridge from the Windows remote-desktop host.
 * Races outbound TCP connections across the advertised LAN IPs and authenticates with AES-256-GCM.
 */
export async function dialLanBridge(addresses: string[], port: number, keyBase64: string, timeoutMs = 2_000): Promise<LanCryptoStream> {
	if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid LAN bridge port.");
	const key = Buffer.from(keyBase64, "base64");
	if (key.length !== 32) throw new Error("Invalid LAN bridge key.");
	const candidates = [...new Set(addresses)].filter(isPrivateLanIPv4).slice(0, 6);
	if (candidates.length === 0) throw new Error("No valid private LAN addresses provided.");

	const socket = await new Promise<Socket>((resolve, reject) => {
		const sockets: Socket[] = [];
		let settled = false;
		let remaining = candidates.length;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			for (const s of sockets) s.destroy();
			reject(new Error("Timed out connecting to LAN bridge."));
		}, timeoutMs);
		timer.unref();

		for (const ip of candidates) {
			const s = createConnection({ host: ip, port });
			sockets.push(s);
			s.once("connect", () => {
				if (settled) { s.destroy(); return; }
				settled = true;
				clearTimeout(timer);
				for (const other of sockets) if (other !== s) other.destroy();
				resolve(s);
			});
			const onFail = () => {
				s.destroy();
				if (settled) return;
				if (--remaining <= 0) {
					settled = true;
					clearTimeout(timer);
					reject(new Error("Could not reach LAN bridge on any address."));
				}
			};
			s.once("error", onFail);
		}
	});

	const stream = new LanCryptoStream(socket, "host", key, timeoutMs);
	await stream.readyPromise;
	return stream;
}

interface BridgeEntry {
	id: string;
	wsToken: string;
	key: Buffer;
	server: Server;
	ws?: WebSocket;
	lan?: LanCryptoStream;
	toLanQueue: Uint8Array[];
	toWsQueue: Uint8Array[];
	idleTimer: ReturnType<typeof setTimeout>;
	closed: boolean;
}

/**
 * Runs on the viewer's local Desk host (e.g. Linux desktop).
 * Opens a one-shot encrypted TCP listener on 0.0.0.0:0 so the Windows PC can connect outbound
 * on the local LAN (zero Windows Firewall admin rules needed), and bridges it to a loopback WebSocket
 * for the browser viewer tab.
 */
export class RemoteDesktopBridge {
	private bridges = new Map<string, BridgeEntry>();
	private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
	private allowedOrigins: () => Set<string>;

	constructor(allowedOrigins: () => Set<string>) {
		this.allowedOrigins = allowedOrigins;
	}

	async createBridge(preferredPort = REMOTE_DESKTOP_LAN_PORT): Promise<LanBridgeOffer> {
		if (this.bridges.size >= MAX_BRIDGES) {
			// Evict oldest bridge if cap reached
			const oldest = this.bridges.keys().next().value;
			if (oldest) this.closeBridge(oldest);
		}
		const addresses = localLanAddresses();
		if (addresses.length === 0) throw new Error("No local LAN IPv4 address available for direct bridge.");

		const id = randomUUID();
		const wsToken = randomBytes(24).toString("base64url");
		const key = randomBytes(32);

		const listenPort = (port: number) => new Promise<Server>((resolve, reject) => {
			const s = createServer();
			s.once("error", err => { s.close(); reject(err); });
			s.listen(port, "0.0.0.0", () => {
				s.removeAllListeners("error");
				resolve(s);
			});
		});
		let server: Server;
		try {
			server = await listenPort(preferredPort);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (preferredPort !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
				server = await listenPort(0);
			} else {
				throw error;
			}
		}
		const addr = server.address();
		if (!addr || typeof addr === "string") {
			server.close();
			throw new Error("Could not determine LAN bridge port.");
		}

		const entry: BridgeEntry = {
			id,
			wsToken,
			key,
			server,
			toLanQueue: [],
			toWsQueue: [],
			idleTimer: setTimeout(() => {
				if (!entry.ws || !entry.lan) this.closeBridge(id);
			}, BRIDGE_IDLE_MS),
			closed: false,
		};
		entry.idleTimer.unref();
		this.bridges.set(id, entry);

		server.on("connection", socket => {
			if (entry.closed || entry.lan) {
				socket.destroy();
				return;
			}
			const stream = new LanCryptoStream(socket, "bridge", entry.key, 4_000);
			entry.lan = stream;
			// Stop accepting additional TCP connections once one arrives.
			try { server.close(); } catch { /* ignore */ }

			stream.onFrame(frame => {
				if (entry.closed) return;
				if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
					if (entry.ws.bufferedAmount < 4 * 1024 * 1024) {
						entry.ws.send(frame, { binary: true });
					}
				} else if (entry.toWsQueue.length < 32) {
					entry.toWsQueue.push(frame);
				}
			});
			stream.onClose(() => this.closeBridge(id));

			void stream.readyPromise.then(() => {
				if (entry.closed) return;
				if (entry.ws) clearTimeout(entry.idleTimer);
				while (entry.toLanQueue.length > 0) {
					const next = entry.toLanQueue.shift()!;
					stream.send(next);
				}
			}).catch(() => this.closeBridge(id));
		});

		server.on("error", () => this.closeBridge(id));

		return {
			bridgeId: id,
			wsToken,
			addresses,
			port: addr.port,
			key: key.toString("base64"),
		};
	}

	upgrade(request: IncomingMessage, socket: Socket, head: Buffer): boolean {
		const rawUrl = request.url ?? "";
		if (!rawUrl.startsWith("/rd-bridge?")) return false;
		const url = new URL(rawUrl, "http://127.0.0.1");
		if (url.pathname !== "/rd-bridge") return false;

		const origin = request.headers.origin;
		if (origin) {
			const allowed = this.allowedOrigins();
			const ok = allowed.has(origin) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
			if (!ok) {
				socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
				socket.destroy();
				return true;
			}
		}

		const id = url.searchParams.get("id") ?? "";
		const token = url.searchParams.get("token") ?? "";
		const entry = this.bridges.get(id);
		if (!entry || entry.closed || entry.ws) {
			socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
			socket.destroy();
			return true;
		}
		const a = Buffer.from(entry.wsToken);
		const b = Buffer.from(token);
		if (a.length !== b.length || !timingSafeEqual(a, b)) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return true;
		}

		this.wss.handleUpgrade(request, socket, head, ws => {
			if (entry.closed) { ws.close(); return; }
			entry.ws = ws;
			if (entry.lan) clearTimeout(entry.idleTimer);
			while (entry.toWsQueue.length > 0) {
				const next = entry.toWsQueue.shift()!;
				if (ws.readyState === WebSocket.OPEN) ws.send(next, { binary: true });
			}
			ws.on("message", (data, isBinary) => {
				if (!isBinary || entry.closed) return;
				const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
				if (entry.lan) entry.lan.send(buf);
				else if (entry.toLanQueue.length < 32) entry.toLanQueue.push(buf);
			});
			ws.on("close", () => this.closeBridge(id));
			ws.on("error", () => this.closeBridge(id));
		});
		return true;
	}

	private closeBridge(id: string): void {
		const entry = this.bridges.get(id);
		if (!entry || entry.closed) return;
		entry.closed = true;
		this.bridges.delete(id);
		clearTimeout(entry.idleTimer);
		try { entry.server.close(); } catch { /* ignore */ }
		try { entry.lan?.close(); } catch { /* ignore */ }
		if (entry.ws) {
			try { entry.ws.terminate(); } catch { /* ignore */ }
		}
	}

	close(): void {
		for (const id of [...this.bridges.keys()]) this.closeBridge(id);
		try { this.wss.close(); } catch { /* ignore */ }
	}
}
