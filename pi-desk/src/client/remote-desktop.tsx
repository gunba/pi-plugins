import { useCallback, useEffect, useRef, useState } from "react";
import {
	DOM_CODE_TO_SCANCODE,
	h264CodecStringFromAnnexB,
	type ParsedCursorFrame,
	type ParsedH264Frame,
	type ParsedPngFrame,
	type RemoteDesktopInfo,
	type RemoteDesktopStatus,
} from "../shared/remote-desktop.ts";
import { getRemoteDesktopContext } from "./connection.ts";
import { RemoteDesktopClient } from "./remote-desktop-client.ts";
import "./remote-desktop.css";

interface Props {
	computerId: string;
}

type Phase = "connecting-lan" | "connecting-relay" | "connected" | "disconnected";

declare global {
	interface Navigator {
		keyboard?: {
			lock?(keyCodes?: string[]): Promise<void>;
			unlock?(): void;
		};
	}
}

export default function RemoteDesktopPage({ computerId }: Props) {
	const ctx = getRemoteDesktopContext(computerId);
	const targetName = ctx?.targetName ?? "Remote computer";

	const [phase, setPhase] = useState<Phase>("connecting-lan");
	const [detail, setDetail] = useState("Connecting…");
	const [info, setInfo] = useState<RemoteDesktopInfo>();
	const [status, setStatus] = useState<RemoteDesktopStatus>({});
	const [rtt, setRtt] = useState<number>();
	const [fps, setFps] = useState(0);
	const [scale, setScale] = useState<"fit" | "native">("fit");
	const [fullscreen, setFullscreen] = useState(false);
	const [preventLock, setPreventLock] = useState(true);
	const [toolbarDocked, setToolbarDocked] = useState(false);
	const [toolbarOpen, setToolbarOpen] = useState(true);
	const [hasFrame, setHasFrame] = useState(false);
	const [attempt, setAttempt] = useState(0);

	const shellRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const clientRef = useRef<RemoteDesktopClient | undefined>(undefined);
	const decoderRef = useRef<VideoDecoder | undefined>(undefined);
	const decoderCodecRef = useRef<string>("");
	const decoderWaitingKeyRef = useRef(true);
	const decoderSwOnlyRef = useRef(false);
	const cursorUrlRef = useRef<string | undefined>(undefined);
	const lastClipboardRef = useRef<string>("");
	const frameCountRef = useRef(0);
	const pendingMoveRef = useRef<{ x: number; y: number } | undefined>(undefined);
	const moveRafRef = useRef<number>(0);

	useEffect(() => {
		document.title = `${targetName} · Pi Desk Remote`;
	}, [targetName]);

	// Auto-hide floating toolbar 2.5 seconds after the first frame arrives (click the top handle to reopen, or Dock to keep it above the screen).
	useEffect(() => {
		if (!hasFrame) return;
		const timer = setTimeout(() => setToolbarOpen(false), 2_500);
		return () => clearTimeout(timer);
	}, [hasFrame]);

	// Track FPS every second.
	useEffect(() => {
		const timer = setInterval(() => {
			setFps(frameCountRef.current);
			frameCountRef.current = 0;
		}, 1_000);
		return () => clearInterval(timer);
	}, []);

	const closeDecoder = useCallback(() => {
		const dec = decoderRef.current;
		decoderRef.current = undefined;
		decoderCodecRef.current = "";
		decoderWaitingKeyRef.current = true;
		if (dec && dec.state !== "closed") {
			try { dec.close(); } catch { /* ignore */ }
		}
	}, []);

	const renderVideoFrame = useCallback((vf: VideoFrame) => {
		const canvas = canvasRef.current;
		if (canvas) {
			if (canvas.width !== vf.displayWidth || canvas.height !== vf.displayHeight) {
				canvas.width = vf.displayWidth;
				canvas.height = vf.displayHeight;
			}
			const c = canvas.getContext("2d", { alpha: false });
			c?.drawImage(vf, 0, 0, canvas.width, canvas.height);
		}
		vf.close();
		frameCountRef.current++;
		setHasFrame(true);
	}, []);

	const handleH264 = useCallback((frame: ParsedH264Frame) => {
		if (typeof VideoDecoder !== "function") {
			clientRef.current?.sendAck(frame.seq);
			return;
		}
		if (frame.keyframe) {
			const codec = h264CodecStringFromAnnexB(frame.data) ?? "avc1.4d002a";
			if (!decoderRef.current || decoderRef.current.state === "closed" || decoderCodecRef.current !== codec) {
				closeDecoder();
				try {
					const dec = new VideoDecoder({
						output: vf => renderVideoFrame(vf),
						error: () => {
							decoderSwOnlyRef.current = true;
							closeDecoder();
							clientRef.current?.sendCommand("keyframe");
						},
					});
					dec.configure({
						codec,
						codedWidth: frame.width,
						codedHeight: frame.height,
						hardwareAcceleration: decoderSwOnlyRef.current ? "prefer-software" : "no-preference",
						optimizeForLatency: true,
						avc: { format: "annexb" },
					} as VideoDecoderConfig);
					decoderRef.current = dec;
					decoderCodecRef.current = codec;
					decoderWaitingKeyRef.current = false;
				} catch {
					closeDecoder();
					clientRef.current?.sendAck(frame.seq);
					return;
				}
			} else {
				decoderWaitingKeyRef.current = false;
			}
		} else if (decoderWaitingKeyRef.current || !decoderRef.current || decoderRef.current.state !== "configured") {
			clientRef.current?.sendAck(frame.seq);
			return;
		}

		try {
			const chunk = new EncodedVideoChunk({
				type: frame.keyframe ? "key" : "delta",
				timestamp: frame.tsMs * 1_000,
				data: frame.data,
			});
			decoderRef.current!.decode(chunk);
		} catch {
			decoderWaitingKeyRef.current = true;
			clientRef.current?.sendCommand("keyframe");
		}
		clientRef.current?.sendAck(frame.seq);
	}, [closeDecoder, renderVideoFrame]);

	const handlePng = useCallback((frame: ParsedPngFrame) => {
		const blob = new Blob([frame.png.slice()], { type: "image/png" });
		void createImageBitmap(blob).then(bitmap => {
			const canvas = canvasRef.current;
			if (canvas) {
				if (frame.fullFrame && (canvas.width !== frame.width || canvas.height !== frame.height)) {
					canvas.width = frame.width;
					canvas.height = frame.height;
				}
				const c = canvas.getContext("2d", { alpha: false });
				c?.drawImage(bitmap, frame.x, frame.y, frame.width, frame.height);
			}
			bitmap.close();
			frameCountRef.current++;
			setHasFrame(true);
		}).catch(() => {}).finally(() => {
			clientRef.current?.sendAck(frame.seq);
		});
	}, []);

	const handleCursor = useCallback((cursor: ParsedCursorFrame) => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		if (!cursor.visible) {
			canvas.style.cursor = "none";
			return;
		}
		if (cursor.hasShape && cursor.png && cursor.png.byteLength > 0) {
			if (cursorUrlRef.current) URL.revokeObjectURL(cursorUrlRef.current);
			const url = URL.createObjectURL(new Blob([cursor.png.slice()], { type: "image/png" }));
			cursorUrlRef.current = url;
			const hx = Math.min(cursor.hotX ?? 0, 128);
			const hy = Math.min(cursor.hotY ?? 0, 128);
			canvas.style.cursor = `url("${url}") ${hx} ${hy}, auto`;
		} else if (cursorUrlRef.current) {
			canvas.style.cursor = `url("${cursorUrlRef.current}"), auto`;
		} else {
			canvas.style.cursor = "default";
		}
	}, []);

	const handleClipboard = useCallback((text: string) => {
		lastClipboardRef.current = text;
		if (document.hasFocus() && navigator.clipboard?.writeText) {
			void navigator.clipboard.writeText(text).catch(() => {});
		}
	}, []);

	const pushLocalClipboard = useCallback(() => {
		if (!navigator.clipboard?.readText || !clientRef.current) return;
		void navigator.clipboard.readText().then(text => {
			if (text && text !== lastClipboardRef.current) {
				lastClipboardRef.current = text;
				clientRef.current?.sendClipboard(text);
			}
		}).catch(() => {});
	}, []);

	// An update restarts Desk on that computer, or the relay, for some seconds: the viewer comes back by itself.
	const lost = useRef(0);
	useEffect(() => {
		if (phase === "connected") lost.current = 0;
		if (phase !== "disconnected") return;
		const timer = setTimeout(() => setAttempt(a => a + 1), Math.min(1000 * 2 ** lost.current++, 15_000));
		return () => clearTimeout(timer);
	}, [phase, attempt]);

	// Connect / reconnect lifecycle.
	useEffect(() => {
		setHasFrame(false);
		setRtt(undefined);
		setStatus({});
		const client = new RemoteDesktopClient(computerId, {
			onPhase: (nextPhase, msg) => {
				setPhase(nextPhase);
				if (msg) setDetail(msg);
			},
			onInfo: nextInfo => {
				setInfo(nextInfo);
				setPreventLock(nextInfo.preventLock);
				const canvas = canvasRef.current;
				if (canvas && nextInfo.width > 0 && nextInfo.height > 0 && (canvas.width === 0 || canvas.height === 0)) {
					canvas.width = nextInfo.width;
					canvas.height = nextInfo.height;
				}
			},
			onH264: handleH264,
			onPng: handlePng,
			onCursor: handleCursor,
			onClipboard: handleClipboard,
			onStatus: nextStatus => {
				setStatus(prev => ({ ...prev, ...nextStatus }));
				if (typeof nextStatus.preventLock === "boolean") setPreventLock(nextStatus.preventLock);
			},
			onRtt: setRtt,
		});
		clientRef.current = client;
		void client.connect();

		return () => {
			client.close();
			if (clientRef.current === client) clientRef.current = undefined;
			closeDecoder();
			if (cursorUrlRef.current) {
				URL.revokeObjectURL(cursorUrlRef.current);
				cursorUrlRef.current = undefined;
			}
		};
	}, [computerId, attempt, handleH264, handlePng, handleCursor, handleClipboard, closeDecoder]);

	// Release held keys on window blur / tab hidden, and sync local clipboard on focus.
	useEffect(() => {
		const release = () => clientRef.current?.sendCommand("release-keys");
		const onVis = () => { if (document.hidden) release(); else pushLocalClipboard(); };
		window.addEventListener("blur", release);
		window.addEventListener("focus", pushLocalClipboard);
		document.addEventListener("visibilitychange", onVis);
		return () => {
			window.removeEventListener("blur", release);
			window.removeEventListener("focus", pushLocalClipboard);
			document.removeEventListener("visibilitychange", onVis);
		};
	}, [pushLocalClipboard]);

	// Fullscreen + Chrome Keyboard Lock lifecycle.
	useEffect(() => {
		const onFs = () => {
			const active = document.fullscreenElement === shellRef.current;
			setFullscreen(active);
			if (active) {
				void navigator.keyboard?.lock?.().catch(() => {});
			} else {
				navigator.keyboard?.unlock?.();
			}
		};
		document.addEventListener("fullscreenchange", onFs);
		return () => {
			document.removeEventListener("fullscreenchange", onFs);
			navigator.keyboard?.unlock?.();
		};
	}, []);

	// Coordinate mapping from pointer event to 0..65535 monitor coordinates.
	const mapPoint = (clientX: number, clientY: number): { x: number; y: number } | undefined => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const rect = canvas.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return;
		const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
		const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
		return { x: Math.round(nx * 65535), y: Math.round(ny * 65535) };
	};

	const flushMove = () => {
		moveRafRef.current = 0;
		const pt = pendingMoveRef.current;
		if (!pt) return;
		pendingMoveRef.current = undefined;
		clientRef.current?.sendMouse({ kind: 0, button: 0, x: pt.x, y: pt.y, wheelX: 0, wheelY: 0 });
	};

	const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		pendingMoveRef.current = pt;
		if (!moveRafRef.current) moveRafRef.current = requestAnimationFrame(flushMove);
	};

	const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
		e.preventDefault();
		if (toolbarOpen && !toolbarDocked) setToolbarOpen(false);
		canvasRef.current?.focus();
		e.currentTarget.setPointerCapture(e.pointerId);
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		clientRef.current?.sendMouse({ kind: 1, button: e.button, x: pt.x, y: pt.y, wheelX: 0, wheelY: 0 });
	};

	const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
		e.preventDefault();
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		clientRef.current?.sendMouse({ kind: 2, button: e.button, x: pt.x, y: pt.y, wheelX: 0, wheelY: 0 });
	};

	const onWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
		e.preventDefault();
		const pt = mapPoint(e.clientX, e.clientY);
		if (!pt) return;
		// Windows WHEEL_DELTA = 120; positive wheelY scrolls up, positive wheelX scrolls right.
		const scaleDelta = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 360 : 1;
		const wy = Math.max(-1200, Math.min(1200, Math.round((-e.deltaY * scaleDelta) * 1.2)));
		const wx = Math.max(-1200, Math.min(1200, Math.round((e.deltaX * scaleDelta) * 1.2)));
		clientRef.current?.sendMouse({ kind: 3, button: 0, x: pt.x, y: pt.y, wheelX: wx, wheelY: wy });
	};

	const sendDomKey = (e: React.KeyboardEvent<HTMLCanvasElement>, down: boolean) => {
		if (down && (e.ctrlKey || e.metaKey) && e.code === "KeyV") {
			pushLocalClipboard();
		}
		const mapped = DOM_CODE_TO_SCANCODE[e.code];
		if (!mapped) return;
		e.preventDefault();
		e.stopPropagation();
		clientRef.current?.sendKey({
			down,
			scancode: mapped.scancode,
			extended: !!mapped.extended,
			vk: mapped.vk ?? 0,
		});
	};

	const toggleFullscreen = () => {
		if (!shellRef.current) return;
		if (document.fullscreenElement === shellRef.current) {
			void document.exitFullscreen().catch(() => {});
		} else {
			void shellRef.current.requestFullscreen().catch(() => {});
		}
	};

	const togglePreventLock = () => {
		const next = !preventLock;
		setPreventLock(next);
		clientRef.current?.sendCommand("set-prevent-lock", next);
	};

	const switchMonitor = (index: number) => {
		clientRef.current?.sendConfig({ monitor: index, requestKeyframe: true });
	};

	const toolbarVisible = toolbarDocked || toolbarOpen || phase !== "connected";
	const routeLabel = info?.route === "lan" ? "LAN" : info?.route === "relay" ? "Relay" : phase === "connecting-lan" ? "LAN…" : "Relay…";
	const toolbarEl = (
		<div className={`rd-toolbar ${toolbarVisible ? "" : "rd-hidden"}`}>
			<span className="rd-title">{targetName}</span>
			<span className={`rd-pill ${info?.route === "lan" ? "rd-lan" : info?.route === "relay" ? "rd-relay" : ""}`}>
				{routeLabel}{rtt !== undefined ? ` · ${rtt} ms` : ""}
			</span>
			{hasFrame && <span className="rd-pill">{fps} fps</span>}
			{info && info.monitors.length > 1 && (
				<>
					<span className="rd-sep" />
					<select
						className="rd-select"
						aria-label="Monitor"
						value={info.activeMonitor}
						onChange={e => switchMonitor(Number(e.target.value))}
					>
						{info.monitors.map(m => (
							<option key={m.index} value={m.index}>
								Display {m.index + 1} ({m.width}×{m.height}){m.primary ? " ★" : ""}
							</option>
						))}
					</select>
				</>
			)}
			<span className="rd-sep" />
			<button className={`rd-btn ${scale === "fit" ? "rd-active" : ""}`} onClick={() => setScale(s => s === "fit" ? "native" : "fit")}>
				{scale === "fit" ? "Fit" : "1:1"}
			</button>
			<button
				className={`rd-btn ${preventLock ? "rd-active" : ""}`}
				onClick={togglePreventLock}
				title="Keep Windows from locking the screen while idle"
			>
				{preventLock ? "Prevent lock: On" : "Prevent lock: Off"}
			</button>
			<button className="rd-btn" onClick={() => clientRef.current?.sendCommand("keyframe")} title="Refresh crisp frame">
				Refresh
			</button>
			<button className={`rd-btn ${fullscreen ? "rd-active" : ""}`} onClick={toggleFullscreen}>
				{fullscreen ? "Exit fullscreen" : "Fullscreen"}
			</button>
			<button
				className={`rd-btn ${toolbarDocked ? "rd-active" : ""}`}
				onClick={() => { setToolbarDocked(d => !d); setToolbarOpen(false); }}
				title="Dock toolbar above the remote desktop instead of floating over it"
			>
				{toolbarDocked ? "Float" : "Dock"}
			</button>
			{!toolbarDocked && (
				<button className="rd-btn" onClick={() => setToolbarOpen(false)} title="Hide toolbar (click top handle to reopen)">
					Hide
				</button>
			)}
			<button className="rd-btn rd-danger" onClick={() => window.close()}>
				Close
			</button>
		</div>
	);

	return (
		<div className="rd-shell" ref={shellRef}>
			{toolbarDocked ? (
				<div className="rd-toolbar-dock">{toolbarEl}</div>
			) : (
				<div className="rd-toolbar-float">
					<button
						type="button"
						className="rd-toolbar-handle"
						aria-label={toolbarOpen ? "Hide remote desktop toolbar" : "Show remote desktop toolbar"}
						title={toolbarOpen ? "Hide toolbar" : "Show toolbar"}
						onClick={() => setToolbarOpen(o => !o)}
					/>
					{toolbarEl}
				</div>
			)}

			<div className={`rd-stage ${scale === "fit" ? "rd-scale-fit" : "rd-scale-native"}`}>
				<canvas
					ref={canvasRef}
					className="rd-canvas"
					tabIndex={0}
					onContextMenu={e => e.preventDefault()}
					onPointerMove={onPointerMove}
					onPointerDown={onPointerDown}
					onPointerUp={onPointerUp}
					onWheel={onWheel}
					onKeyDown={e => sendDomKey(e, true)}
					onKeyUp={e => sendDomKey(e, false)}
				/>
			</div>

			{(status.desktopLocked || status.warning) && phase === "connected" && (
				<div className="rd-banner" role="status">
					{status.warning || "Desktop is locked or showing a secure Windows prompt."}
				</div>
			)}

			{(phase !== "connected" || !hasFrame) && (
				<div className="rd-overlay">
					<h2>{targetName}</h2>
					<p>{phase === "connected" ? "Waiting for first screen frame…" : detail}{phase === "disconnected" && " Reconnecting by itself."}</p>
					{phase === "disconnected" && (
						<button className="rd-btn rd-active" onClick={() => setAttempt(a => a + 1)}>
							Reconnect now
						</button>
					)}
				</div>
			)}
		</div>
	);
}
