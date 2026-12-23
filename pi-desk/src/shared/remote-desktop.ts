/**
 * Shared binary framing and input tables for Pi Desk's built-in remote desktop.
 * Used identically over the direct encrypted LAN bridge and the Sydney relay fallback.
 */

export const RD = {
	// Host -> Viewer
	INFO: 0x01,
	H264: 0x02,
	PNG: 0x03,
	CURSOR: 0x04,
	CLIPBOARD: 0x05,
	PONG: 0x06,
	STATUS: 0x07,
	// Viewer -> Host
	CONFIG: 0x10,
	MOUSE: 0x11,
	KEY: 0x12,
	CLIPBOARD_SET: 0x13,
	ACK: 0x14,
	PING: 0x15,
	COMMAND: 0x16,
} as const;

export interface MonitorInfo {
	index: number;
	name: string;
	x: number;
	y: number;
	width: number;
	height: number;
	primary: boolean;
	dpi: number;
}

export interface RemoteDesktopInfo {
	monitors: MonitorInfo[];
	activeMonitor: number;
	codec: "avc1" | "png";
	width: number;
	height: number;
	keepAwake: boolean;
	preventLock: boolean;
	route: "lan" | "relay";
	encoder: string;
}

export interface RemoteDesktopStatus {
	warning?: string;
	desktopLocked?: boolean;
	keepAwake?: boolean;
	preventLock?: boolean;
	fps?: number;
	kbps?: number;
}

export interface RemoteDesktopHostState {
	available: boolean;
	keepAwake: boolean;
	preventLock: boolean;
	viewing: number;
	error?: string;
}

export interface RemoteDesktopConfig {
	monitor?: number;
	maxFps?: number;
	bitrateKbps?: number;
	crispStill?: boolean;
	preventLock?: boolean;
	requestKeyframe?: boolean;
}

export interface MouseInput {
	/** 0=move, 1=down, 2=up, 3=wheel */
	kind: 0 | 1 | 2 | 3;
	/** 0=left, 1=middle, 2=right, 3=back, 4=forward */
	button: number;
	/** 0..65535 normalized to the active monitor. */
	x: number;
	/** 0..65535 normalized to the active monitor. */
	y: number;
	wheelX: number;
	wheelY: number;
}

export interface KeyInput {
	down: boolean;
	scancode: number;
	extended: boolean;
	vk: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export function encodeJsonFrame(type: number, value: unknown): Uint8Array {
	const body = textEncoder.encode(JSON.stringify(value));
	const out = new Uint8Array(1 + body.length);
	out[0] = type;
	out.set(body, 1);
	return out;
}

export function decodeJsonFrame<T>(frame: Uint8Array): T {
	return JSON.parse(textDecoder.decode(frame.subarray(1))) as T;
}

export function encodeTextFrame(type: number, text: string): Uint8Array {
	const body = textEncoder.encode(text);
	const out = new Uint8Array(1 + body.length);
	out[0] = type;
	out.set(body, 1);
	return out;
}

export function decodeTextFrame(frame: Uint8Array): string {
	return textDecoder.decode(frame.subarray(1));
}

export function encodeMouse(input: MouseInput): Uint8Array {
	const out = new Uint8Array(11);
	const view = new DataView(out.buffer);
	out[0] = RD.MOUSE;
	out[1] = input.kind;
	out[2] = input.button & 0xff;
	view.setUint16(3, Math.max(0, Math.min(65535, Math.round(input.x))), true);
	view.setUint16(5, Math.max(0, Math.min(65535, Math.round(input.y))), true);
	view.setInt16(7, Math.max(-32768, Math.min(32767, Math.round(input.wheelX))), true);
	view.setInt16(9, Math.max(-32768, Math.min(32767, Math.round(input.wheelY))), true);
	return out;
}

export function decodeMouse(frame: Uint8Array): MouseInput | undefined {
	if (frame.length < 11 || frame[0] !== RD.MOUSE) return;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const kind = frame[1];
	if (kind !== 0 && kind !== 1 && kind !== 2 && kind !== 3) return;
	return {
		kind,
		button: frame[2]!,
		x: view.getUint16(3, true),
		y: view.getUint16(5, true),
		wheelX: view.getInt16(7, true),
		wheelY: view.getInt16(9, true),
	};
}

export function encodeKey(input: KeyInput): Uint8Array {
	const out = new Uint8Array(7);
	const view = new DataView(out.buffer);
	out[0] = RD.KEY;
	out[1] = input.down ? 1 : 0;
	view.setUint16(2, input.scancode & 0xffff, true);
	out[4] = input.extended ? 1 : 0;
	view.setUint16(5, input.vk & 0xffff, true);
	return out;
}

export function decodeKey(frame: Uint8Array): KeyInput | undefined {
	if (frame.length < 7 || frame[0] !== RD.KEY) return;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	return {
		down: frame[1] === 1,
		scancode: view.getUint16(2, true),
		extended: frame[4] === 1,
		vk: view.getUint16(5, true),
	};
}

export function encodeU32Frame(type: number, value: number): Uint8Array {
	const out = new Uint8Array(5);
	out[0] = type;
	new DataView(out.buffer).setUint32(1, value >>> 0, true);
	return out;
}

export function decodeU32Frame(frame: Uint8Array): number | undefined {
	if (frame.length < 5) return;
	return new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1, true);
}

