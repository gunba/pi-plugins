import { useEffect, useState } from "react";
import { Icon } from "./icons.tsx";
import { useVoiceCall, voiceCall, VOICES } from "./voice-call.ts";
import "./call-strip.css";

/** The most of what was last said that the strip shows: its end, which is what he is hearing. */
const CAPTION = 130;
const ending = (text: string) => text.length <= CAPTION ? text : `…${text.slice(text.indexOf(" ", text.length - CAPTION))}`;

/** The voice call under way, on every page of Desk: what it is doing, the words last said, and its controls. Empty without one. */
export function CallStrip() {
	const { call, notice } = useVoiceCall(), [now, setNow] = useState(Date.now);
	const on = !!call;
	useEffect(() => { if (!on) return; setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [on]);
	if (!call) return notice ? <section className="call-strip over" aria-label="Voice call"><p role="status">{notice}</p>
		<button type="button" className="icon-button" aria-label="Dismiss" onClick={() => voiceCall.dismiss()}><Icon name="close" /></button></section> : null;
	const seconds = Math.max(0, Math.floor((now - call.started) / 1000)), last = call.lines.filter(line => line.text).at(-1);
	const doing = call.phase === "connecting" ? "Connecting…" : call.phase === "reconnecting" ? "Reconnecting…" : call.speaking === "voice" ? "Speaking" : call.waiting ? "Working…" : call.muted ? "Muted" : "Listening";
	return <section className={`call-strip ${call.phase === "on" ? call.speaking ?? (call.waiting ? "waiting" : call.muted ? "muted" : "") : "away"}`} aria-label="Voice call with Home">
		<i aria-hidden="true" />
		<strong role="status">{doing}</strong>
		<time>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</time>
		<select aria-label="Voice" title="The voice you hear" value={call.voice} onChange={event => voiceCall.useVoice(event.target.value)}>{VOICES.map(voice => <option key={voice}>{voice}</option>)}</select>
		<button type="button" className={`icon-button${call.muted ? " selected" : ""}`} aria-pressed={call.muted} aria-label={call.muted ? "Turn the microphone on" : "Mute the microphone"} title={call.muted ? "Turn the microphone on" : "Mute the microphone"} onClick={() => voiceCall.mute()}><Icon name={call.muted ? "mic-off" : "mic"} /></button>
		<button type="button" className="icon-button call-end" aria-label="End the call" title="End the call" onClick={() => voiceCall.finish()}><Icon name="hang-up" /></button>
		{call.silent ? <button type="button" className="call-sound" onClick={() => voiceCall.unlock()}>Tap to hear Home</button>
			: last && <p>{last.who === "jordan" ? "You: " : ""}{ending(last.text)}</p>}
	</section>;
}
