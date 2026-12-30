import { useEffect, useRef, useState } from "react";
import type { DashboardAnswer } from "../shared/dashboards.ts";
import { decodeBase64 } from "./blob-pool.ts";
import { api } from "./connection.ts";
import { Loading } from "./loading.tsx";

/** The frame's page (host dashboard-frame.ts) says it is ready within this long, or can't be opened here. */
const READY_MS = 20_000;
/** Of the 32 requests a connection carries at once, those left to Desk itself keep it answering while a page loads. */
const AT_ONCE = 8;

function encodeBase64(bytes: Uint8Array): string {
	let text = "";
	for (let start = 0; start < bytes.length; start += 0x8000) text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
	return btoa(text);
}

/**
 * A dashboard of another computer, in a page at `site` that asks for each of its files here. What it asks is passed
 * to that dashboard and nowhere else, so its page can reach no more than it could at home.
 */
export function RemoteDashboard({ site, computer, dashboard, name, path, sandbox }: {
	site: string; computer: string; dashboard: string; name: string; path: string; sandbox: string;
}) {
	const frame = useRef<HTMLIFrameElement>(null);
	const [shown, setShown] = useState(false), [error, setError] = useState("");
	useEffect(() => {
		let going = 0, closed = false;
		const waiting: (() => void)[] = [];
		const say = (message: unknown, transfer: Transferable[] = []) => { if (!closed) frame.current?.contentWindow?.postMessage(message, site, transfer); };
		const late = setTimeout(() => setError("Its page didn't open. Reload Desk, and try again."), READY_MS);
		const ask = async (id: unknown, request: { method: string; path: string; headers: Record<string, string>; body?: ArrayBuffer }) => {
			if (going >= AT_ONCE) await new Promise<void>(resolve => waiting.push(resolve));
			if (closed) return;
			going++;
			try {
				const { method, path, headers, body } = request;
				const answer = await api<DashboardAnswer>("/dashboards/request", { key: dashboard, method, path, headers, ...(body ? { body: encodeBase64(new Uint8Array(body)) } : {}) }, computer);
				const { buffer } = decodeBase64(answer.body);
				say({ type: "answer", id, status: answer.status, headers: answer.headers, body: buffer }, [buffer as ArrayBuffer]);
			} catch (failure) { say({ type: "answer", id, error: failure instanceof Error ? failure.message : String(failure) }); }
			finally { going--; waiting.shift()?.(); }
		};
		const listen = (event: MessageEvent) => {
			if (event.source !== frame.current?.contentWindow || event.origin !== site) return;
			const message = event.data;
			if (message?.type === "ready") { clearTimeout(late); say({ type: "open", path }); }
			else if (message?.type === "shown") setShown(true);
			else if (message?.type === "failed") { clearTimeout(late); setError(`This browser can't show it here: ${String(message.error)}`); }
			else if (message?.type === "request" && message.request && typeof message.request === "object") void ask(message.id, message.request);
		};
		addEventListener("message", listen);
		return () => { closed = true; clearTimeout(late); removeEventListener("message", listen); for (const next of waiting) next(); };
	}, [site, computer, dashboard, path]);
	return <div className="dashboard-remote">
		{error ? <p role="alert" className="error-text dashboard-error">{error}</p> : !shown && <div className="dashboard-off"><Loading label={`Opening ${name}…`} /></div>}
		<iframe ref={frame} title={name} src={`${site}/.desk/dashboard.html`} className={shown && !error ? undefined : "pending"} sandbox={sandbox} allow="clipboard-read; clipboard-write; fullscreen" />
	</div>;
}
