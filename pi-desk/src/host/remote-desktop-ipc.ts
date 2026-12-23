import type { MonitorInfo } from "../shared/remote-desktop.ts";

export const WORKER_TAG_JSON = 0x01;
export const WORKER_TAG_FRAME = 0x02;
const MAX_PACKET_BYTES = 32 * 1024 * 1024;

export type EncoderMode = "auto" | "software" | "png";

export type WorkerCommand =
	| { type: "start"; monitor: number; maxFps: number; bitrateKbps: number; crispStill: boolean; encoderMode: EncoderMode }
	| {
		type: "update";
		monitor?: number;
		maxFps?: number;
		bitrateKbps?: number;
		crispStill?: boolean;
		paused?: boolean;
		requestKeyframe?: boolean;
	}
	| { type: "mouse"; monitor: number; kind: number; button: number; x: number; y: number; wheelX: number; wheelY: number }
	| { type: "key"; down: boolean; scancode: number; extended: boolean; vk: number }
	| { type: "release-keys" }
	| { type: "clipboard-set"; text: string }
	| { type: "refresh-info" }
	| { type: "stop" };

export type WorkerEvent =
	| { type: "info"; monitors: MonitorInfo[]; encoder: string; clipboard?: string }
	| { type: "error"; message: string };

export function encodeWorkerPacket(tag: number, payload: Uint8Array): Buffer {
	const out = Buffer.allocUnsafe(5 + payload.byteLength);
	out.writeUInt32BE(1 + payload.byteLength, 0);
	out[4] = tag;
	Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).copy(out, 5);
	return out;
}

export function encodeWorkerJson(msg: WorkerCommand | WorkerEvent): Buffer {
	return encodeWorkerPacket(WORKER_TAG_JSON, Buffer.from(JSON.stringify(msg), "utf8"));
}

export function encodeWorkerFrame(frame: Uint8Array): Buffer {
	return encodeWorkerPacket(WORKER_TAG_FRAME, frame);
}

export class WorkerPacketReader {
	private buf: Buffer = Buffer.alloc(0);

	push(chunk: Buffer, onPacket: (tag: number, payload: Buffer) => void): void {
		this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
		while (this.buf.length >= 4) {
			const len = this.buf.readUInt32BE(0);
			if (len < 1 || len > MAX_PACKET_BYTES) {
				this.buf = Buffer.alloc(0);
				throw new Error(`Invalid remote desktop worker packet length: ${len}`);
			}
			if (this.buf.length < 4 + len) return;
			const tag = this.buf[4]!;
			const payload = Buffer.from(this.buf.subarray(5, 4 + len));
			this.buf = this.buf.subarray(4 + len);
			onPacket(tag, payload);
		}
	}
}
