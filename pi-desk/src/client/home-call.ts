import type { HomeApp, HomeSnapshot, HomeWork, SpokenLine } from "../shared/home.ts";
import { splitDictationNote } from "../shared/dictation-note.ts";
import { watchTitle } from "./home-lines.ts";
import { localDateTime } from "./local-format.ts";
import type { CallSession } from "./voice-call.ts";

/** What the voice knows of Home's page: each part by its name, line by line, as Jordan sees it there. */
export type Board = Record<string, string[]>;
/** A call starts with at most 8,192 tokens of context: the board, the last messages and what was said before, in characters. */
const BOARD_LIMIT = 16_000, MESSAGES = 6, MESSAGE_LIMIT = 700, SAID_LIMIT = 5_000;

const plain = (text: string) => text.replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
const when = (at: number) => localDateTime(at, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

/** The tasks file's lists, without the notes Home keeps in it and the headings that have nothing under them. */
function lists(page: string): Board {
	const board: Board = {};
	let name = "Tasks", group = "";
	const add = (line: string) => { const list = board[name] ??= []; if (group) { list.push(group); group = ""; } list.push(line); };
	for (const line of page.replace(/<!--[\s\S]*?-->/g, "").split("\n")) {
		const heading = /^(#{2,6})\s+(.*)$/.exec(line), item = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
		if (heading?.[1] === "##") { name = plain(heading[2]!); group = ""; }
		else if (heading) group = `${plain(heading[2]!)}:`;
		else if (item) add(`${item[1] ? "  " : ""}${/x/i.test(item[2] ?? "") ? "(done) " : ""}${plain(item[3]!)}`);
		else if (line.trim() && !/^#\s/.test(line)) add(plain(line));
	}
	return board;
}

function agentStatus(item: HomeWork, work: HomeWork[]): string {
	const helpers = work.filter(each => each.parent === item.title && each.id === item.id).length;
	if (item.status === "Working") return `working${helpers ? ` with ${helpers} helper${helpers > 1 ? "s" : ""}` : ""}`;
	if (/waiting|sign in|block|fail/i.test(item.status)) return `${item.status === "Waiting on you" ? "waiting on him" : item.status.toLowerCase()}${item.detail ? `: ${plain(item.detail).slice(0, 200)}` : ""}`;
	return item.wakes ? `idle, wakes ${when(item.wakes)}` : "idle";
}

interface Story { url: string; title: string; site?: string; gist?: string; text?: string; to?: string; score?: number }
interface Listed { url: string; title: string; detail?: string; added?: string }

export function homeBoard(snapshot: HomeSnapshot, app: HomeApp | undefined, now = Date.now()): Board {
	const work = snapshot.work ?? [], data = app?.data ?? {}, shown = (item: { url: string }) => !app?.state[`hide:${item.url}`];
	const recent = (days: number) => (item: Listed) => !item.added || now - Date.parse(item.added) < days * 86_400_000;
	const listed = (value: unknown, days: number) => ((value as { items?: Listed[] } | undefined)?.items ?? []).filter(item => shown(item) && recent(days)(item))
		.map(item => plain(`${item.title}${item.detail ? `: ${item.detail}` : ""}`));
	const days = ((data.news as { days?: { date: string; stories: Story[] }[] } | undefined)?.days ?? []).slice(0, 2);
	const board: Board = { ...lists(snapshot.page ?? ""),
		"What his agents are doing": work.filter(item => !item.parent && item.id !== snapshot.session).map(item => `${item.title}: ${agentStatus(item, work)}`),
		"Home's next scheduled jobs": (snapshot.watches ?? []).filter(watch => watch.at && watch.at > now).sort((a, b) => a.at! - b.at!).slice(0, 8)
			.map(watch => `${watchTitle(watch.title).slice(0, 120)}, ${when(watch.at!)}`),
		"Notices from his email": listed(data.mail, 7), "To watch": listed(data.watch, 5) };
	// The news is last, where too long a board is cut.
	for (const day of days) board[`News of ${localDateTime(Date.parse(`${day.date}T12:00`), { weekday: "long", day: "numeric", month: "long" })}, most interesting first`] =
		day.stories.filter(shown).sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 14)
			.map((story, index) => plain(`${story.title}${day === days[0] && index < 10 ? `: ${story.gist ?? story.text ?? ""}` : ""}`).slice(0, 420));
	let room = BOARD_LIMIT;
	for (const [name, lines] of Object.entries(board)) {
		const kept = lines.filter(line => (room -= line.length + 1) >= 0);
		if (kept.length) board[name] = kept; else delete board[name];
	}
	return board;
}

/** What changed on the board since the voice was last told, in words: the lines that are new and those that are gone. */
export function boardChanges(before: Board, after: Board): string[] {
	return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(name => {
		const was = before[name] ?? [], now = after[name] ?? [], added = now.filter(line => !was.includes(line)).map(line => line.trim());
		// An agent's new line says all: its old one is gone because of it.
		const gone = now.length && name.startsWith("What his agents") ? [] : was.filter(line => !now.includes(line)).map(line => line.trim());
		return added.length || gone.length ? [`Update to ${name}.${added.length ? ` Now there: ${added.join("; ")}.` : ""}${gone.length ? ` No longer there: ${gone.join("; ")}.` : ""}`] : [];
	});
}

const INSTRUCTIONS = `You are Home, Jordan's assistant, on a voice call with him. He also types to you in Desk: speak as that one assistant, and never mention a backend, another agent or passing things on.

Speak like a capable colleague: plain words, one or two short sentences, then stop. No pleasantries, no recap of his question, no offers of more help. His hands are often busy and he may not see the screen. Say dates, times and amounts the way people say them. Never read out links, file names, code or symbols; say that they are in the chat.

Before the call you were given his Home page: his tasks, what is coming up, what his agents are doing, the news, things to watch and notices from his email, and the last messages between you. It was complete and up to date, and changes reach you during the call; the newest wins.

Backchannel policy: Stay quiet while he speaks, apart from a rare "mm-hmm".

Interruption policy: When he interrupts, stop at once, even in the middle of a sentence, and listen until he has finished. If he says "stop" or "wait", stop without acknowledging it. Don't go back to an answer he has replaced.

After you finish speaking he has the next turn. A quiet line means that he is busy or thinking: stay silent until he speaks or a result arrives. When you guide him through something, give one step and wait until he says that it is done.

Delegation policy:
Backend tools:
- His tasks and Home page: add, change, move, tick off or remove anything.
- The web, his email, files, reminders, scheduled jobs and his other agents.
- Careful work: research, comparisons, calculations, anything that needs checking.

Delegate to the backend when:
- He wants something done, changed, looked up, checked, remembered or passed on.
- The answer needs current facts that you were not given, or careful work.
- He corrects or adds to something that is still under way.

Do not delegate when:
- What you were given or what was said already answers it: say the answer at once.
- It is general knowledge or practical help that you are sure of: just answer.
- He greets you, thanks you or says goodbye.
- You can't tell what he wants: ask him one short question.

When you delegate, say so in a word or two, such as "Sure" or "On it", and nothing more. Never guess the result, and never say that something is done before its result has arrived. Then tell him the outcome in a sentence or two, and add nothing that it doesn't say.`;

const item = (role: "developer" | "user" | "assistant", text: string) => ({ type: "message" as const, role, content: [{ type: role === "assistant" ? "output_text" as const : "input_text" as const, text }] });

/** How a call with Home starts: who the voice is, and what it knows. `earlier` is what was said before the line dropped. */
export function homeSession(board: Board, snapshot: HomeSnapshot, voice: string, earlier: SpokenLine[], now = Date.now()): CallSession {
	const short = (text: string) => text.length > MESSAGE_LIMIT ? `${text.slice(0, MESSAGE_LIMIT)}…` : text;
	const said = (lines: readonly SpokenLine[]) => { let room = SAID_LIMIT; return lines.filter(line => line.text).map(line => ({ ...line, text: short(line.text) })).reverse().filter(line => (room -= line.text.length) >= 0).reverse(); };
	const previous = snapshot.messages.filter(message => message.call).at(-1);
	return { instructions: INSTRUCTIONS, audio: { output: { voice } }, delegation: { type: "client" }, initial_items: [
		item("developer", `It is ${localDateTime(now, { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit" })}. His Home page follows, part by part.`),
		...Object.entries(board).map(([name, lines]) => item("developer", `${name}:\n${lines.join("\n")}`)),
		item("developer", "These are the last messages between the two of you in Desk."),
		...snapshot.messages.slice(-MESSAGES).filter(message => message.text.trim() && !message.call).map(message => item(message.role, short(splitDictationNote(message.text).text))),
		...previous && !earlier.length ? [item("developer", `Your last voice call with him began ${when(previous.call!.started)}. It ended like this:\n${said(previous.call!.lines).slice(-12).map(line => `${line.who === "jordan" ? "Jordan" : "You"}: ${line.text}`).join("\n")}`)] : [],
		...earlier.length ? [item("developer", "The call began and then the line dropped. This was said on it."), ...said(earlier).map(line => item(line.who === "jordan" ? "user" : "assistant", line.text)),
			item("developer", "The line is back. Carry on from there without a greeting, and stay silent until he speaks or a result arrives.")] : [item("developer", "The call begins now. Stay silent until he speaks.")],
	] };
}
