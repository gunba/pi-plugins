import { useSyncExternalStore } from "react";
import type { CallRecord, SpokenLine } from "../shared/home.ts";

interface StartItem { type: "message"; role: "developer" | "user" | "assistant"; content: { type: "input_text" | "output_text"; text: string }[] }
/** A call's settings as OpenAI takes them (host voice.ts). One it doesn't know ends the call at its start. */
export interface CallSession { instructions: string; audio: { output: { voice: string } }; delegation: { type: "client" }; initial_items: StartItem[] }

/** The agent that a voice speaks for. */
export interface CallPartner {
	name: string;
	/** The settings of a call that starts now. `earlier` is what was said before the line dropped, if it did. */
	session(voice: string, earlier: SpokenLine[]): CallSession;
	/** OpenAI's answer to the browser's offer, through a computer that holds the ChatGPT sign-in. */
	connect(offer: string, session: CallSession): Promise<string>;
	/** Passes on what Jordan asked for, with what was said since the last time. The agent's words come back to answer(). */
	ask(text: string, said: SpokenLine[]): Promise<void>;
	keep(call: CallRecord): Promise<void>;
}

export interface CallState {
	phase: "connecting" | "on" | "reconnecting";
	started: number; muted: boolean; voice: string;
	/** Who is speaking. */
	speaking?: SpokenLine["who"];
	/** The agent is at work on something he asked for. */
	waiting: boolean;
	/** The browser plays no sound until he taps. */
	silent: boolean;
	lines: readonly SpokenLine[];
}

/** ChatGPT's own voices. The voices of OpenAI's API are refused on this route. */
export const VOICES = ["Arbor", "Breeze", "Cove", "Ember", "Juniper", "Maple", "Sol", "Spruce", "Vale"];
const VOICE = "pi-desk:voice", SAVED = "pi-desk:call";
const chosenVoice = () => { const saved = localStorage.getItem(VOICE); return VOICES.includes(saved ?? "") ? saved! : "Cove"; };

/** A forgotten call would use up his ChatGPT allowance. Setting something up can keep him quiet for long. */
const QUIET_MS = 15 * 60_000, WARN_MS = 45_000;
/** How long a dropped line is tried again, and how long one must have held for the next drop to count as new. */
const RETRY_FOR_MS = 120_000, HELD_MS = 20_000;
/** OpenAI takes at most this many bytes in one addition to what the voice knows. */
const PART_BYTES = 480;
/** The most of one answer that is read out. */
const ANSWER_LIMIT = 1_400;

interface Line { pc: RTCPeerConnection; channel: RTCDataChannel; live: boolean; since: number; expires?: number; resets?: number; wait?: ReturnType<typeof setTimeout> }
interface Turn { id: string; role: "user" | "assistant"; transcript: string }
interface CallEvent { type: string; session?: { expires_at?: number }; turn?: Turn; turn_id?: string; delta?: string; reason?: string; error?: { message?: string };
	item?: { id: string; content?: { text?: string }[]; user_bidi_turn_id?: string }; usage_limit?: { status?: unknown; reset_seconds?: number | null } }

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);
/** The words as they came, without what the speech recognition leaves of a pause: odd spaces, and a comma or dash at the start. */
const tidy = (text: string) => text.replace(/\s+/g, " ").replace(/ ([,.?!;:])/g, "$1").replace(/([.?!])(?=[A-Z][a-z])/g, "$1 ").replace(/^[\s,.;:—–]+/, "").trim();

