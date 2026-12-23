import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	RD,
	decodeJsonFrame,
	decodeKey,
	decodeMouse,
	decodeTextFrame,
	decodeU32Frame,
	encodeJsonFrame,
	encodeTextFrame,
	encodeU32Frame,
	type MonitorInfo,
	type RemoteDesktopConfig,
	type RemoteDesktopHostState,
	type RemoteDesktopInfo,
	type RemoteDesktopStatus,
} from "../shared/remote-desktop.ts";
import {
	WORKER_TAG_FRAME,
	WORKER_TAG_JSON,
	WorkerPacketReader,
	encodeWorkerJson,
	type EncoderMode,
	type WorkerCommand,
	type WorkerEvent,
} from "./remote-desktop-ipc.ts";
import { dialLanBridge, type RemoteDesktopSink } from "./remote-desktop-lan.ts";

export interface RemoteDesktopAddon {
	listMonitors(): MonitorInfo[];
	setPowerPolicy(keepAwake: boolean, preventLock: boolean): void;
	startSession(
		options: { monitor?: number; maxFps?: number; bitrateKbps?: number; crispStill?: boolean; encoderMode?: EncoderMode },
		onFrame: (frame: Buffer) => void,
	): boolean;
	updateSession(options: {
		monitor?: number;
		maxFps?: number;
		bitrateKbps?: number;
		crispStill?: boolean;
		paused?: boolean;
		requestKeyframe?: boolean;
	}): void;
	stopSession(): void;
	injectMouse(monitor: number, kind: number, button: number, x: number, y: number, wheelX: number, wheelY: number): void;
	injectKey(down: boolean, scancode: number, extended: boolean, vk: number): void;
	releaseAllKeys(): void;
	setClipboard(text: string): boolean;
	getClipboard(): string | undefined;
	getEncoderName(): string;
}

export interface RemoteDesktopHostOptions {
	addon?: RemoteDesktopAddon;
	workerPath?: string;
	useWorker?: boolean;
	respawnDelayMs?: number;
}

interface PersistedSettings {
	keepAwake: boolean;
	preventLock: boolean;
}

interface ViewerSession {
	id: number;
	sink: RemoteDesktopSink;
	route: "lan" | "relay";
	monitor: number;
	maxFps: number;
	bitrateKbps: number;
	crispStill: boolean;
	preventLock: boolean;
	inFlight: number;
	lastSentSeq: number;
	lastAckSeq: number;
	needsKeyframe: boolean;
	paused: boolean;
	receivedClipboard: boolean;
}

interface WorkerProcess {
	child: ChildProcess;
	stopping: boolean;
	stderr: string;
}

function loadNativeAddon(): { addon?: RemoteDesktopAddon; error?: string } {
	if (process.platform !== "win32" || process.arch !== "x64") return {};
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(here, "remote-desktop-win32-x64.node"),
		join(here, "..", "..", "dist", "host", "remote-desktop-win32-x64.node"),
	];
	const found = candidates.find(p => existsSync(p));
	if (!found) return { error: "Native remote desktop module is not installed in this runtime." };
	try {
		const req = createRequire(import.meta.url);
		return { addon: req(found) as RemoteDesktopAddon };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function resolveWorkerPath(): string | undefined {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(here, "remote-desktop-worker.js"),
		join(here, "..", "..", "dist", "host", "remote-desktop-worker.js"),
		join(here, "remote-desktop-worker.ts"),
	];
	return candidates.find(p => existsSync(p));
}

function isAddon(value: RemoteDesktopAddon | RemoteDesktopHostOptions | undefined): value is RemoteDesktopAddon {
	return Boolean(value && typeof (value as RemoteDesktopAddon).startSession === "function");
}

export class RemoteDesktopHost {
	private settingsFile: string;
	private onChange: () => void;
	private addon?: RemoteDesktopAddon;
	private workerPath?: string;
	private useWorker = false;
	private respawnDelayMs = 150;
	private loadError?: string;
	private keepAwake = false;
	private preventLock = false;
	private viewers = new Map<number, ViewerSession>();
	private nextViewerId = 1;
	private activeMonitor = 0;
	private capturing = false;
	private capturePaused = false;
	private closed = false;
	private worker?: WorkerProcess;
	private respawnTimer?: ReturnType<typeof setTimeout>;
	private encoderMode: EncoderMode = "auto";
	private cachedMonitors: MonitorInfo[] = [];
	private cachedEncoder = "none";

