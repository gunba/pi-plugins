import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

import {
	RD,
	DOM_CODE_TO_SCANCODE,
	decodeJsonFrame,
	decodeKey,
	decodeMouse,
	decodeTextFrame,
	decodeU32Frame,
	encodeJsonFrame,
	encodeKey,
	encodeMouse,
	encodeTextFrame,
	encodeU32Frame,
	h264CodecStringFromAnnexB,
	parseCursorFrame,
	parseH264Frame,
	parsePngFrame,
} from "../src/shared/remote-desktop.ts";
import {
	RemoteDesktopBridge,
	dialLanBridge,
	isPrivateLanIPv4,
} from "../src/host/remote-desktop-lan.ts";
import { RemoteDesktopHost } from "../src/host/remote-desktop.ts";

describe("shared remote-desktop binary protocol", () => {
	it("round-trips mouse, key, u32, and JSON frames", () => {
		const m = { kind: 3, button: 0, x: 12345, y: 54321, wheelX: -120, wheelY: 240 };
		assert.deepEqual(decodeMouse(encodeMouse(m)), m);

		const k = { down: true, scancode: 0x1e, extended: true, vk: 0x41 };
		assert.deepEqual(decodeKey(encodeKey(k)), k);

		assert.equal(decodeU32Frame(encodeU32Frame(RD.ACK, 0xdeadbeef)), 0xdeadbeef);
		assert.deepEqual(decodeJsonFrame(encodeJsonFrame(RD.CONFIG, { monitor: 1, crispStill: true })), { monitor: 1, crispStill: true });
		assert.equal(decodeTextFrame(encodeTextFrame(RD.CLIPBOARD, "hello world")), "hello world");
	});

	it("parses H.264, PNG, and cursor frames and extracts avc1 codec string from Annex-B SPS", () => {
		// Annex-B with 4-byte start code + SPS NALU (0x67) profile=0x4d (Main), compat=0x00, level=0x2a (4.2)
		const sps = Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x4d, 0x00, 0x2a, 0x96]);
		assert.equal(h264CodecStringFromAnnexB(sps), "avc1.4D002A");

		// 3-byte start code preceded by AUD
		const sps3 = Uint8Array.from([0x00, 0x00, 0x01, 0x09, 0x10, 0x00, 0x00, 0x01, 0x27, 0x64, 0x00, 0x33]);
		assert.equal(h264CodecStringFromAnnexB(sps3), "avc1.640033");

		const h = Buffer.alloc(14 + sps.length);
		h[0] = RD.H264; h[1] = 1;
		h.writeUInt32LE(7, 2); h.writeUInt32LE(1234, 6);
		h.writeUInt16LE(1920, 10); h.writeUInt16LE(1080, 12);
		h.set(sps, 14);
		const ph = parseH264Frame(h);
		assert.equal(ph.keyframe, true);
		assert.equal(ph.seq, 7);
		assert.equal(ph.width, 1920);
		assert.equal(ph.height, 1080);
		assert.deepEqual(Uint8Array.from(ph.data), sps);

		const p = Buffer.alloc(14 + 4);
		p[0] = RD.PNG; p[1] = 1;
		p.writeUInt32LE(9, 2); p.writeUInt16LE(0, 6); p.writeUInt16LE(0, 8);
		p.writeUInt16LE(800, 10); p.writeUInt16LE(600, 12);
		p.set([0x89, 0x50, 0x4e, 0x47], 14);
		const pp = parsePngFrame(p);
		assert.equal(pp.fullFrame, true);
		assert.equal(pp.seq, 9);
		assert.equal(pp.width, 800);

		const c = Buffer.alloc(18 + 3);
		c[0] = RD.CURSOR; c[1] = 3;
		c.writeInt32LE(100, 2); c.writeInt32LE(200, 6);
		c.writeUInt16LE(32, 10); c.writeUInt16LE(32, 12);
		c.writeUInt16LE(4, 14); c.writeUInt16LE(5, 16);
		c.set([1, 2, 3], 18);
		const pc = parseCursorFrame(c);
		assert.equal(pc.visible, true);
		assert.equal(pc.hasShape, true);
		assert.equal(pc.hotX, 4);
		assert.equal(pc.hotY, 5);
		assert.equal(pc.png.length, 3);

		assert.ok(DOM_CODE_TO_SCANCODE.KeyA);
		assert.ok(DOM_CODE_TO_SCANCODE.ArrowUp.extended);
		assert.ok(DOM_CODE_TO_SCANCODE.MetaLeft.extended);
	});
});

