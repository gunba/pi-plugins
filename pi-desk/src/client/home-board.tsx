import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { shownUrl } from "../../../pi-show/extensions/links.ts";
import type { HomeApp, HomeWatch, HomeWork } from "../shared/home.ts";
import { useConfirmation } from "./confirmation.tsx";
import { applyChange, headingLevel, outline, shownText, subtreeEnd, type PageChange } from "./home-lines.ts";
import { useLines, type SavePage } from "./home-saving.ts";
import { colours } from "./html-page.tsx";
import { Modal } from "./surfaces.tsx";

/** Home labels a job's watch with the job and the path of its instructions (home-extension.ts); people see the job. */
export const watchTitle = (title: string) => title.replace(/\s*[—:-]\s*~?\/\S+$/, "") || title;
/** Where the page leaves room for the conversation, from the top left of the area below Desk's bar. */
export interface ChatPlace { x: number; y: number; width: number; height: number }
/** How long a page may take to say it is ready before the last version that worked is shown instead. */
const READY_MS = 10_000;
/** The date and time an item leads with: "**Tue 5 Jan 2027, 11 am:** ". */
const lead = (text: string | undefined) => /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?\*\*([^*]+):\*\*/.exec(text ?? "")?.[1];

interface Props {
	/** Whether Home is the page on show: behind another, an open dialog would cover that page. */
	visible: boolean;
	/** Called when the page is on the screen, or can't be drawn. */
	loaded: () => void;
	page: string; version?: string; work: HomeWork[]; watches: HomeWatch[];
	/** The dashboard's files; absent until they have arrived. */
	app?: HomeApp;
	/** Saves the tasks file; absent while it can't change. */
	save?: SavePage;
	/** Whether the page should leave room for the conversation, and where it did. */
	chat: boolean; place: (place: ChatPlace | undefined) => void;
	open: (work: Pick<HomeWork, "id" | "computer" | "view">) => void; openWatches: () => void;
	/** Sends Jordan's message to Home, or to another conversation. */
	ask: (text: string) => Promise<void>; send: (to: Pick<HomeWork, "id" | "computer">, text: string) => Promise<void>;
	/** Offers a new conversation with this text in its message box; resolves to whether he created it. */
	start: (text: string) => Promise<boolean>;
	/** Keeps what Jordan did on the page that isn't a task. */
	keep: (changes: Record<string, unknown>) => Promise<void>;
	/** Says whether this version of the page worked here. */
	report: (version: string, error?: string) => void;
}

/**
 * Home's dashboard: the page that the Home conversation keeps, run in Desk's sandbox frame (public/sandbox.html), which
 * can load nothing and reach nothing. Desk gives it the tasks file as an outline, the live work and the jobs' data, and
 * carries out the actions listed in act below. Changes to tasks are made here, on the file's lines, so the page never
 * writes the file itself. What sends a message or opens something needs a click or key press of Jordan's.
 */
