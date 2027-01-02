import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import Markdown from "react-markdown";
import type { UiAnswer, UiPartAnswer, UiQuestionPart } from "../../../pi-ui/index.ts";
import type { InteractionSnapshot } from "../shared/protocol.ts";
import { markdownPlugins } from "./markdown-links.ts";
import { ExternalLinks } from "./external-links.tsx";
import { Icon } from "./icons.tsx";
import { Modal } from "./surfaces.tsx";
import { AttachmentList, QUESTION_FILES, useAttachments } from "./attachments.tsx";
import type { UploadCommand } from "../shared/attachments.ts";

/** Where a question's attached files are uploaded: its conversation, while that runs on a Desk that takes them. */
export type AnswerUploads = { session: string; send: (command: UploadCommand) => Promise<unknown> };
/** An answer as the app sends it: attached files by upload ID, which the conversation's process turns into files. */
export type AnswerInput = UiAnswer & { attachments?: string[] };

/** What has been chosen or typed for one question. `text` is the answer in the user's own words, or a note to what he chose. */
type PartDraft = { choices: string[]; text: string; freeform: boolean; /** The note is being written. */ note?: boolean };
/** That for each question of an unanswered form, kept while the form is closed or another one is shown. */
export type InteractionDraft = PartDraft[];

const hasNote = (part: UiQuestionPart, draft: PartDraft) => part.allowComment && !draft.freeform && (!!draft.note || !!draft.text);
/** The answer to one question, or null while there is none. */
function partAnswer(part: UiQuestionPart, { choices, text, freeform }: PartDraft): UiPartAnswer | null {
	if (freeform) return text.trim() ? { kind: "freeform", text } : null;
	return choices.length ? { kind: "selection", selections: choices, ...(part.allowComment && text.trim() ? { comment: text } : {}) } : null;
}
/** Opens the field for a note to what was chosen. */
function NoteButton({ part, draft, change }: { part: UiQuestionPart; draft: PartDraft; change: (draft: PartDraft) => void }) {
	return part.allowComment && !draft.freeform && draft.choices.length > 0 && !hasNote(part, draft)
		? <button type="button" className="quiet-action" title="Say something about your choice" onClick={() => change({ ...draft, note: true })}>Add a note</button> : null;
}

/** Ticks every option of a list of three or more, or none. */
function SelectAll({ part, draft, change }: { part: UiQuestionPart; draft: PartDraft; change: (draft: PartDraft) => void }) {
	const everything = !draft.freeform && part.options.every(option => draft.choices.includes(option.title));
	return part.allowMultiple && part.options.length > 2 ? <button type="button" className="quiet-action choose-all"
		onClick={() => change({ ...draft, freeform: false, choices: everything ? [] : part.options.map(option => option.title) })}>{everything ? "Clear all" : "Select all"}</button> : null;
}