export interface ParsedH264Frame {
	keyframe: boolean;
	seq: number;
	tsMs: number;
	width: number;
	height: number;
	data: Uint8Array;
}

export function parseH264Frame(frame: Uint8Array): ParsedH264Frame | undefined {
	if (frame.length < 14 || frame[0] !== RD.H264) return;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	return {
		keyframe: (frame[1]! & 1) !== 0,
		seq: view.getUint32(2, true),
		tsMs: view.getUint32(6, true),
		width: view.getUint16(10, true),
		height: view.getUint16(12, true),
		data: frame.subarray(14),
	};
}

export interface ParsedPngFrame {
	fullFrame: boolean;
	seq: number;
	x: number;
	y: number;
	width: number;
	height: number;
	png: Uint8Array;
}

export function parsePngFrame(frame: Uint8Array): ParsedPngFrame | undefined {
	if (frame.length < 14 || frame[0] !== RD.PNG) return;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	return {
		fullFrame: (frame[1]! & 1) !== 0,
		seq: view.getUint32(2, true),
		x: view.getUint16(6, true),
		y: view.getUint16(8, true),
		width: view.getUint16(10, true),
		height: view.getUint16(12, true),
		png: frame.subarray(14),
	};
}

export interface ParsedCursorFrame {
	visible: boolean;
	hasShape: boolean;
	x: number;
	y: number;
	width?: number;
	height?: number;
	hotX?: number;
	hotY?: number;
	png?: Uint8Array;
}

export function parseCursorFrame(frame: Uint8Array): ParsedCursorFrame | undefined {
	if (frame.length < 10 || frame[0] !== RD.CURSOR) return;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const flags = frame[1]!;
	const base: ParsedCursorFrame = {
		visible: (flags & 1) !== 0,
		hasShape: (flags & 2) !== 0,
		x: view.getInt32(2, true),
		y: view.getInt32(6, true),
	};
	if (base.hasShape && frame.length >= 18) {
		base.width = view.getUint16(10, true);
		base.height = view.getUint16(12, true);
		base.hotX = view.getUint16(14, true);
		base.hotY = view.getUint16(16, true);
		base.png = frame.subarray(18);
	}
	return base;
}

/** Extract the WebCodecs avc1.PPCCLL codec string from the first SPS NALU in an Annex-B bitstream. */
export function h264CodecStringFromAnnexB(data: Uint8Array): string | undefined {
	for (let i = 0; i + 4 < data.length; i++) {
		let start = -1;
		if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) start = i + 3;
		else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) start = i + 4;
		if (start < 0 || start + 3 >= data.length) continue;
		const nalType = data[start]! & 0x1f;
		if (nalType === 7) {
			const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
			return `avc1.${hex(data[start + 1]!)}${hex(data[start + 2]!)}${hex(data[start + 3]!)}`;
		}
	}
	return undefined;
}