const bare = (text: string) => tidy(text).toLowerCase().replace(/[‘’]/g, "'").replace(/[^a-z0-9']+/g, " ").trim();
const LEAVING = "(?:bye|goodbye|good bye|hang up|end (?:the |this )?call)";
const FAREWELL = `(?:${LEAVING}|good night|see you(?: later| tomorrow| soon)?|(?:i'll )?talk (?:to you )?(?:later|tomorrow|soon)|that's (?:all|it)(?: for (?:now|today|tonight))? (?:thanks|thank you|cheers))`;
const FILLER = "(?:ok|okay|alright|all right|right|great|perfect|good|cool|no|yes|yep|and|so|well|thanks|thank you|cheers|(?:so|very) much|a lot|that's (?:all|it)|for now|now|then|home|mate|please|you can)";
const ONLY_GOODBYE = new RegExp(`^(?:${FILLER} )*${FAREWELL}(?: ${FILLER}| ${FAREWELL})*$`), ENDS_IN_GOODBYE = new RegExp(`\\b${LEAVING}(?: ${FILLER}| ${FAREWELL})*$`);
/** Whether a goodbye is all that these words are. */
export const isGoodbye = (text: string) => ONLY_GOODBYE.test(bare(text));
/** Whether these words end the call: a goodbye, alone or after something else he wants. Not one he quotes or refuses. */
export const endsCall = (text: string) => isGoodbye(text) || ENDS_IN_GOODBYE.test(bare(text)) && !/\b(don't|not|before|after|when|say|said|says|saying|write|message|tell|text|email|reply)\b/.test(bare(text));

/** What an agent wrote, as it can be said aloud: without marks, addresses and code, and not too long. */
export function speakable(text: string): string {
	const words = text.replace(/```[\s\S]*?```/g, " (the code is in the chat) ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, "(the link is in the chat)")
		.replace(/^\s*(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, "").replace(/[*_`|]+/g, "").replace(/\s+/g, " ").trim();
	if (words.length <= ANSWER_LIMIT) return words;
	const cut = words.slice(0, ANSWER_LIMIT);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(". ") + 1, ANSWER_LIMIT / 2))} The rest is in the chat.`;
}

/** The text in parts of at most PART_BYTES, split between words. */
export function inParts(text: string): string[] {
	const size = (value: string) => new TextEncoder().encode(value).length, parts: string[] = [];
	let part = "";
	for (const word of text.split(/(?<=\s)/)) {
		if (part && size(part + word) > PART_BYTES) { parts.push(part); part = ""; }
		part += word;
	}
	return part.trim() ? [...parts, part] : parts;
}

/**
 * The one voice call this page can be in: OpenAI's live voice, which hears and speaks by itself. It answers from what it
 * was given and passes on what needs the agent, whose words it then tells him. It belongs to no page of Desk, so it goes
 * on while he looks at others.
 */
class VoiceCall {
	private state: { call?: CallState; notice?: string } = {};
	private readonly listeners = new Set<() => void>();
	private partner?: CallPartner;
	private record: CallRecord = { id: "", started: 0, ended: 0, lines: [], told: 0 };
	private line?: Line;
	private mic?: MediaStream;
	private sound?: HTMLAudioElement;
	private tones?: AudioContext;
	private awake?: WakeLockSentinel;
	/** What he asked for that the agent hasn't finished. */
	private requests: { id: string; line: Line }[] = [];
	private answered = false;
	/** What is being said, by turn: the line it is in and its words as they came. */
	private readonly turns = new Map<string, { index: number; raw: string }>();
	/** Answers that came while the line was away. */
	private unsaid: string[] = [];
	private clock?: ReturnType<typeof setInterval>;
	private retry?: ReturnType<typeof setTimeout>;
	private leaving?: ReturnType<typeof setTimeout>;
	private heardAt = 0;
	private warned = false;
	private held = false;
	private lost?: number;
	private tries = 0;

	readonly subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
	readonly read = () => this.state;
	private set(state: VoiceCall["state"]): void { this.state = state; for (const listener of this.listeners) listener(); }
	private change(changes: Partial<CallState>): void { if (this.state.call) this.set({ ...this.state, call: { ...this.state.call, ...changes } }); }
	dismiss(): void { this.set({ call: this.state.call }); }

	/** Starts a call in the press that asked for it, which lets the browser play its sound; or takes up one that a reload cut off. */
	async start(partner: CallPartner, resumed?: CallRecord): Promise<void> {
		if (this.state.call) return;
		const record = this.record = resumed ?? { id: crypto.randomUUID(), started: Date.now(), ended: Date.now(), lines: [], told: 0 };
		Object.assign(this, { partner, requests: [], unsaid: [], heardAt: Date.now(), warned: false, held: !!resumed, lost: undefined, tries: 0 });
		this.turns.clear();
		this.set({ call: { phase: resumed ? "reconnecting" : "connecting", started: record.started, muted: false, voice: chosenVoice(), waiting: false, silent: false, lines: record.lines } });
		try { this.tones = new AudioContext(); } catch { /* Without the two tones. */ }
		this.sound = new Audio(); this.sound.autoplay = true;
		try { await this.listen(); }
		catch (error) {
			if (this.record === record) this.finish(error instanceof DOMException && error.name === "NotAllowedError" ? "Allow microphone access for this site to talk." : "No microphone is available.");
			return;
		}
		if (this.record !== record || !this.state.call) { this.mic?.getTracks().forEach(track => track.stop()); return; }
		this.clock = setInterval(() => this.check(), 5_000);
		document.addEventListener("visibilitychange", this.stayAwake); addEventListener("pagehide", this.leavePage);
		this.stayAwake();
		sessionStorage.setItem(SAVED, record.id);
		await this.dial();
	}

	/** When Desk was loaded in the middle of a call, goes on with it; keeps one that ended without being kept. */
	takeUp(partner: CallPartner): void {
		const { resume, keep } = left; left = {};
		if (resume) void this.start(partner, resume); else if (keep) void this.hand(partner, keep);
	}
	/** Hands a finished call to its agent, and again later while that fails. One that a closed page never handed over waits on this device. */
	private async hand(partner: CallPartner, record: CallRecord): Promise<void> {
		for (let wait = 5_000; wait < 3_600_000; wait *= 2) {
			try { await partner.keep(record); if (!this.state.call) forgetCall(); return; }
			catch { await new Promise(resolve => setTimeout(resolve, wait)); }
		}
	}

	/** Opens the microphone, and again when it goes, as a headset does that is switched off. */
	private async listen(): Promise<void> {
		const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
		this.mic?.getTracks().forEach(track => track.stop());
		this.mic = mic;
		const track = mic.getAudioTracks()[0]!;
		track.enabled = !this.state.call?.muted;
		track.onended = () => { if (this.mic === mic && this.state.call) this.listen().catch(() => this.finish("The microphone was lost.")); };
		await this.line?.pc.getSenders()[0]?.replaceTrack(track);
	}

	private async dial(): Promise<void> {
		const pc = new RTCPeerConnection(), line: Line = { pc, channel: pc.createDataChannel("oai-events"), live: false, since: Date.now() };
		this.shut(this.line); this.line = line;
		const gone = (why: string) => this.dropped(line, why);
		let away: ReturnType<typeof setTimeout> | undefined;
		pc.onconnectionstatechange = () => {
			clearTimeout(away);
			if (pc.connectionState === "failed") gone("The connection was lost.");
			// Often comes back by itself.
			else if (pc.connectionState === "disconnected") away = setTimeout(() => gone("The connection was lost."), 5_000);
		};
		pc.ontrack = ({ track }) => { if (this.line !== line || !this.sound) return; this.sound.srcObject = new MediaStream([track]); this.unlock(); };
		line.channel.onmessage = ({ data }) => { if (this.line === line) this.hear(line, JSON.parse(String(data)) as CallEvent); };
		line.channel.onclose = () => gone("The connection was closed.");
		try {
			pc.addTrack(this.mic!.getAudioTracks()[0]!, this.mic!);
			await pc.setLocalDescription(await pc.createOffer());
			// OpenAI's end is public, so the call connects also when the browser hasn't found all its own addresses.
			if (pc.iceGatheringState !== "complete") await new Promise<void>(resolve => { const limit = setTimeout(resolve, 500); pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(limit); resolve(); } }; });
			this.turns.clear();
			const answer = await this.partner!.connect(pc.localDescription!.sdp, this.partner!.session(this.state.call!.voice.toLowerCase(), this.record.lines));
			if (this.line !== line) return;
			line.wait = setTimeout(() => gone("OpenAI didn't take the call."), 15_000);
			await pc.setRemoteDescription({ type: "answer", sdp: answer });
		} catch (error) { gone(reasonOf(error)); }
	}
	private shut(line: Line | undefined): void { if (!line) return; clearTimeout(line.wait); line.pc.onconnectionstatechange = line.channel.onclose = null; line.pc.close(); }

	/** The line is gone: tries again for a while, at growing intervals. A call that never began ends with the reason. */
	private dropped(line: Line, why: string): void {
		if (this.line !== line || !this.state.call) return;
		if (line.live && Date.now() - line.since > HELD_MS) { this.lost = undefined; this.tries = 0; }
		this.shut(line); this.line = undefined; this.lost ??= Date.now();
		if (!this.held || Date.now() - this.lost > RETRY_FOR_MS) { this.finish(this.held ? `The call was cut off: ${why}` : why); return; }
		this.change({ phase: "reconnecting", speaking: undefined });
		this.retry = setTimeout(() => void this.dial(), Math.min(15_000, 500 * 3 ** this.tries++));
	}
	/** A new line for the same conversation: OpenAI ends each after two hours, and a voice is fixed when one starts. */
	private redial(): void { clearTimeout(this.retry); this.change({ phase: "reconnecting", speaking: undefined }); void this.dial(); }

	private hear(line: Line, event: CallEvent): void {
		switch (event.type) {
			case "session.started":
				clearTimeout(line.wait); line.live = true; line.since = Date.now(); line.expires = (event.session?.expires_at ?? Infinity) * 1000;
				if (!this.held) this.chime([660, 880]);
				this.held = true; this.change({ phase: "on" });
				for (const text of this.unsaid.splice(0)) this.tell(text, "speakable");
				return;
			case "turn.created": case "turn.done": {
				const { id, role, transcript } = event.turn!, who = role === "user" ? "jordan" as const : "voice" as const, done = event.type === "turn.done";
				this.words(id, who, transcript);
				if (who === "jordan") { this.heardAt = Date.now(); this.warned = false; if (!done) this.stay(); }
				if (!done) this.change({ speaking: who }); else if (this.state.call?.speaking === who) this.change({ speaking: undefined });
				if (done) { this.save(); if (who === "jordan" && endsCall(transcript)) this.leave(5_000); else if (who === "voice" && this.leaving) this.leave(900); }
				return;
			}
			case "turn.delta": { const turn = this.turns.get(event.turn_id ?? ""); if (turn) this.words(event.turn_id!, undefined, turn.raw + (event.delta ?? "")); return; }
			case "delegation.created": void this.request(line, event.item!); return;
			case "session.usage.updated": line.resets = event.usage_limit?.status ? event.usage_limit.reset_seconds ?? 0 : undefined; return;
			case "session.closed":
				if (line.resets !== undefined) this.finish(`Your ChatGPT allowance for voice is used up${line.resets ? `; it resets in ${Math.ceil(line.resets / 60)} minutes` : ""}.`);
				else this.dropped(line, `OpenAI ended the call (${event.reason ?? "no reason given"}).`);
				return;
			case "error":
				if (line.live) console.error("Voice call:", event.error?.message); else this.dropped(line, `OpenAI refused the call: ${event.error?.message ?? "no reason given"}`);
		}
	}

	/** Puts a turn's words on its line. */
	private words(id: string, who: SpokenLine["who"] | undefined, raw: string): void {
		let turn = this.turns.get(id), lines = this.record.lines;
		if (!turn) { if (!who) return; turn = { index: lines.length, raw }; this.turns.set(id, turn); lines = [...lines, { who, text: tidy(raw), at: Date.now() }]; }
		else { const { index } = turn; turn.raw = raw; lines = lines.map((line, at) => at === index ? { ...line, text: tidy(raw) } : line); }
		this.record.lines = lines; this.change({ lines });
	}

	private async request(line: Line, item: NonNullable<CallEvent["item"]>): Promise<void> {
		const text = tidy((item.content ?? []).map(part => part.text ?? "").join("")), told = this.record.told, record = this.record;
		if (!text) return;
		// The voice passes goodbyes on too.
		if (isGoodbye(text)) { this.leave(5_000); return; }
		this.heardAt = Date.now();
		const own = this.turns.get(item.user_bidi_turn_id ?? "")?.index, said = record.lines.filter((spoken, index) => index >= told && index !== own && spoken.text);
		record.told = record.lines.length;
		this.requests.push({ id: item.id, line }); this.answered = false; this.change({ waiting: true });
		try { await this.partner!.ask(text, said); }
		catch (error) { if (this.record !== record) return; record.told = told; this.answer(`That didn't reach ${this.partner!.name}: ${reasonOf(error)}`); this.settled(); }
	}

	/** Tells him what the agent wrote. What no request on the call is waiting for, the voice only learns of. */
	answer(text: string, asked = true): void {
		const words = speakable(text), request = asked ? this.requests.at(-1) : undefined;
		if (!words || !this.state.call) return;
		if (!request) { this.know([`${this.partner!.name} wrote in the chat just now. Mention it only if he asked about it on this call: ${words}`]); return; }
		this.heardAt = Date.now(); this.answered = true; this.tell(words, "speakable", request);
	}
	/** The agent has finished what he asked for. */
	settled(): void { if (!this.requests.length) return; this.requests = []; this.change({ waiting: false }); }
	get waiting(): boolean { return this.requests.length > 0; }
	get unanswered(): boolean { return this.waiting && !this.answered; }
	/** Gives the voice facts that it doesn't say by itself. A new line starts with them, so none wait for one. */
	know(facts: string[]): void { for (const fact of facts) this.tell(fact, "commentary"); }
	private tell(text: string, channel: "speakable" | "commentary", request?: { id: string; line: Line }): void {
		const line = this.line;
		if (!line?.live || line.channel.readyState !== "open") { if (channel === "speakable") this.unsaid.push(text); return; }
		const to = request?.line === line ? { type: "delegation.context.append", delegation_item_id: request.id } : { type: "session.context.append" };
		for (const part of inParts(text)) line.channel.send(JSON.stringify({ ...to, channel, content: [{ type: "input_text", text: part }] }));
	}

	mute(): void { const muted = !this.state.call?.muted; this.mic?.getAudioTracks().forEach(track => { track.enabled = !muted; }); this.change({ muted }); }
	/** Plays the voice. A browser may refuse that before he has touched the page, as after a reload. */
	unlock(): void { void this.sound?.play().then(() => this.change({ silent: false }), (error: DOMException) => this.change({ silent: error.name === "NotAllowedError" })); void this.tones?.resume(); }
	useVoice(voice: string): void { localStorage.setItem(VOICE, voice); this.change({ voice }); this.redial(); }

	private check(): void {
		const quiet = Date.now() - this.heardAt, line = this.line;
		this.save();
		if (line?.live && line.expires! - Date.now() < 60_000 && !this.state.call?.speaking) { this.redial(); return; }
		if (this.state.call?.phase !== "on") return;
		if (quiet > QUIET_MS) this.finish("The call ended after 15 quiet minutes.");
		else if (quiet > QUIET_MS - WARN_MS && !this.warned) { this.warned = true; this.tell("He hasn't spoken for a long time. Ask in a few words whether he is still there, and say that the call is about to end.", "speakable"); }
	}
	private leave(after: number): void { clearTimeout(this.leaving); this.leaving = setTimeout(() => this.finish(), after); }
	private stay(): void { clearTimeout(this.leaving); this.leaving = undefined; }

	/** Ends the call and hands what was said to the agent. */
	finish(notice?: string): void {
		if (!this.state.call) return;
		const line = this.line, { partner, record, mic, sound, tones } = this;
		this.line = undefined; this.mic = undefined; this.requests = []; this.stay(); clearTimeout(this.retry); clearInterval(this.clock);
		document.removeEventListener("visibilitychange", this.stayAwake); removeEventListener("pagehide", this.leavePage);
		mic?.getTracks().forEach(track => track.stop()); sound?.pause();
		if (line) { this.hangUp(line); setTimeout(() => this.shut(line), 500); }
		void this.awake?.release().catch(() => {}); this.awake = undefined;
		if (this.held) this.chime([660, 440]);
		setTimeout(() => void tones?.close().catch(() => {}), 1_000);
		this.set({ notice });
		sessionStorage.removeItem(SAVED); this.save();
		if (record.lines.length) void this.hand(partner!, { ...record, ended: Date.now() }); else forgetCall();
	}
	private hangUp(line: Line): void { line.channel.onclose = null; try { line.channel.send(JSON.stringify({ type: "session.close" })); } catch { /* It wasn't open. */ } }
	private readonly leavePage = () => { this.save(); if (this.line) this.hangUp(this.line); };
	private readonly stayAwake = () => {
		if (document.visibilityState !== "visible" || this.awake && !this.awake.released) return;
		navigator.wakeLock?.request("screen").then(lock => { if (this.state.call) this.awake = lock; else void lock.release(); }, () => {});
	};
	private save(): void { if (this.record.lines.length) try { localStorage.setItem(SAVED, JSON.stringify({ ...this.record, ended: Date.now() })); } catch { /* No room: the call goes on without it. */ } }

	/** Two soft notes: rising when he can speak, falling when the call is over. */
	private chime(notes: number[]): void {
		const context = this.tones;
		if (context?.state !== "running") return;
		notes.forEach((pitch, index) => {
			const at = context.currentTime + index * 0.11, tone = context.createOscillator(), level = context.createGain();
			tone.frequency.value = pitch; level.gain.setValueAtTime(0, at); level.gain.linearRampToValueAtTime(0.06, at + 0.02); level.gain.exponentialRampToValueAtTime(0.0001, at + 0.22);
			tone.connect(level).connect(context.destination); tone.start(at); tone.stop(at + 0.24);
		});
	}
}

export const voiceCall = new VoiceCall();
export const useVoiceCall = () => useSyncExternalStore(voiceCall.subscribe, voiceCall.read);
/** Whether this browser can hold a call. */
export const canCall = typeof RTCPeerConnection === "function" && !!globalThis.navigator?.mediaDevices?.getUserMedia;

const forgetCall = () => localStorage.removeItem(SAVED);
/**
 * A call this device was in when its page went: `resume` when this tab was in it a moment ago, so that it goes on, and `keep`
 * when it is over but was never kept. Another one saved within the last minute may be going on in another tab.
 */
function leftCall(): { resume?: CallRecord; keep?: CallRecord } {
	try {
		const saved = JSON.parse(localStorage.getItem(SAVED) ?? "null") as CallRecord | null;
		if (!saved?.lines?.length) return {};
		return Date.now() - saved.ended > 60_000 ? { keep: saved } : sessionStorage.getItem(SAVED) === saved.id ? { resume: saved } : {};
	} catch { return {}; }
}
let left = leftCall();
/** Whether a call goes on once the page of its agent is open. */
export const callLeft = !!left.resume;