describe("encrypted LAN bridge", () => {
	it("validates private LAN IPv4 addresses only", () => {
		assert.equal(isPrivateLanIPv4("192.168.1.102"), true);
		assert.equal(isPrivateLanIPv4("10.0.0.5"), true);
		assert.equal(isPrivateLanIPv4("172.16.4.2"), true);
		assert.equal(isPrivateLanIPv4("100.64.1.2"), true);
		assert.equal(isPrivateLanIPv4("127.0.0.1"), false);
		assert.equal(isPrivateLanIPv4("8.8.8.8"), false);
		assert.equal(isPrivateLanIPv4("172.32.0.1"), false);
		assert.equal(isPrivateLanIPv4("not-an-ip"), false);
	});

	it("bridges encrypted binary frames between host TCP and viewer WebSocket, and rejects bad keys/tokens", async () => {
		const bridge = new RemoteDesktopBridge(() => new Set(["https://app.example.test"]));
		const httpServer = createServer();
		httpServer.on("upgrade", (req, socket, head) => {
			if (!bridge.upgrade(req, socket, head)) socket.destroy();
		});
		await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
		const httpPort = httpServer.address().port;

		try {
			const offer = await bridge.createBridge();
			assert.ok(offer.addresses.length > 0);
			assert.ok(offer.port > 0);

			// Bad WS token should be rejected
			await assert.rejects(() => new Promise((resolve, reject) => {
				const badWs = new WebSocket(`ws://127.0.0.1:${httpPort}/rd-bridge?id=${offer.bridgeId}&token=wrong`);
				badWs.once("open", () => { badWs.close(); resolve(); });
				badWs.once("error", reject);
			}));

			// Good WS + valid LAN dialer
			const ws = new WebSocket(`ws://127.0.0.1:${httpPort}/rd-bridge?id=${offer.bridgeId}&token=${offer.wsToken}`, {
				headers: { Origin: "https://app.example.test" },
			});
			ws.binaryType = "arraybuffer";
			await new Promise((resolve, reject) => {
				ws.once("open", resolve);
				ws.once("error", reject);
			});

			const hostStream = await dialLanBridge(offer.addresses, offer.port, offer.key, 2000);
			const receivedAtViewer = new Promise(resolve => {
				ws.once("message", data => resolve(Buffer.from(data)));
			});
			const receivedAtHost = new Promise(resolve => {
				hostStream.onFrame(frame => resolve(Buffer.from(frame)));
			});

			const h2v = Buffer.from([RD.PONG, 1, 2, 3, 4]);
			const v2h = Buffer.from([RD.PING, 5, 6, 7, 8]);
			hostStream.send(h2v);
			ws.send(v2h);

			assert.deepEqual(await receivedAtViewer, h2v);
			assert.deepEqual(await receivedAtHost, v2h);

			hostStream.close();
			ws.close();

			// Wrong encryption key must fail authentication
			const offer2 = await bridge.createBridge();
			const badKey = Buffer.alloc(32, 0xaa).toString("base64");
			await assert.rejects(() => dialLanBridge(offer2.addresses, offer2.port, badKey, 1500));
		} finally {
			bridge.close();
			httpServer.close();
		}
	});
});