export interface ScanMapping { scancode: number; extended?: boolean; vk?: number }

/** Physical DOM KeyboardEvent.code -> Windows PS/2 Set 1 scan code (and extended E0 flag). */
export const DOM_CODE_TO_SCANCODE: Readonly<Record<string, ScanMapping>> = {
	Escape: { scancode: 0x01, vk: 0x1b },
	Digit1: { scancode: 0x02, vk: 0x31 }, Digit2: { scancode: 0x03, vk: 0x32 }, Digit3: { scancode: 0x04, vk: 0x33 },
	Digit4: { scancode: 0x05, vk: 0x34 }, Digit5: { scancode: 0x06, vk: 0x35 }, Digit6: { scancode: 0x07, vk: 0x36 },
	Digit7: { scancode: 0x08, vk: 0x37 }, Digit8: { scancode: 0x09, vk: 0x38 }, Digit9: { scancode: 0x0a, vk: 0x39 },
	Digit0: { scancode: 0x0b, vk: 0x30 }, Minus: { scancode: 0x0c, vk: 0xbd }, Equal: { scancode: 0x0d, vk: 0xbb },
	Backspace: { scancode: 0x0e, vk: 0x08 }, Tab: { scancode: 0x0f, vk: 0x09 },
	KeyQ: { scancode: 0x10, vk: 0x51 }, KeyW: { scancode: 0x11, vk: 0x57 }, KeyE: { scancode: 0x12, vk: 0x45 },
	KeyR: { scancode: 0x13, vk: 0x52 }, KeyT: { scancode: 0x14, vk: 0x54 }, KeyY: { scancode: 0x15, vk: 0x59 },
	KeyU: { scancode: 0x16, vk: 0x55 }, KeyI: { scancode: 0x17, vk: 0x49 }, KeyO: { scancode: 0x18, vk: 0x4f },
	KeyP: { scancode: 0x19, vk: 0x50 }, BracketLeft: { scancode: 0x1a, vk: 0xdb }, BracketRight: { scancode: 0x1b, vk: 0xdd },
	Enter: { scancode: 0x1c, vk: 0x0d }, ControlLeft: { scancode: 0x1d, vk: 0xa2 },
	KeyA: { scancode: 0x1e, vk: 0x41 }, KeyS: { scancode: 0x1f, vk: 0x53 }, KeyD: { scancode: 0x20, vk: 0x44 },
	KeyF: { scancode: 0x21, vk: 0x46 }, KeyG: { scancode: 0x22, vk: 0x47 }, KeyH: { scancode: 0x23, vk: 0x48 },
	KeyJ: { scancode: 0x24, vk: 0x4a }, KeyK: { scancode: 0x25, vk: 0x4b }, KeyL: { scancode: 0x26, vk: 0x4c },
	Semicolon: { scancode: 0x27, vk: 0xba }, Quote: { scancode: 0x28, vk: 0xde }, Backquote: { scancode: 0x29, vk: 0xc0 },
	ShiftLeft: { scancode: 0x2a, vk: 0xa0 }, Backslash: { scancode: 0x2b, vk: 0xdc },
	KeyZ: { scancode: 0x2c, vk: 0x5a }, KeyX: { scancode: 0x2d, vk: 0x58 }, KeyC: { scancode: 0x2e, vk: 0x43 },
	KeyV: { scancode: 0x2f, vk: 0x56 }, KeyB: { scancode: 0x30, vk: 0x42 }, KeyN: { scancode: 0x31, vk: 0x4e },
	KeyM: { scancode: 0x32, vk: 0x4d }, Comma: { scancode: 0x33, vk: 0xbc }, Period: { scancode: 0x34, vk: 0xbe },
	Slash: { scancode: 0x35, vk: 0xbf }, ShiftRight: { scancode: 0x36, vk: 0xa1 },
	NumpadMultiply: { scancode: 0x37, vk: 0x6a }, AltLeft: { scancode: 0x38, vk: 0xa4 }, Space: { scancode: 0x39, vk: 0x20 },
	CapsLock: { scancode: 0x3a, vk: 0x14 },
	F1: { scancode: 0x3b, vk: 0x70 }, F2: { scancode: 0x3c, vk: 0x71 }, F3: { scancode: 0x3d, vk: 0x72 },
	F4: { scancode: 0x3e, vk: 0x73 }, F5: { scancode: 0x3f, vk: 0x74 }, F6: { scancode: 0x40, vk: 0x75 },
	F7: { scancode: 0x41, vk: 0x76 }, F8: { scancode: 0x42, vk: 0x77 }, F9: { scancode: 0x43, vk: 0x78 },
	F10: { scancode: 0x44, vk: 0x79 }, NumLock: { scancode: 0x45, extended: true, vk: 0x90 }, ScrollLock: { scancode: 0x46, vk: 0x91 },
	Numpad7: { scancode: 0x47, vk: 0x67 }, Numpad8: { scancode: 0x48, vk: 0x68 }, Numpad9: { scancode: 0x49, vk: 0x69 },
	NumpadSubtract: { scancode: 0x4a, vk: 0x6d }, Numpad4: { scancode: 0x4b, vk: 0x64 }, Numpad5: { scancode: 0x4c, vk: 0x65 },
	Numpad6: { scancode: 0x4d, vk: 0x66 }, NumpadAdd: { scancode: 0x4e, vk: 0x6b }, Numpad1: { scancode: 0x4f, vk: 0x61 },
	Numpad2: { scancode: 0x50, vk: 0x62 }, Numpad3: { scancode: 0x51, vk: 0x63 }, Numpad0: { scancode: 0x52, vk: 0x60 },
	NumpadDecimal: { scancode: 0x53, vk: 0x6e }, IntlBackslash: { scancode: 0x56, vk: 0xe2 },
	F11: { scancode: 0x57, vk: 0x7a }, F12: { scancode: 0x58, vk: 0x7b },
	NumpadEnter: { scancode: 0x1c, extended: true, vk: 0x0d },
	ControlRight: { scancode: 0x1d, extended: true, vk: 0xa3 },
	NumpadDivide: { scancode: 0x35, extended: true, vk: 0x6f },
	PrintScreen: { scancode: 0x37, extended: true, vk: 0x2c },
	AltRight: { scancode: 0x38, extended: true, vk: 0xa5 },
	Home: { scancode: 0x47, extended: true, vk: 0x24 },
	ArrowUp: { scancode: 0x48, extended: true, vk: 0x26 },
	PageUp: { scancode: 0x49, extended: true, vk: 0x21 },
	ArrowLeft: { scancode: 0x4b, extended: true, vk: 0x25 },
	ArrowRight: { scancode: 0x4d, extended: true, vk: 0x27 },
	End: { scancode: 0x4f, extended: true, vk: 0x23 },
	ArrowDown: { scancode: 0x50, extended: true, vk: 0x28 },
	PageDown: { scancode: 0x51, extended: true, vk: 0x22 },
	Insert: { scancode: 0x52, extended: true, vk: 0x2d },
	Delete: { scancode: 0x53, extended: true, vk: 0x2e },
	MetaLeft: { scancode: 0x5b, extended: true, vk: 0x5b },
	OSLeft: { scancode: 0x5b, extended: true, vk: 0x5b },
	MetaRight: { scancode: 0x5c, extended: true, vk: 0x5c },
	OSRight: { scancode: 0x5c, extended: true, vk: 0x5c },
	ContextMenu: { scancode: 0x5d, extended: true, vk: 0x5d },
	Pause: { scancode: 0x45, vk: 0x13 },
	AudioVolumeMute: { scancode: 0x20, extended: true, vk: 0xad },
	AudioVolumeDown: { scancode: 0x2e, extended: true, vk: 0xae },
	AudioVolumeUp: { scancode: 0x30, extended: true, vk: 0xaf },
	MediaTrackNext: { scancode: 0x19, extended: true, vk: 0xb0 },
	MediaTrackPrevious: { scancode: 0x10, extended: true, vk: 0xb1 },
	MediaStop: { scancode: 0x24, extended: true, vk: 0xb2 },
	MediaPlayPause: { scancode: 0x22, extended: true, vk: 0xb3 },
};