	constructor(directory: string, onChange: () => void, injected?: RemoteDesktopAddon | RemoteDesktopHostOptions) {
		this.settingsFile = join(directory, "remote-desktop.json");
		this.onChange = onChange;
		if (isAddon(injected)) {
			this.addon = injected;
			this.useWorker = false;
		} else if (injected) {
			this.addon = injected.addon;
			this.workerPath = injected.workerPath ?? resolveWorkerPath();
			this.useWorker = injected.useWorker ?? Boolean(this.workerPath);
			if (injected.respawnDelayMs !== undefined) this.respawnDelayMs = injected.respawnDelayMs;
		} else {
			const loaded = loadNativeAddon();
			this.addon = loaded.addon;
			this.loadError = loaded.error;
			this.workerPath = resolveWorkerPath();
			this.useWorker = Boolean(this.addon && this.workerPath);
		}
		this.loadSettings();
		this.applyPowerPolicy();
	}

	private get available(): boolean {
		return Boolean(this.addon || (this.useWorker && this.workerPath));
	}

	get view(): RemoteDesktopHostState {
		return {
			available: this.available,
			keepAwake: this.keepAwake,
			preventLock: this.preventLock,
			viewing: this.viewers.size,
			...(this.loadError ? { error: this.loadError } : {}),
		};
	}

	setPower(options: { keepAwake?: boolean; preventLock?: boolean }): RemoteDesktopHostState {
		if (!this.available) throw new Error(this.loadError ?? "Remote desktop is only available on Windows hosts.");
		if (typeof options.keepAwake === "boolean") this.keepAwake = options.keepAwake;
		if (typeof options.preventLock === "boolean") this.preventLock = options.preventLock;
		this.saveSettings();
		this.applyPowerPolicy();
		this.broadcastStatus();
		this.onChange();
		return this.view;
	}

	async connectLan(options: { addresses: string[]; port: number; key: string }): Promise<{ connected: true; route: "lan" }> {
		if (!this.available) throw new Error(this.loadError ?? "Remote desktop is not available on this computer.");
		const stream = await dialLanBridge(options.addresses, options.port, options.key, 2_000);
		this.attachViewer(stream, "lan");
		return { connected: true, route: "lan" };
	}

