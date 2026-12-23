import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RemoteDesktopAddon } from "./remote-desktop.ts";
import {
	WORKER_TAG_JSON,
	WorkerPacketReader,
	encodeWorkerFrame,
	encodeWorkerJson,
	type WorkerCommand,
} from "./remote-desktop-ipc.ts";

// Keep stdout strictly reserved for framed binary IPC packets.
console.log = (...args: unknown[]) => console.error(...args);

function loadAddon(): RemoteDesktopAddon {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(here, "remote-desktop-win32-x64.node"),
		join(here, "..", "..", "dist", "host", "remote-desktop-win32-x64.node"),
	];
	const found = candidates.find(p => existsSync(p));
	if (!found) throw new Error("Native remote desktop module not found.");
	const req = createRequire(import.meta.url);
	return req(found) as RemoteDesktopAddon;
}

function sendJson(msg: Parameters<typeof encodeWorkerJson>[0]): void {
	if (process.stdout.writableEnded || process.stdout.destroyed) return;
	try { process.stdout.write(encodeWorkerJson(msg)); } catch { /* ignore */ }
}

function sendFrame(frame: Uint8Array): void {
	if (process.stdout.writableEnded || process.stdout.destroyed) return;
	try { process.stdout.write(encodeWorkerFrame(frame)); } catch { /* ignore */ }
}

let addon: RemoteDesktopAddon | undefined;
let stopping = false;

function shutdown(code = 0): void {
	if (stopping) return;
	stopping = true;
	try { addon?.stopSession(); } catch { /* ignore */ }
	try { addon?.releaseAllKeys(); } catch { /* ignore */ }
	process.exit(code);
}

process.on("uncaughtException", err => {
	const message = err instanceof Error ? err.message : String(err);
	console.error(`[remote-desktop-worker] uncaughtException: ${message}`);
	sendJson({ type: "error", message });
	shutdown(1);
});

process.on("unhandledRejection", err => {
	const message = err instanceof Error ? err.message : String(err);
	console.error(`[remote-desktop-worker] unhandledRejection: ${message}`);
	sendJson({ type: "error", message });
	shutdown(1);
});

try {
	addon = loadAddon();
} catch (err) {
	const message = err instanceof Error ? err.message : String(err);
	console.error(`[remote-desktop-worker] load failed: ${message}`);
	sendJson({ type: "error", message });
	process.exit(1);
}

function emitInfo(includeClipboard: boolean): void {
	if (!addon) return;
	const monitors = addon.listMonitors();
	const encoder = typeof addon.getEncoderName === "function" ? addon.getEncoderName() : "none";
	let clipboard: string | undefined;
	if (includeClipboard && typeof addon.getClipboard === "function") {
		try { clipboard = addon.getClipboard(); } catch { /* ignore */ }
	}
	sendJson({ type: "info", monitors, encoder, ...(clipboard ? { clipboard } : {}) });
}

const reader = new WorkerPacketReader();

process.stdin.on("data", (chunk: Buffer) => {
	if (stopping || !addon) return;
	try {
		reader.push(chunk, (tag, payload) => {
			if (tag !== WORKER_TAG_JSON) return;
			const cmd = JSON.parse(payload.toString("utf8")) as WorkerCommand;
			switch (cmd.type) {
				case "start": {
					const ok = addon!.startSession(
						{
							monitor: cmd.monitor,
							maxFps: cmd.maxFps,
							bitrateKbps: cmd.bitrateKbps,
							crispStill: cmd.crispStill,
							encoderMode: cmd.encoderMode,
						},
						frame => sendFrame(frame),
					);
					if (!ok) sendJson({ type: "error", message: "Could not start Windows screen capture." });
					emitInfo(true);
					break;
				}
				case "update": {
					addon!.updateSession({
						...(cmd.monitor !== undefined ? { monitor: cmd.monitor } : {}),
						...(cmd.maxFps !== undefined ? { maxFps: cmd.maxFps } : {}),
						...(cmd.bitrateKbps !== undefined ? { bitrateKbps: cmd.bitrateKbps } : {}),
						...(cmd.crispStill !== undefined ? { crispStill: cmd.crispStill } : {}),
						...(cmd.paused !== undefined ? { paused: cmd.paused } : {}),
						...(cmd.requestKeyframe !== undefined ? { requestKeyframe: cmd.requestKeyframe } : {}),
					});
					break;
				}
				case "mouse": {
					addon!.injectMouse(cmd.monitor, cmd.kind, cmd.button, cmd.x, cmd.y, cmd.wheelX, cmd.wheelY);
					break;
				}
				case "key": {
					addon!.injectKey(cmd.down, cmd.scancode, cmd.extended, cmd.vk);
					break;
				}
				case "release-keys": {
					addon!.releaseAllKeys();
					break;
				}
				case "clipboard-set": {
					addon!.setClipboard(cmd.text);
					break;
				}
				case "refresh-info": {
					emitInfo(false);
					break;
				}
				case "stop": {
					shutdown(0);
					break;
				}
			}
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error(`[remote-desktop-worker] command error: ${message}`);
		sendJson({ type: "error", message });
	}
});

process.stdin.on("end", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));
process.stdout.on("error", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