/** Few words fit side by side; longer options and those with a description get a line each. */
const SHORT = 90;
/** One question's options, those its asker recommends marked, and a field for the user's own words. */
function QuestionPart({ part, name, draft, change, several, onKeyDown }: {
	part: UiQuestionPart; /** Sets its options apart from those of the form's other questions. */ name: string;
	draft: PartDraft; change: (draft: PartDraft) => void; several: boolean; onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
	const { choices, text, freeform } = draft;
	const note = hasNote(part, draft), field = useRef<HTMLTextAreaElement>(null), before = useRef({ note, freeform }), clicked = useRef(false);
	// Typing comes next after "Write an answer" or "Add a note" is pressed; the arrow keys only pass over the first.
	useEffect(() => {
		if (freeform && !before.current.freeform && clicked.current || note && !before.current.note && !text) field.current?.focus();
		before.current = { note, freeform }; clicked.current = false;
	}, [note, freeform]);
	const short = several && !part.options.some(option => option.description) && part.options.reduce((length, option) => length + option.title.length, 0) <= SHORT;
	return <>
		{part.context && <div className="question-context"><Markdown remarkPlugins={markdownPlugins()}>{part.context}</Markdown></div>}
		{!several && <SelectAll part={part} draft={draft} change={change} />}
		{part.options.length > 0 && <div className={`choices${short ? " short" : ""}`}>
			{part.options.map((option, index) => <label className={`choice ${choices.includes(option.title) && !freeform ? "chosen" : ""}`} key={index} title={option.description}>
				<input type={part.allowMultiple ? "checkbox" : "radio"} name={name} checked={!freeform && choices.includes(option.title)} onChange={() => change({ ...draft, freeform: false,
					choices: part.allowMultiple ? choices.includes(option.title) ? choices.filter(value => value !== option.title) : [...choices, option.title] : [option.title] })} />
				<span><strong>{option.title}</strong>{part.picks?.includes(option.title) && <em>Recommended</em>}{option.description && <small>{option.description}</small>}</span>
			</label>)}
			{part.allowFreeform && <label className={`choice ${freeform ? "chosen" : ""}`} onClick={event => { if (event.detail) clicked.current = true; }}>
				<input type="radio" name={name} checked={freeform} onChange={() => change({ ...draft, freeform: true })} /><span>Write an answer</span>
			</label>}
		</div>}
		{(freeform || note) && <textarea ref={field} data-autofocus={!several && freeform || undefined} aria-label={freeform ? "Your answer" : "Note"} value={text} rows={1} placeholder={freeform ? "Your answer…" : "Your note…"}
			onChange={event => change({ ...draft, text: event.target.value })} onKeyDown={onKeyDown} />}
	</>;
}

/**
 * A form Pi is waiting on: an agent's question, or the follow-up form of a settings control (an extension's menu or
 * prompt), which `interaction.settings` marks. Shown inline in the conversation or as a dialog. Cancel answers null.
 */
export function InteractionForm({ interaction, questions = [], choose, owner = "", inline = false, disabled = false, drafts, draftKey, uploads, close, answer }: {
	interaction: InteractionSnapshot;
	/** The pending questions, to switch between when there are several. */
	questions?: InteractionSnapshot[]; choose?: (id: string) => void;
	/** Whose question it is: its computer and conversation. */
	owner?: string;
	inline?: boolean; disabled?: boolean;
	drafts: Map<string, InteractionDraft>; draftKey: string;
	/** Given for a question that can take attached files. */
	uploads?: AnswerUploads;
	/** Closes the dialog. */
	close: () => void;
	answer: (answer: AnswerInput | null) => Promise<unknown>;
}) {
	const form = interaction.form, settings = !!interaction.settings;
	const asked: UiQuestionPart[] = form.kind === "question" ? form.parts ?? [form] : [], several = form.kind === "question" && !!form.parts;
	const [draft, setDraft] = useState<InteractionDraft>(() => drafts.get(draftKey) ?? (asked.length ? asked.map(part => ({ choices: part.picks ?? [], text: "", freeform: !part.options.length }))
		: [{ choices: [], text: form.kind === "editor" || form.kind === "input" ? form.value ?? "" : "", freeform: true }]));
	const change = (index: number, next: PartDraft) => setDraft(current => current.map((part, at) => at === index ? next : part)), { text } = draft[0]!;
	useEffect(() => { drafts.set(draftKey, draft); }, [drafts, draftKey, draft]);
	const [error, setError] = useState("");
	const [submitting, setSubmitting] = useState(false);
	// Saved on this device with the draft, so they survive a reload until the question is answered.
	const attachments = useAttachments(`${QUESTION_FILES}${draftKey}`, setError, form.kind === "question" ? uploads : undefined);
	const attach = uploads && form.kind === "question" ? attachments : undefined;
	// Attached while the conversation was open, which it no longer is: they wait rather than being left out unseen.
	const held = !attach && form.kind === "question" ? attachments.files : [];
	const fileInput = useRef<HTMLInputElement>(null);
	const [dragging, setDragging] = useState(false);
	const blocked = disabled || submitting || !!attach && !attach.ready;
	const files = attach?.files.length ?? 0;
	const answers = asked.map((part, index) => partAnswer(part, draft[index]!)), answered = answers.filter(Boolean).length;
	// Files alone answer a question, except where options are chosen.
	const ready = !blocked && !held.length && !(form.kind === "question" && !answered && !(files && (several || draft[0]!.freeform)));
	// Enter sends the answer, as in the composer; Shift+Enter starts a new line. An editor's text is long, so Enter
	// stays a new line there.
	const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
		event.preventDefault();
		if (ready) event.currentTarget.form?.requestSubmit();
	};
	/** Among several questions Enter goes to the next, and from the last to Send, so that none is sent unread; Ctrl+Enter sends. */
	const nextOnEnter = (event: KeyboardEvent<HTMLElement>, index: number) => {
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) return;
		event.preventDefault();
		const { form } = event.target, next = form?.querySelectorAll<HTMLElement>(".question-part")[index + 1];
		if (event.ctrlKey || event.metaKey) { if (ready) form?.requestSubmit(); return; }
		(next?.querySelector("textarea") ?? next?.querySelector<HTMLElement>("input:checked") ?? next?.querySelector("input") ?? form?.querySelector<HTMLElement>("button.primary"))?.focus();
		next?.scrollIntoView({ block: "nearest" });
	};
	const submit = async (value: UiAnswer | null) => {
		if (submitting) return;
		setSubmitting(true); setError("");
		try {
			const sent = attach?.files ?? [];
			const ids = value && attach && uploads && sent.length ? await attach.upload(uploads.session, uploads.send) : [];
			await answer(ids.length ? { ...value!, attachments: ids } : value);
			if (sent.length) await attach!.clear(sent.map(file => file.id));
		}
		catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
		finally { setSubmitting(false); }
	};
	const content = <form className={`question-form${dragging ? " file-drop" : ""}`} onDragOver={event => {
		if (attach && event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); }
	}} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
	onDrop={event => {
		if (!attach) return;
		event.preventDefault(); setDragging(false);
		if (!blocked) attach.add(event.dataTransfer.files);
	}} onPaste={event => {
		if (attach && !blocked && event.clipboardData.files.length) { event.preventDefault(); attach.add(event.clipboardData.files); }
	}} onSubmit={event => {
		event.preventDefault();
		void submit(form.kind === "confirm" ? { kind: "confirm", confirmed: true }
			: several ? { kind: "answers", answers } : answers[0] ?? { kind: "freeform", text });
	}}>
		<div className="question-scroll">
			{owner && <p className="muted question-owner">{owner}</p>}
			{questions.length > 1 && choose && <label>
				{questions.length} pending questions
				<select aria-label="Pending questions" value={interaction.id} onChange={event => choose(event.target.value)}>
					{questions.map(item => <option key={item.id} value={item.id}>{item.form.title}{item.scope ? ` · ${item.scope.label}` : ""}</option>)}
				</select>
			</label>}
			{interaction.scope && <p className="muted">Agent: {interaction.scope.label}</p>}
			{(form.kind === "input" || form.kind === "editor") && <>
				{form.context && <p className="detail-copy">{form.context}</p>}
				<ExternalLinks links={form.links} text={form.context} />
			</>}
			{form.kind === "confirm" ? <div className="request-description" tabIndex={0} aria-label="Request details">{form.message}</div>
			: form.kind === "question" ? <>
				{several ? <>
					{form.context && <div className="question-context"><Markdown remarkPlugins={markdownPlugins()}>{form.context}</Markdown></div>}
					{asked.map((part, index) => <div key={index} className="question-part" role="group" aria-labelledby={`part-${interaction.id}-${index}`} onKeyDown={event => nextOnEnter(event, index)}>
						<div className="question-part-title"><h4 id={`part-${interaction.id}-${index}`}><span>{index + 1}.</span> {part.title}</h4>
							<SelectAll part={part} draft={draft[index]!} change={next => change(index, next)} />
							<NoteButton part={part} draft={draft[index]!} change={next => change(index, next)} /></div>
						<QuestionPart part={part} name={`choice-${interaction.id}-${index}`} draft={draft[index]!} change={next => change(index, next)} several />
					</div>)}
				</> : <QuestionPart part={form} name={`choice-${interaction.id}`} draft={draft[0]!} change={next => change(0, next)} several={false} onKeyDown={sendOnEnter} />}
			</>
			: <textarea data-autofocus aria-label={form.title} value={text} onChange={event => change(0, { ...draft[0]!, text: event.target.value })} placeholder={form.placeholder}
				onKeyDown={form.kind === "editor" ? undefined : sendOnEnter} rows={form.kind === "editor" ? 14 : 3} />}
			{attach && <AttachmentList files={attach.files} progress={attach.progress} disabled={blocked} remove={attach.remove} />}
			{!!held.length && <>
				<AttachmentList files={held} disabled={blocked} remove={attachments.remove} />
				<p className="upload-progress">Files go with an answer only while the conversation is open. Open it again to send them, or remove them.</p>
			</>}
			{error && <p className="error-text" role="alert">{error}</p>}
		</div>
		<div className="dialog-actions">
			{attach && <>
				<input ref={fileInput} type="file" multiple hidden aria-label="Choose files to attach" disabled={blocked}
					onChange={event => { if (event.target.files) attach.add(event.target.files); event.target.value = ""; }} />
				<button type="button" className="attach-answer" disabled={blocked} title="Attach files (up to 8 MiB each)"
					onClick={() => fileInput.current?.click()}>Attach files</button>
			</>}
			{form.kind === "question" && !several && <NoteButton part={form} draft={draft[0]!} change={next => change(0, next)} />}
			<button type="button" disabled={blocked} onClick={() => void submit(null)}>Cancel</button>
			<button className="primary" disabled={!ready}>
				{form.kind === "confirm" ? "Confirm" : "submitLabel" in form && form.submitLabel ? form.submitLabel
					: settings ? "Apply" : form.kind !== "question" ? "Save" : !several ? "Send answer" : answered && answered < asked.length ? `Send ${answered} of ${asked.length}` : "Send answers"}
			</button>
		</div>
	</form>;
	return inline ? <section className="inline-question" aria-labelledby={`question-${interaction.id}`}>
		<header><Icon name={form.kind === "confirm" ? "check" : "chat"} /><h3 id={`question-${interaction.id}`}>{form.title}</h3></header>
		{content}
	</section> : <Modal className="question-modal" title={form.title || (settings ? "Settings" : "")} close={close}>{content}</Modal>;
}