describe("RemoteDesktopHost session & power policy", () => {
	it("persists power toggles, elevates policy while viewing, forwards input, and pauses on backpressure", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-desk-rd-test-"));
		const powerCalls = [];
		const mouseCalls = [];
		const keyCalls = [];
		const updateCalls = [];
		let releaseCount = 0;
		let clipboard = "initial-clip";
		let nativeCb = null;
		let started = false;

		const mockAddon = {
			listMonitors: () => [{ index: 0, name: "\\\\.\\DISPLAY1", x: 0, y: 0, width: 1920, height: 1080, primary: true, dpi: 96 }],
			setPowerPolicy: (keepAwake, preventLock) => powerCalls.push({ keepAwake, preventLock }),
			startSession: (_opts, cb) => { started = true; nativeCb = cb; return true; },
			updateSession: opts => updateCalls.push(opts),
			stopSession: () => { started = false; nativeCb = null; },
			injectMouse: (...args) => mouseCalls.push(args),
			injectKey: (...args) => keyCalls.push(args),
			releaseAllKeys: () => { releaseCount++; },
			setClipboard: text => { clipboard = text; return true; },
			getClipboard: () => clipboard,
			getEncoderName: () => "h264-hw",
		};

		try {
			let changes = 0;
			const host = new RemoteDesktopHost(dir, () => { changes++; }, mockAddon);
			assert.equal(host.view.available, true);
			assert.equal(host.view.keepAwake, false);
			assert.equal(host.view.preventLock, false);

			// Toggle keepAwake on & verify persistence across restart
			host.setPower({ keepAwake: true, preventLock: false });
			assert.deepEqual(powerCalls.at(-1), { keepAwake: true, preventLock: false });

			const host2 = new RemoteDesktopHost(dir, () => {}, mockAddon);
			assert.equal(host2.view.keepAwake, true);
			assert.equal(host2.view.preventLock, false);
			host2.close();

			// Attach viewer -> elevates preventLock=true while viewing and starts capture
			const sent = [];
			let viewerOnFrame = null;
			let viewerOnClose = null;
			const sink = {
				bufferedAmount: 0,
				send: frame => sent.push(Buffer.from(frame)),
				onFrame: fn => { viewerOnFrame = fn; },
				onClose: fn => { viewerOnClose = fn; },
				close: () => { viewerOnClose?.(); },
			};
			const detach = host.attachViewer(sink, "lan");
			assert.equal(started, true);
			assert.equal(host.view.viewing, 1);
			assert.deepEqual(powerCalls.at(-1), { keepAwake: true, preventLock: true });
			assert.equal(sent[0][0], RD.INFO);
			assert.equal(decodeJsonFrame(sent[0]).route, "lan");
			assert.equal(sent[1][0], RD.CLIPBOARD);
			assert.equal(decodeTextFrame(sent[1]), "initial-clip");

			// Input forwarding & ping/pong
			viewerOnFrame(encodeMouse({ kind: 1, button: 0, x: 1000, y: 2000, wheelX: 0, wheelY: 0 }));
			assert.equal(mouseCalls.length, 1);
			viewerOnFrame(encodeKey({ down: true, scancode: 0x1e, extended: false, vk: 0x41 }));
			assert.equal(keyCalls.length, 1);
			viewerOnFrame(encodeTextFrame(RD.CLIPBOARD_SET, "from-browser"));
			assert.equal(clipboard, "from-browser");
			viewerOnFrame(encodeU32Frame(RD.PING, 42));
			assert.equal(sent.at(-1)[0], RD.PONG);
			assert.equal(decodeU32Frame(sent.at(-1)), 42);

			// Backpressure: send 7 frames without ACK -> pauses capture & drops delta frames until ACK
			const makeVideo = (seq, key) => {
				const b = Buffer.alloc(16);
				b[0] = RD.H264; b[1] = key ? 1 : 0;
				b.writeUInt32LE(seq, 2);
				return b;
			};
			const beforeVideo = sent.length;
			nativeCb(makeVideo(1, true));
			for (let s = 2; s <= 8; s++) nativeCb(makeVideo(s, false));
			assert.equal(sent.length - beforeVideo, 6);
			assert.equal(updateCalls.at(-1).paused, true);

			// ACK resumes capture and requests keyframe
			viewerOnFrame(encodeU32Frame(RD.ACK, 6));
			assert.equal(updateCalls.at(-1).paused, false);
			assert.equal(updateCalls.at(-1).requestKeyframe, true);

			// Disable viewer preventLock -> drops back to false
			viewerOnFrame(encodeJsonFrame(RD.COMMAND, { action: "set-prevent-lock", value: false }));
			assert.deepEqual(powerCalls.at(-1), { keepAwake: true, preventLock: false });

			// Detach stops capture and releases held keys
			detach();
			assert.equal(started, false);
			assert.equal(host.view.viewing, 0);
			assert.ok(releaseCount >= 1);
			assert.ok(changes > 0);

			host.close();
			assert.deepEqual(powerCalls.at(-1), { keepAwake: false, preventLock: false });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("isolates capture in a worker process and falls back auto -> software -> png if worker crashes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-desk-rd-worker-"));
		const workerScript = join(dir, "mock-worker.mjs");
		writeFileSync(workerScript, `
const encode = (tag, payload) => {
	const out = Buffer.allocUnsafe(5 + payload.byteLength);
	out.writeUInt32BE(1 + payload.byteLength, 0);
	out[4] = tag;
	payload.copy(out, 5);
	return out;
};
let buf = Buffer.alloc(0);
process.stdin.on("data", chunk => {
	buf = Buffer.concat([buf, chunk]);
	while (buf.length >= 4) {
		const len = buf.readUInt32BE(0);
		if (buf.length < 4 + len) return;
		const payload = buf.subarray(5, 4 + len);
		buf = buf.subarray(4 + len);
		const cmd = JSON.parse(payload.toString("utf8"));
		if (cmd.type === "start") {
			if (cmd.encoderMode === "auto") {
				process.stderr.write("simulated hw mft crash");
				process.exit(42);
			}
			const info = {
				type: "info",
				monitors: [{ index: 0, name: "\\\\.\\DISPLAY1", x: 0, y: 0, width: 1280, height: 720, primary: true, dpi: 96 }],
				encoder: cmd.encoderMode === "software" ? "mf-sw-h264" : "wic-png",
				clipboard: "worker-clip",
			};
			process.stdout.write(encode(1, Buffer.from(JSON.stringify(info), "utf8")));
			const frame = Buffer.alloc(18);
			frame[0] = 0x03; frame[1] = 1; frame.writeUInt32LE(1, 2); frame.writeUInt16LE(1280, 10); frame.writeUInt16LE(720, 12);
			process.stdout.write(encode(2, frame));
		} else if (cmd.type === "stop") {
			process.exit(0);
		}
	}
});
`);

		const host = new RemoteDesktopHost(dir, () => {}, { workerPath: workerScript, useWorker: true, respawnDelayMs: 30 });
		try {
			const received = [];
			let onCloseCb;
			const sink = {
				bufferedAmount: 0,
				send: frame => received.push(Buffer.from(frame)),
				onFrame: () => {},
				onClose: cb => { onCloseCb = cb; },
				close: () => onCloseCb?.(),
			};
			const detach = host.attachViewer(sink, "lan");
			// Wait for initial auto crash -> automatic fallback to software -> INFO + PNG frame + CLIPBOARD
			const deadline = Date.now() + 4000;
			while (Date.now() < deadline) {
				const hasSwInfo = received.some(f => f[0] === RD.INFO && decodeJsonFrame(f).encoder === "mf-sw-h264");
				const hasPng = received.some(f => f[0] === RD.PNG);
				if (hasSwInfo && hasPng) break;
				await new Promise(r => setTimeout(r, 25));
			}
			const warnings = received.filter(f => f[0] === RD.STATUS).map(f => decodeJsonFrame(f).warning).filter(Boolean);
			assert.ok(warnings.some(w => /software video encoder/i.test(w)), "expected fallback warning");
			assert.ok(received.some(f => f[0] === RD.INFO && decodeJsonFrame(f).encoder === "mf-sw-h264"), "expected mf-sw-h264 INFO");
			assert.ok(received.some(f => f[0] === RD.CLIPBOARD && decodeTextFrame(f) === "worker-clip"), "expected worker clipboard");
			assert.ok(received.some(f => f[0] === RD.PNG), "expected video/PNG frame from worker");
			assert.equal(host.view.viewing, 1);
			detach();
			assert.equal(host.view.viewing, 0);
			host.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

if (process.platform === "win32" && process.arch === "x64") {
	describe("Windows x64 native remote desktop addon and capture worker", () => {
		it("loads remote-desktop-win32-x64.node, verifies all exports, and runs remote-desktop-worker cleanly", async () => {
			const here = dirname(fileURLToPath(import.meta.url));
			const addonPath = resolve(here, "..", "dist", "host", "remote-desktop-win32-x64.node");
			if (!existsSync(addonPath)) {
				const { buildRemoteDesktopNative } = await import("../native/remote-desktop/build-native.mjs");
				buildRemoteDesktopNative();
			}
			assert.ok(existsSync(addonPath), "remote-desktop-win32-x64.node must exist");
			const req = createRequire(import.meta.url);
			const addon = req(addonPath);
			for (const name of [
				"listMonitors", "setPowerPolicy", "startSession", "updateSession", "stopSession",
				"injectMouse", "injectKey", "releaseAllKeys", "setClipboard", "getClipboard", "getEncoderName",
			]) {
				assert.equal(typeof addon[name], "function", `addon.${name} must be a function`);
			}

			const monitors = addon.listMonitors();
			assert.ok(Array.isArray(monitors));
			addon.setPowerPolicy(true, false);
			addon.setPowerPolicy(false, false);
			assert.equal(typeof addon.getEncoderName(), "string");

			const frames = [];
			const started = addon.startSession(
				{ monitor: 0, maxFps: 15, bitrateKbps: 2000, crispStill: false, encoderMode: "software" },
				frame => frames.push(frame),
			);
			assert.equal(started, true);
			addon.updateSession({ paused: true });
			addon.updateSession({ paused: false, requestKeyframe: true });
			await new Promise(r => setTimeout(r, 250));
			addon.stopSession();
			addon.releaseAllKeys();

			// Exercise crash-isolated remote-desktop-worker end-to-end via RemoteDesktopHost
			const dir = mkdtempSync(join(tmpdir(), "pi-desk-win-worker-"));
			const workerPath = resolve(here, "..", "src", "host", "remote-desktop-worker.ts");
			const host = new RemoteDesktopHost(dir, () => {}, { addon, workerPath, useWorker: true });
			try {
				const sent = [];
				let onViewerFrame;
				const sink = {
					bufferedAmount: 0,
					send: frame => sent.push(Buffer.from(frame)),
					onFrame: cb => { onViewerFrame = cb; },
					onClose: () => {},
					close: () => {},
				};
				const detach = host.attachViewer(sink, "lan");
				const deadline = Date.now() + 4000;
				while (Date.now() < deadline && sent.filter(f => f[0] === RD.INFO).length < 2) {
					await new Promise(r => setTimeout(r, 30));
				}
				assert.ok(sent.some(f => f[0] === RD.INFO), "expected RD.INFO from worker");
				onViewerFrame(encodeU32Frame(RD.PING, 77));
				assert.ok(sent.some(f => f[0] === RD.PONG && decodeU32Frame(f) === 77), "expected RD.PONG");
				detach();
				host.close();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
}