	attachViewer(sink: RemoteDesktopSink, route: "lan" | "relay"): () => void {
		if (!this.available || this.closed) {
			sink.close();
			return () => {};
		}
		const id = this.nextViewerId++;
		const viewer: ViewerSession = {
			id,
			sink,
			route,
			monitor: this.activeMonitor,
			maxFps: route === "lan" ? 60 : 30,
			bitrateKbps: route === "lan" ? 10_000 : 4_500,
			crispStill: true,
			preventLock: true,
			inFlight: 0,
			lastSentSeq: 0,
			lastAckSeq: 0,
			needsKeyframe: true,
			paused: false,
			receivedClipboard: false,
		};
		this.viewers.set(id, viewer);
		this.applyPowerPolicy();

		sink.onFrame(frame => this.onViewerFrame(viewer, frame));
		sink.onClose(() => this.detachViewer(id));

		this.ensureCapture();
		this.sendInfo(viewer);
		if (this.useWorker) {
			this.sendWorker({ type: "refresh-info" });
			this.sendWorker({ type: "update", requestKeyframe: true, paused: false });
		} else if (this.addon) {
			try {
				const clip = typeof this.addon.getClipboard === "function" ? this.addon.getClipboard() : undefined;
				if (clip) {
					viewer.receivedClipboard = true;
					sink.send(encodeTextFrame(RD.CLIPBOARD, clip));
				}
			} catch { /* ignore */ }
			if (this.capturing) {
				try { this.addon.updateSession({ requestKeyframe: true, paused: false }); } catch { /* ignore */ }
			}
		}
		this.onChange();
		return () => this.detachViewer(id);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.respawnTimer);
		this.respawnTimer = undefined;
		for (const viewer of [...this.viewers.values()]) {
			try { viewer.sink.close(); } catch { /* ignore */ }
		}
		this.viewers.clear();
		this.stopCapture();
		try { this.addon?.releaseAllKeys(); } catch { /* ignore */ }
		try { this.addon?.setPowerPolicy(false, false); } catch { /* ignore */ }
	}

	private detachViewer(id: number): void {
		const viewer = this.viewers.get(id);
		if (!viewer) return;
		this.viewers.delete(id);
		if (this.useWorker) {
			this.sendWorker({ type: "release-keys" });
		} else {
			try { this.addon?.releaseAllKeys(); } catch { /* ignore */ }
		}
		if (this.viewers.size === 0) {
			this.stopCapture();
		} else {
			this.syncCaptureSettings();
		}
		this.applyPowerPolicy();
		this.onChange();
	}

	private sendWorker(cmd: WorkerCommand): void {
		const w = this.worker;
		if (!w || w.stopping || !w.child.stdin || w.child.stdin.destroyed || w.child.stdin.writableEnded) return;
		try { w.child.stdin.write(encodeWorkerJson(cmd)); } catch { /* ignore */ }
	}

	private spawnCaptureWorker(): void {
		if (!this.workerPath || this.closed || this.viewers.size === 0) return;
		clearTimeout(this.respawnTimer);
		this.respawnTimer = undefined;

		const child = spawn(process.execPath, [this.workerPath], {
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const proc: WorkerProcess = { child, stopping: false, stderr: "" };
		this.worker = proc;
		this.capturing = true;
		this.capturePaused = false;

		const reader = new WorkerPacketReader();
		child.stdout?.on("data", (chunk: Buffer) => {
			if (this.worker !== proc || this.closed) return;
			try {
				reader.push(chunk, (tag, payload) => {
					if (this.worker !== proc || this.closed) return;
					if (tag === WORKER_TAG_FRAME) {
						this.onNativeFrame(payload);
					} else if (tag === WORKER_TAG_JSON) {
						this.onWorkerEvent(JSON.parse(payload.toString("utf8")) as WorkerEvent);
					}
				});
			} catch (err) {
				console.error(`[remote-desktop] worker framing error: ${err instanceof Error ? err.message : String(err)}`);
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			proc.stderr = (proc.stderr + chunk.toString("utf8")).slice(-1000);
		});

		child.on("error", err => {
			if (this.worker !== proc) return;
			proc.stderr = (proc.stderr + " " + err.message).trim();
		});

		child.on("exit", (code, signal) => {
			if (this.worker === proc) {
				this.worker = undefined;
				this.capturing = false;
				this.capturePaused = false;
			}
			if (proc.stopping || this.closed || this.viewers.size === 0) return;

			const detail = signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
			const note = proc.stderr.trim();
			console.error(`[remote-desktop] capture worker exited unexpectedly (${detail})${note ? `: ${note}` : ""}`);

			if (this.encoderMode === "auto") {
				this.encoderMode = "software";
				this.broadcastStatus({ warning: "Hardware encoder stopped; switching to software video encoder…" });
				this.scheduleWorkerRespawn();
			} else if (this.encoderMode === "software") {
				this.encoderMode = "png";
				this.broadcastStatus({ warning: "Video encoder stopped; switching to lossless PNG mode…" });
				this.scheduleWorkerRespawn();
			} else {
				this.broadcastStatus({ warning: `Screen capture stopped (${detail}). Reload to retry.` });
			}
		});

		const params = this.effectiveCaptureParams();
		this.activeMonitor = params.monitor;
		this.sendWorker({
			type: "start",
			monitor: params.monitor,
			maxFps: params.maxFps,
			bitrateKbps: params.bitrateKbps,
			crispStill: params.crispStill,
			encoderMode: this.encoderMode,
		});
	}

	private scheduleWorkerRespawn(): void {
		clearTimeout(this.respawnTimer);
		this.respawnTimer = setTimeout(() => {
			this.respawnTimer = undefined;
			if (!this.closed && this.viewers.size > 0 && !this.worker) {
				for (const viewer of this.viewers.values()) viewer.needsKeyframe = true;
				this.spawnCaptureWorker();
			}
		}, this.respawnDelayMs);
		this.respawnTimer.unref();
	}

	private onWorkerEvent(ev: WorkerEvent): void {
		if (ev.type === "info") {
			this.cachedMonitors = ev.monitors;
			if (ev.encoder && ev.encoder !== "none") this.cachedEncoder = ev.encoder;
			for (const viewer of this.viewers.values()) {
				this.sendInfo(viewer);
				if (ev.clipboard && !viewer.receivedClipboard) {
					viewer.receivedClipboard = true;
					viewer.sink.send(encodeTextFrame(RD.CLIPBOARD, ev.clipboard));
				}
			}
		} else if (ev.type === "error") {
			this.broadcastStatus({ warning: ev.message });
		}
	}

	private ensureCapture(): void {
		if (this.capturing || this.viewers.size === 0) return;
		if (this.useWorker) {
			this.spawnCaptureWorker();
			return;
		}
		if (!this.addon) return;
		const params = this.effectiveCaptureParams();
		this.activeMonitor = params.monitor;
		const ok = this.addon.startSession({ ...params, encoderMode: this.encoderMode }, frame => this.onNativeFrame(frame));
		this.capturing = ok;
		this.capturePaused = false;
	}

	private stopCapture(): void {
		clearTimeout(this.respawnTimer);
		this.respawnTimer = undefined;
		this.capturing = false;
		this.capturePaused = false;
		if (this.worker) {
			const proc = this.worker;
			this.worker = undefined;
			proc.stopping = true;
			try { proc.child.stdin?.write(encodeWorkerJson({ type: "stop" })); } catch { /* ignore */ }
			try { proc.child.stdin?.end(); } catch { /* ignore */ }
			const killTimer = setTimeout(() => {
				try { proc.child.kill(); } catch { /* ignore */ }
			}, 800);
			killTimer.unref();
			proc.child.once("exit", () => clearTimeout(killTimer));
			return;
		}
		if (!this.addon) return;
		try { this.addon.stopSession(); } catch { /* ignore */ }
	}

	private effectiveCaptureParams() {
		let maxFps = 60;
		let bitrateKbps = 10_000;
		let crispStill = false;
		for (const v of this.viewers.values()) {
			maxFps = Math.min(maxFps, v.maxFps);
			bitrateKbps = Math.min(bitrateKbps, v.bitrateKbps);
			if (v.crispStill) crispStill = true;
		}
		return { monitor: this.activeMonitor, maxFps, bitrateKbps, crispStill };
	}

	private syncCaptureSettings(requestKeyframe = false): void {
		if (!this.capturing) return;
		const params = this.effectiveCaptureParams();
		const allPaused = this.viewers.size > 0 && [...this.viewers.values()].every(v => v.paused);
		this.capturePaused = allPaused;
		const update = {
			monitor: params.monitor,
			maxFps: params.maxFps,
			bitrateKbps: params.bitrateKbps,
			crispStill: params.crispStill,
			paused: allPaused,
			requestKeyframe,
		};
		if (this.useWorker) {
			this.sendWorker({ type: "update", ...update });
			return;
		}
		if (!this.addon) return;
		try { this.addon.updateSession(update); } catch { /* ignore */ }
	}

	private onNativeFrame(frame: Buffer): void {
		if (this.closed || this.viewers.size === 0 || frame.length === 0) return;
		const type = frame[0];

		if (type === RD.STATUS) {
			try {
				const st = decodeJsonFrame<RemoteDesktopStatus & { encoder?: string }>(frame);
				if (typeof st.encoder === "string" && st.encoder) this.cachedEncoder = st.encoder;
			} catch { /* ignore */ }
		}

		if (type === RD.H264 || type === RD.PNG) {
			const isKey = type === RD.PNG || (frame.length >= 2 && (frame[1]! & 1) !== 0);
			const seq = frame.length >= 6 ? frame.readUInt32LE(2) : 0;
			let anyPausedChanged = false;
			for (const viewer of this.viewers.values()) {
				const maxInFlight = viewer.route === "lan" ? 6 : 4;
				const maxBuf = viewer.route === "lan" ? 3 * 1024 * 1024 : 1 * 1024 * 1024;
				const backedUp = viewer.inFlight >= maxInFlight || viewer.sink.bufferedAmount > maxBuf;
				if (backedUp) {
					if (!viewer.paused) { viewer.paused = true; anyPausedChanged = true; }
					if (!isKey) { viewer.needsKeyframe = true; continue; }
					// Drop even keyframes if socket buffer is severely full
					if (viewer.sink.bufferedAmount > maxBuf * 2) { viewer.needsKeyframe = true; continue; }
				}
				if (viewer.needsKeyframe && type === RD.H264 && !isKey) continue;
				if (isKey) viewer.needsKeyframe = false;
				viewer.inFlight++;
				viewer.lastSentSeq = seq;
				viewer.sink.send(frame);
			}
			if (anyPausedChanged) this.syncCaptureSettings(false);
			return;
		}

		// Cursor, clipboard, status: always forward
		for (const viewer of this.viewers.values()) {
			if (viewer.sink.bufferedAmount < 4 * 1024 * 1024) {
				viewer.sink.send(frame);
			}
		}
	}

	private onViewerFrame(viewer: ViewerSession, frame: Uint8Array): void {
		if (this.closed || frame.length === 0) return;
		const type = frame[0];
		switch (type) {
			case RD.MOUSE: {
				const m = decodeMouse(frame);
				if (!m) break;
				if (this.useWorker) this.sendWorker({ type: "mouse", monitor: viewer.monitor, kind: m.kind, button: m.button, x: m.x, y: m.y, wheelX: m.wheelX, wheelY: m.wheelY });
				else this.addon?.injectMouse(viewer.monitor, m.kind, m.button, m.x, m.y, m.wheelX, m.wheelY);
				break;
			}
			case RD.KEY: {
				const k = decodeKey(frame);
				if (!k) break;
				if (this.useWorker) this.sendWorker({ type: "key", down: k.down, scancode: k.scancode, extended: k.extended, vk: k.vk });
				else this.addon?.injectKey(k.down, k.scancode, k.extended, k.vk);
				break;
			}
			case RD.CLIPBOARD_SET: {
				const text = decodeTextFrame(frame);
				if (text.length > 2 * 1024 * 1024) break;
				if (this.useWorker) this.sendWorker({ type: "clipboard-set", text });
				else this.addon?.setClipboard(text);
				break;
			}
			case RD.PING: {
				const ts = decodeU32Frame(frame);
				if (ts !== undefined) viewer.sink.send(encodeU32Frame(RD.PONG, ts));
				break;
			}
			case RD.ACK: {
				const seq = decodeU32Frame(frame);
				if (seq === undefined) break;
				viewer.lastAckSeq = seq;
				const diff = (viewer.lastSentSeq - seq) >>> 0;
				viewer.inFlight = diff < 10_000 ? diff : 0;
				const maxInFlight = viewer.route === "lan" ? 6 : 4;
				if (viewer.paused && viewer.inFlight < Math.max(2, maxInFlight - 2)) {
					viewer.paused = false;
					const needKey = viewer.needsKeyframe;
					if (this.capturePaused || needKey) this.syncCaptureSettings(needKey);
				}
				break;
			}
			case RD.CONFIG: {
				try {
					const cfg = decodeJsonFrame<RemoteDesktopConfig>(frame);
					let monitorChanged = false;
					if (typeof cfg.monitor === "number" && Number.isInteger(cfg.monitor) && cfg.monitor >= 0) {
						viewer.monitor = cfg.monitor;
						if (cfg.monitor !== this.activeMonitor) {
							this.activeMonitor = cfg.monitor;
							for (const other of this.viewers.values()) other.monitor = cfg.monitor;
							monitorChanged = true;
						}
					}
					if (typeof cfg.maxFps === "number" && Number.isFinite(cfg.maxFps)) {
						viewer.maxFps = Math.max(5, Math.min(60, Math.round(cfg.maxFps)));
					}
					if (typeof cfg.bitrateKbps === "number" && Number.isFinite(cfg.bitrateKbps)) {
						viewer.bitrateKbps = Math.max(500, Math.min(25_000, Math.round(cfg.bitrateKbps)));
					}
					if (typeof cfg.crispStill === "boolean") viewer.crispStill = cfg.crispStill;
					if (typeof cfg.preventLock === "boolean") {
						viewer.preventLock = cfg.preventLock;
						this.applyPowerPolicy();
						this.broadcastStatus();
					}
					this.syncCaptureSettings(monitorChanged || cfg.requestKeyframe === true);
					if (monitorChanged) {
						if (this.useWorker) this.sendWorker({ type: "refresh-info" });
						else for (const other of this.viewers.values()) this.sendInfo(other);
					}
				} catch { /* ignore malformed config */ }
				break;
			}
			case RD.COMMAND: {
				try {
					const cmd = decodeJsonFrame<{ action: string; value?: unknown }>(frame);
					if (cmd.action === "release-keys") {
						if (this.useWorker) this.sendWorker({ type: "release-keys" });
						else this.addon?.releaseAllKeys();
					} else if (cmd.action === "keyframe") {
						this.syncCaptureSettings(true);
					} else if (cmd.action === "refresh-monitors") {
						if (this.useWorker) this.sendWorker({ type: "refresh-info" });
						else this.sendInfo(viewer);
					} else if (cmd.action === "set-prevent-lock" && typeof cmd.value === "boolean") {
						viewer.preventLock = cmd.value;
						this.applyPowerPolicy();
						this.broadcastStatus();
					}
				} catch { /* ignore */ }
				break;
			}
		}
	}

	private sendInfo(viewer: ViewerSession): void {
		let monitors = this.cachedMonitors;
		if (monitors.length === 0 && this.addon) {
			try { monitors = this.addon.listMonitors(); } catch { monitors = []; }
		}
		const active = monitors[this.activeMonitor] ?? monitors[0];
		let encoder = this.cachedEncoder;
		if (encoder === "none" && !this.useWorker && this.addon && typeof this.addon.getEncoderName === "function") {
			try { encoder = this.addon.getEncoderName(); } catch { encoder = "none"; }
		}
		const info: RemoteDesktopInfo = {
			monitors,
			activeMonitor: active ? active.index : 0,
			codec: encoder === "png" || encoder === "wic-png" ? "png" : "avc1",
			width: active ? active.width : 1920,
			height: active ? active.height : 1080,
			keepAwake: this.keepAwake || this.viewers.size > 0,
			preventLock: this.preventLock || viewer.preventLock,
			route: viewer.route,
			encoder,
		};
		viewer.sink.send(encodeJsonFrame(RD.INFO, info));
	}

	private broadcastStatus(extra?: Partial<RemoteDesktopStatus>): void {
		for (const viewer of this.viewers.values()) {
			const status: RemoteDesktopStatus = {
				keepAwake: this.keepAwake || this.viewers.size > 0,
				preventLock: this.preventLock || viewer.preventLock,
				...extra,
			};
			viewer.sink.send(encodeJsonFrame(RD.STATUS, status));
		}
	}

	private applyPowerPolicy(): void {
		if (!this.addon) return;
		const anyViewerPreventLock = [...this.viewers.values()].some(v => v.preventLock);
		const effectiveKeepAwake = this.keepAwake || this.viewers.size > 0;
		const effectivePreventLock = this.preventLock || anyViewerPreventLock;
		try {
			this.addon.setPowerPolicy(effectiveKeepAwake, effectivePreventLock);
		} catch { /* ignore */ }
	}

	private loadSettings(): void {
		try {
			if (!existsSync(this.settingsFile)) return;
			const parsed = JSON.parse(readFileSync(this.settingsFile, "utf8")) as Partial<PersistedSettings>;
			this.keepAwake = parsed.keepAwake === true;
			this.preventLock = parsed.preventLock === true;
		} catch { /* ignore corrupt file */ }
	}

	private saveSettings(): void {
		try {
			mkdirSync(dirname(this.settingsFile), { recursive: true });
			writeFileSync(this.settingsFile, JSON.stringify({ keepAwake: this.keepAwake, preventLock: this.preventLock }, null, 2));
		} catch { /* ignore */ }
	}
}
