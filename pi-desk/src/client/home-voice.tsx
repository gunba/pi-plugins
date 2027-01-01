import { useEffect, useMemo, useRef } from "react";
import type { HomeApp, HomeSnapshot, SpokenLine } from "../shared/home.ts";
import { withCallNote } from "../shared/dictation-note.ts";
import { api } from "./connection.ts";
import { boardChanges, homeBoard, homeSession, type Board } from "./home-call.ts";
import { HOUR_MINUTE, localTime } from "./local-format.ts";
import { canCall, useVoiceCall, voiceCall, type CallPartner } from "./voice-call.ts";

/** Changes to the page are told together, at most this often. */
const TELL_MS = 2_000;
/** Home is at rest for a moment between being opened and taking up a message, so it has finished only after this long. */
const REST_MS = 6_000;

/**
 * Home's side of a voice call: what the voice knows of the page, kept up to date while the call lasts; what it passes on,
 * which goes to Home as Jordan's message; and what Home writes, which the voice tells him. `talk` starts a call.
 */
export function useHomeCall({ snapshot, app, question, computer, online, accept }: {
	snapshot: HomeSnapshot; app: HomeApp | undefined; computer: string | undefined; online: boolean; accept: (next: HomeSnapshot) => void;
	/** Home waits for an answer that he can give only on the screen. */
	question: boolean;
}) {
	const { call } = useVoiceCall(), on = !!call;
	const latest = useRef({ snapshot, app, computer, accept }); latest.current = { snapshot, app, computer, accept };
	/** The page as the voice knows it, and the id of his last message from the call. */
	const told = useRef<Board>({}), asked = useRef<string>(undefined);
	const partner = useMemo<CallPartner>(() => ({
		name: "Home",
		session: (voice, earlier) => { const { snapshot, app } = latest.current; told.current = homeBoard(snapshot, app); return homeSession(told.current, snapshot, voice, earlier); },
		connect: async (sdp, session) => {
			const { computer } = latest.current;
			// Home may be asleep: opened now, it is up when he first asks for something.
			void api("/home/open", {}, computer).catch(() => {});
			return (await api<{ sdp: string }>("/voice", { sdp, session }, computer)).sdp;
		},
		ask: async (text, said) => {
			const id = asked.current = crypto.randomUUID(), lines = said.map(line => `${line.who === "jordan" ? "Jordan" : "Voice"}: ${line.text}`);
			latest.current.accept(await api<HomeSnapshot>("/home/messages", { id, text: withCallNote(text, lines), steer: true }, latest.current.computer));
		},
		keep: async record => { latest.current.accept(await api<HomeSnapshot>("/home/call", { ...record }, latest.current.computer)); },
	}), []);
	useEffect(() => { if (online && snapshot.revision) voiceCall.takeUp(partner); }, [online, !snapshot.revision]);
	useEffect(() => () => voiceCall.finish(), []);

	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => {
		if (!on || timer.current) return;
		const tell = () => {
			// The voice takes a change as the result of what he asked for, and would say it is done before Home says how it went.
			if (voiceCall.unanswered) { timer.current = setTimeout(tell, TELL_MS); return; }
			timer.current = undefined;
			const next = homeBoard(latest.current.snapshot, latest.current.app), changes = boardChanges(told.current, next);
			told.current = next; voiceCall.know(changes);
		};
		timer.current = setTimeout(tell, TELL_MS);
	}, [on, snapshot.page, snapshot.work, snapshot.watches, app]);

	const known = useRef<Set<string>>(undefined), rest = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => {
		const { messages, busy, error } = snapshot, before = known.current;
		known.current = on ? new Set(messages.map(message => message.id)) : undefined;
		if (!on || !before) return;
		const at = asked.current ? messages.findIndex(message => message.id === asked.current) : -1;
		messages.forEach((message, index) => {
			// One that stands before his message doesn't answer it.
			if (message.role === "assistant" && !before.has(message.id)) voiceCall.answer(message.text, at >= 0 && index > at);
		});
		clearTimeout(rest.current);
		if (busy || question || at < 0 || !voiceCall.waiting) return;
		if (!error && messages.slice(at + 1).some(message => message.role === "assistant")) voiceCall.settled();
		else rest.current = setTimeout(() => { voiceCall.answer(error ? "Home ran into an error. It is in the chat, under History." : "Home has finished, but wrote nothing about the result."); voiceCall.settled(); }, REST_MS);
	}, [on, snapshot, question]);
	useEffect(() => { if (on && question) voiceCall.answer("Home has a question that Jordan has to answer on the screen, in the chat, before it can go on."); }, [on, question]);

	return { call, talk: canCall && online && !on ? () => void voiceCall.start(partner) : undefined };
}

/** What was said on a call. */
export function CallLines({ lines }: { lines: readonly SpokenLine[] }) {
	return <dl className="call-lines">{lines.map((line, index) => line.text && <div key={index} className={line.who}><dt>{line.who === "jordan" ? "You" : "Home"}</dt><dd>{line.text}</dd></div>)}</dl>;
}
/** A call that is over, in Home's log. */
export function CallEntry({ title, started, lines }: { title: string; started: number; lines: readonly SpokenLine[] }) {
	return <details className="call-entry"><summary>{title}<small>{localTime(started, HOUR_MINUTE)}</small></summary><CallLines lines={lines} /></details>;
}
