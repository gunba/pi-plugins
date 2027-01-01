/**
 * The line Desk adds to a message that includes dictated text, so the agent reads past speech-recognition
 * errors instead of taking them literally. Desk shows it as a badge; the model sees it as text.
 */
export const DICTATION_NOTE = "(Dictated: speech recognition may have misheard some words.)";
/** How the note on a message said on a voice call begins. It, too, is a badge in Desk and text to the model. */
const CALL_NOTE = "(Said on a voice call. ";

export function withDictationNote(text: string): string {
	const trimmed = text.replace(/\s+$/, "");
	return trimmed.endsWith(DICTATION_NOTE) ? trimmed : `${trimmed}\n\n${DICTATION_NOTE}`;
}

/** A message said on a voice call: how to answer it, and what was said on the call since the agent was last told. */
export function withCallNote(text: string, said: readonly string[]): string {
	return `${text.trim()}\n\n${CALL_NOTE}Jordan is on the line and hears what you write next, so answer in one to three short spoken sentences: no Markdown, links, lists or file names. Write only the answer. If it takes more than half a minute, say so first in a few words. Do it now, even in the middle of other work, and then go on with that. Speech recognition may have misheard some words.${
		said.length ? `\nSaid on the call since you were last told, where Voice spoke for you:\n${said.join("\n")}` : ""})`;
}

/** A message's text without the note, and whether it was dictated or said on a call. */
export function splitDictationNote(text: string): { text: string; dictated: boolean; called?: boolean } {
	const trimmed = text.replace(/\s+$/, ""), call = trimmed.endsWith(")") ? trimmed.lastIndexOf(`\n\n${CALL_NOTE}`) : -1;
	if (call >= 0) return { text: trimmed.slice(0, call).replace(/\s+$/, ""), dictated: true, called: true };
	return trimmed.endsWith(DICTATION_NOTE) ? { text: trimmed.slice(0, -DICTATION_NOTE.length).replace(/\s+$/, ""), dictated: true } : { text, dictated: false };
}
