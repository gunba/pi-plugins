import { createContext, useContext, useEffect, useReducer, useRef, useState } from "react";
import type { FileInfo, FileReference } from "../shared/files.ts";
import { PAGE_ANSWER_LIMIT, type PageState } from "../shared/pages.ts";
import { shownUrl } from "../../../pi-show/extensions/links.ts";
import { api } from "./connection.ts";
import { fileBlob } from "./file-view.tsx";
import { HOUR_MINUTE, localDateTime } from "./local-format.ts";
import { PageSaving } from "./page-saving.ts";
import { useReferenceQuery } from "./reference-origin.tsx";

/** Sends text to the open conversation as Jordan's message. */
export const SendText = createContext<((text: string) => Promise<void>) | undefined>(undefined);

/** Pages that keep something, by conversation and file, for the life of this window. */
const kept = new Map<string, PageSaving>();

/** Desk's colours as the frame takes them (public/sandbox.html). */
export function colours(): string {
	const style = getComputedStyle(document.documentElement);
	return ["bg", "surface", "border", "text", "muted", "accent", "accent-soft", "hover", "danger"].map(name => `--${name}:${style.getPropertyValue(`--${name}`)};`).join("")
		+ `--scheme:${document.documentElement.dataset.theme === "dark" ? "dark" : "light"};`;
}

/**
 * An HTML page the agent showed, live: Desk's sandbox page (public/sandbox.html) runs it with an opaque origin and no
 * network access, and reports its height so the frame fits it. A page can keep what Jordan does on it, and offer an
 * answer: Desk shows its text under the page with a Send button of its own, so only Jordan can send it, and sends what
 * he read.
 */
export function HtmlPage({ session, file, title, large }: { session: string; file: FileReference; title: string; large?: boolean }) {
	const origin = useReferenceQuery(), send = useContext(SendText), frame = useRef<HTMLIFrameElement>(null);
	const [page, setPage] = useState<{ html: string; version: string; saving?: PageSaving }>();
	const [error, setError] = useState(""), [height, setHeight] = useState(160);
	const [answer, setAnswer] = useState(""), [sending, setSending] = useState(false), [failed, setFailed] = useState("");
	const [, redraw] = useReducer((count: number) => count + 1, 0);
	/** The state the frame has. */
	const held = useRef<Record<string, unknown>>(undefined);
	const saving = page?.saving;
	useEffect(() => {
		const controller = new AbortController();
		void (async () => {
			try {
				const info = await api<FileInfo>(`/sessions/${session}/files/${file.id}?${origin}`);
				if (info.kind !== "text") throw new Error("Not a text file.");
				const html = await (await fileBlob(session, info, origin, controller.signal, () => {})).text();
				let saving: PageSaving | undefined;
				if (/\bdesk\b/.test(html)) {
					const key = `${session}\n${info.path}`, request: PageSaving["request"] = body => api<PageState>(`/sessions/${session}/files/${file.id}/state?${origin}`, body);
					saving = kept.get(key) ?? new PageSaving(request);
					saving.request = request; kept.set(key, saving);
					// A page still shows when what it kept can't be read; saving says why if that goes on.
					await saving.load().catch(() => {});
				}
				if (!controller.signal.aborted) { setAnswer(""); setPage({ html, version: info.version, saving }); }
			} catch (error) { if (!controller.signal.aborted) setError(String(error)); }
		})();
		return () => controller.abort();
	}, [session, file.id, origin]);
	const post = (message: unknown) => frame.current?.contentWindow?.postMessage(message, "*");
	useEffect(() => {
		if (!saving) return;
		const view = frame, stop = saving.view(view, () => {
			if (held.current !== saving.state) { held.current = saving.state; post({ type: "state", state: saving.state }); }
			redraw();
		});
		// Another device may have changed the page meanwhile.
		const back = () => { if (document.visibilityState === "visible") void saving.load().catch(() => {}); else void saving.flush(); };
		document.addEventListener("visibilitychange", back);
		return () => { document.removeEventListener("visibilitychange", back); stop(); };
	}, [saving]);
	useEffect(() => {
		const heard = (event: MessageEvent) => {
			const data = event.data as { type?: unknown; height?: unknown; changes?: unknown; text?: unknown; url?: unknown } | null;
			if (!frame.current || event.source !== frame.current.contentWindow || !data) return;
			if (data.type === "height" && typeof data.height === "number" && Number.isFinite(data.height))
				setHeight(Math.min(Math.max(Math.ceil(data.height), 60), large || matchMedia("(max-width:1279px)").matches ? 4000 : 640));
			if (data.type === "save" && saving && data.changes && typeof data.changes === "object") {
				saving.change(data.changes as Record<string, unknown>, frame); held.current = saving.state;
			}
			if (data.type === "answer" && typeof data.text === "string") { setAnswer(data.text.trim()); setFailed(""); }
			if (data.type === "open" && typeof data.url === "string" && navigator.userActivation?.isActive !== false) {
				const href = shownUrl(data.url);
				if (href) Object.assign(document.createElement("a"), { href, target: "_blank", rel: "noopener noreferrer" }).click();
			}
		};
		addEventListener("message", heard);
		return () => removeEventListener("message", heard);
	}, [large, saving]);
	useEffect(() => {
		const observer = new MutationObserver(() => post({ type: "colours", colours: colours() }));
		observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
		return () => observer.disconnect();
	}, []);
	if (!page) return <p className="muted">{error || "Loading page…"}</p>;
	const sent = saving?.sent?.text === answer ? saving.sent : undefined, tooLong = answer.length > PAGE_ANSWER_LIMIT;
	const submit = async () => {
		setSending(true); setFailed("");
		try {
			await send!(`From the page “${title}”:\n\n${answer}`);
			await saving?.answered(answer).catch(() => {});
		} catch (error) { setFailed(error instanceof Error ? error.message : String(error)); }
		finally { setSending(false); }
	};
	return <>
		<iframe key={page.version} ref={frame} className="shown-html" src="/sandbox.html" sandbox="allow-scripts" title={file.name} style={{ height }}
			onLoad={() => { held.current = saving?.state; post({ type: "render", html: page.html, state: saving?.state, colours: colours() }); }} />
		{saving?.error && <p className="error-text page-unsaved" role="alert">What you did here isn’t saved yet; Desk keeps trying. ({saving.error})</p>}
		{answer && <div className="page-answer">
			<p className="page-answer-text">{answer}</p>
			<div className="page-answer-actions">
				{failed ? <span className="error-text" role="alert">{failed}</span> : tooLong ? <span className="error-text">This answer is too long to send.</span>
					: sent && <small className="muted">Sent {localDateTime(sent.at, { day: "numeric", month: "short", ...HOUR_MINUTE })}</small>}
				<button type="button" className={sent ? undefined : "primary"} disabled={!send || sending || tooLong} onClick={() => void submit()}>
					{sending ? "Sending…" : sent ? "Send again" : "Send"}</button>
			</div>
		</div>}
	</>;
}