export const HomeBoard = memo(function HomeBoard({ visible, loaded, page, version, work, watches, app: newest, save, chat, place, open, openWatches, ask, send, start, keep, report }: Props) {
	const { lines, apply, current } = useLines(page, version, save);
	const frame = useRef<HTMLIFrameElement>(null), ready = useRef(false), failed = useRef<string>(undefined);
	const [draft, setDraft] = useState<string>(), [stuck, setStuck] = useState<string>(), [typing, setTyping] = useState(false);
	// Loading a new version of the page would lose what Jordan is typing in this one, so it waits for him.
	const held = useRef(newest);
	if (!typing || held.current?.version === newest?.version) held.current = newest;
	const app = held.current;
	const confirmation = useConfirmation("home");
	const side = useSideWidth();
	const tasks = useMemo(() => outline(lines), [lines]);
	const shownWatches = useMemo(() => watches.map(watch => ({ ...watch, title: watchTitle(watch.title) })), [watches]);
	const input = useMemo(() => ({ tasks, work, watches: shownWatches, editable: !!save && !!version, chat, side, data: app?.data ?? {}, pictures: app?.pictures ?? {}, state: app?.state ?? {} }),
		[tasks, work, shownWatches, save, version, chat, side, app]);
	const given = useRef<Partial<typeof input>>({});
	const post = (message: unknown) => frame.current?.contentWindow?.postMessage(message, "*");
	// Only what changed goes to the page: the pictures are large and seldom change.
	useEffect(() => {
		if (!given.current.tasks) return;
		const changed = Object.fromEntries(Object.entries(input).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(given.current[key as keyof typeof input])));
		given.current = input;
		if (Object.keys(changed).length) post({ type: "input", input: changed });
	}, [input]);

	/** The page's last change, which it can take back while nothing has changed since. */
	const last = useRef<{ before: string[]; after: string[] }>(undefined);
	/** Saves a change and tells Home when it moved something that has a reminder, which only Home can move. */
	const change = async (details: PageChange) => {
		const before = current(), next = applyChange(before, details);
		if (!next) throw Error("That line was changed meanwhile, so nothing was saved. Try again on the page as it is now.");
		if (next.lines.length !== before.length || next.lines.some((text, index) => text !== before[index])) {
			if (!await apply(next.lines)) throw Error("This wasn't saved. The page shows what is in the file.");
			last.current = { before, after: next.lines };
			if (details.kind === "text" && next.at !== undefined) {
				const was = lead(details.original), now = lead(next.lines[next.at - 1]), notes = next.lines.slice(next.at - 1, subtreeEnd(next.lines, next.at)).join("\n");
				if (was !== now && /<!--[^>]*\breminder\b/i.test(notes))
					await ask("On the page I changed the date of “" + (shownText(next.lines[next.at - 1]!.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(?:\*\*[^*]+:\*\*\s*)?/, ""))?.shown ?? "a task") + "” from " + (was ?? "none") + " to " + (now ?? "none") + ". Move its reminder to match.").catch(() => {});
			}
		}
		return { line: next.at, original: next.at === undefined ? undefined : next.lines[next.at - 1] };
	};
	const active = () => navigator.userActivation?.isActive !== false;
	const text = (value: unknown) => { if (typeof value !== "string" || !value.trim()) throw Error("There is nothing to send."); return value.slice(0, 32_000); };
	const conversation = (value: unknown) => {
		const { id, computer } = (value ?? {}) as Partial<HomeWork>, found = work.find(item => item.id === id && (item.computer ?? "") === (computer ?? ""));
		if (!found) throw Error("That conversation is no longer listed.");
		return found;
	};
	/** What the page may ask for. */
	const act = async (name: unknown, given: unknown): Promise<unknown> => {
		const details = (given ?? {}) as Record<string, unknown>;
		if (name === "change") {
			if (!save) throw Error("The tasks can't be changed while Home's computer is offline.");
			const wanted = details as unknown as PageChange;
			if (wanted.kind === "delete" && headingLevel(wanted.original)) {
				const items = applyChange(current(), wanted)?.items ?? 0;
				if (items && !await confirmation.request({ title: "Delete this heading?", context: wanted.original.replace(/^#+\s*/, ""), accept: "Delete",
					body: <p>{items === 1 ? "The task under it goes" : "The " + items + " tasks and notes under it go"} with it.</p> })) return undefined;
			}
			return change(wanted);
		}
		if (name === "undo") {
			if (!last.current || current().join("\n") !== last.current.after.join("\n")) throw Error("The tasks have changed since, so this can't be undone here.");
			const { before } = last.current; last.current = undefined;
			if (!await apply(before)) throw Error("This wasn't saved. The page shows what is in the file.");
			return undefined;
		}
		if (name === "file") { setDraft(current().join("\n")); return undefined; }
		if (name === "watches") { openWatches(); return undefined; }
		if (name === "open") { open(typeof details.view === "string" ? { ...conversation(details), view: details.view } : conversation(details)); return undefined; }
		if (!active()) throw Error("Only a click of yours can send something.");
		if (name === "ask") return ask(text(details.text));
		if (name === "send") return send(conversation(details.to), text(details.text));
		if (name === "start") return start(text(details.text));
		throw Error("Desk has no action called " + String(name) + ".");
	};
	const latest = useRef({ act, app, keep, place, report, loaded }); latest.current = { act, app, keep, place, report, loaded };
	useEffect(() => {
		const heard = (event: MessageEvent) => {
			const data = event.data as Record<string, unknown> | null, { app } = latest.current;
			if (!frame.current || event.source !== frame.current.contentWindow || !data) return;
			if (data.type === "act" && data.name === "place") {
				const at = data.details as ChatPlace | null;
				latest.current.place(at && [at.x, at.y, at.width, at.height].every(Number.isFinite) && at.width >= 240 && at.height >= 200 ? { ...at, y: at.y + frame.current.offsetTop } : undefined);
			} else if (data.type === "act") void latest.current.act(data.name, data.details).then(value => post({ type: "acted", id: data.id, value }),
				error => post({ type: "acted", id: data.id, error: error instanceof Error ? error.message : String(error) }));
			if (data.type === "save" && data.changes && typeof data.changes === "object") void latest.current.keep(data.changes as Record<string, unknown>).catch(() => {});
			if (data.type === "ready" && app && !ready.current) { ready.current = true; setStuck(undefined); if (!app.problem) latest.current.report(app.version); }
			if (data.type === "drawn") latest.current.loaded();
			if (data.type === "typing") setTyping(data.on === true);
			if (data.type === "failed" && app && !ready.current) failed.current = String(data.error);
			if (data.type === "key") window.dispatchEvent(new KeyboardEvent("keydown", { ...data, type: undefined, bubbles: true, cancelable: true } as KeyboardEventInit));
			if (data.type === "open" && typeof data.url === "string" && active()) {
				const href = shownUrl(data.url);
				if (href) Object.assign(document.createElement("a"), { href, target: "_blank", rel: "noopener noreferrer" }).click();
			}
		};
		addEventListener("message", heard);
		return () => removeEventListener("message", heard);
	}, []);
	useEffect(() => {
		const observer = new MutationObserver(() => post({ type: "colours", colours: colours() }));
		observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
		return () => observer.disconnect();
	}, []);
	const shown = app ? app.version + (app.problem ? ":before" : "") : "";
	// A page that never says it is ready is one Home broke. A hidden tab runs slowly, so it doesn't count there.
	useEffect(() => {
		if (!shown) return;
		ready.current = false; failed.current = undefined; setStuck(undefined); setTyping(false); latest.current.place(undefined);
		let waited = 0;
		const timer = setInterval(() => {
			if (ready.current) { clearInterval(timer); return; }
			if (document.hidden || (waited += 500) < (failed.current ? 1500 : READY_MS)) return;
			clearInterval(timer);
			const error = failed.current ?? "The page never called desk.ready().", { app, report, loaded } = latest.current;
			setStuck(error); loaded();
			if (app && !app.problem) report(app.version, error);
		}, 500);
		return () => clearInterval(timer);
	}, [shown]);

	const problem = app?.problem ?? stuck, notices: ReactNode[] = [];
	if (problem) notices.push(<div key="problem" className="home-notice" role="alert"><span>{app?.problem ? "Home’s last change to this page doesn’t work, so this is the version before it." : "This page didn’t finish loading."}</span>
		<small>{problem}</small><button type="button" className="quiet-action" onClick={() => void ask("The dashboard page you changed (" + "~/.pi/agent/home/page/index.html) doesn't work: " + problem + " Please fix it.").catch(() => {})}>Ask Home to fix it</button></div>);
	if (app?.broken?.length) notices.push(<div key="broken" className="home-notice" role="alert"><span>{app.broken.join(", ")} can’t be read, so what {app.broken.length === 1 ? "it holds" : "they hold"} isn’t shown.</span>
		<button type="button" className="quiet-action" onClick={() => void ask("These files of the dashboard aren't valid JSON: " + app.broken!.join(", ") + ". Please fix them.").catch(() => {})}>Ask Home to fix it</button></div>);
	return <div className="home-canvas">{notices}
		{app && <iframe key={shown} ref={frame} className="home-frame" src="/sandbox.html" sandbox="allow-scripts" title="Home"
			onLoad={() => { given.current = input; post({ type: "render", html: app.html, state: app.state, input, colours: colours() }); }} />}
		{visible && confirmation.dialog}
		{visible && draft !== undefined && <Modal title="Edit the tasks file" close={() => setDraft(undefined)} className="home-file">
			<textarea aria-label="Tasks file" spellCheck={false} value={draft} onChange={event => setDraft(event.target.value)} />
			<div className="dialog-actions"><button type="button" onClick={() => setDraft(undefined)}>Cancel</button>
				<button type="button" disabled={!save} onClick={() => { void apply(draft.split("\n")).then(saved => { if (saved) setDraft(undefined); }); }}>Save</button></div>
		</Modal>}
	</div>;
});

/** The width Jordan gave the side column (pane-width.ts sets it on the root element while he drags its edge). */
function useSideWidth(): number {
	const read = () => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--home-side")) || 346;
	const [width, setWidth] = useState(read);
	useEffect(() => {
		const observer = new MutationObserver(() => setWidth(read()));
		observer.observe(document.documentElement, { attributeFilter: ["style"] });
		return () => observer.disconnect();
	}, []);
	return width;
}
