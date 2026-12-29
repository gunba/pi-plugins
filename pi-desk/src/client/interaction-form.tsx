import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import Markdown from "react-markdown";
import type { UiAnswer } from "../../../pi-ui/index.ts";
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

/** What has been chosen or typed in an unanswered form, kept while it is closed or another one is shown. */
export type InteractionDraft = { choices: string[]; text: string; freeform: boolean };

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
	const saved = drafts.get(draftKey);
	const [choices, setChoices] = useState<string[]>(saved?.choices ?? []);
	const [text, setText] = useState(saved?.text ?? (form.kind === "editor" || form.kind === "input" ? form.value ?? "" : ""));
	const [freeform, setFreeform] = useState(saved?.freeform ?? (form.kind !== "question" || !form.options.length));
	useEffect(() => { drafts.set(draftKey, { choices, text, freeform }); }, [drafts, draftKey, choices, text, freeform]);
	const [error, setError] = useState("");
	const [submitting, setSubmitting] = useState(false);
	// Saved on this device with the draft, so they survive a reload until the question is answered.
	const attachments = useAttachments(`${QUESTION_FILES}${draftKey}`, setError);
	const attach = uploads && form.kind === "question" ? attachments : undefined;
	// Attached while the conversation was open, which it no longer is: they wait rather than being left out unseen.
	const held = !attach && form.kind === "question" ? attachments.files : [];
	const fileInput = useRef<HTMLInputElement>(null);
	const [dragging, setDragging] = useState(false);
	const blocked = disabled || submitting || !!attach && !attach.ready;
	const files = attach?.files.length ?? 0;
	const everything = form.kind === "question" && !freeform && form.options.every(option => choices.includes(option.title));
	const ready = !blocked && !held.length && !(form.kind === "question" && (freeform ? !text.trim() && !files : !choices.length));
	// Enter sends the answer, as in the composer; Shift+Enter starts a new line. An editor's text is long, so Enter
	// stays a new line there.
	const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
		event.preventDefault();
		if (ready) event.currentTarget.form?.requestSubmit();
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
			: freeform ? { kind: "freeform", text }
			: { kind: "selection", selections: choices, ...(form.kind === "question" && form.allowComment && text ? { comment: text } : {}) });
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
				{form.context && <div className="question-context"><Markdown remarkPlugins={markdownPlugins()}>{form.context}</Markdown></div>}
				{form.allowMultiple && form.options.length > 2 && <button type="button" className="quiet-action choose-all" onClick={() => {
					setFreeform(false); setChoices(everything ? [] : form.options.map(option => option.title));
				}}>{everything ? "Clear all" : "Select all"}</button>}
				<div className="choices">
					{form.options.map((option, index) => <label className={`choice ${choices.includes(option.title) && !freeform ? "chosen" : ""}`} key={index} title={option.description}>
						<input type={form.allowMultiple ? "checkbox" : "radio"} name="choice" checked={!freeform && choices.includes(option.title)} onChange={() => {
							setFreeform(false);
							setChoices(form.allowMultiple
								? choices.includes(option.title) ? choices.filter(value => value !== option.title) : [...choices, option.title]
								: [option.title]);
						}} />
						<span><strong>{option.title}</strong>{option.description && <small>{option.description}</small>}</span>
					</label>)}
					{form.allowFreeform && !!form.options.length && <label className={`choice ${freeform ? "chosen" : ""}`}>
						<input type="radio" name="choice" checked={freeform} onChange={() => setFreeform(true)} /><span>Write an answer</span>
					</label>}
				</div>
				{freeform && <textarea data-autofocus aria-label="Your answer" value={text} onChange={event => setText(event.target.value)} onKeyDown={sendOnEnter} placeholder="Your answer…" rows={1} />}
				{form.allowComment && !freeform && <label>
					Comment <span className="muted">(optional)</span>
					<textarea value={text} onChange={event => setText(event.target.value)} onKeyDown={sendOnEnter} rows={1} />
				</label>}
			</>
			: <textarea data-autofocus aria-label={form.title} value={text} onChange={event => setText(event.target.value)} placeholder={form.placeholder}
				onKeyDown={form.kind === "editor" ? undefined : sendOnEnter} rows={form.kind === "editor" ? 14 : 3} />}
			{attach && <AttachmentList files={attach.files} disabled={blocked} remove={attach.remove} />}
			{attach?.progress && <p className="upload-progress" role="status">Uploading {attach.progress}</p>}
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
			<button type="button" disabled={blocked} onClick={() => void submit(null)}>Cancel</button>
			<button className="primary" disabled={!ready}>
				{form.kind === "confirm" ? "Confirm" : "submitLabel" in form && form.submitLabel ? form.submitLabel
					: settings ? "Apply" : form.kind === "question" ? "Send answer" : "Save"}
			</button>
		</div>
	</form>;
	return inline ? <section className="inline-question" aria-labelledby={`question-${interaction.id}`}>
		<header><Icon name={form.kind === "confirm" ? "check" : "chat"} /><h3 id={`question-${interaction.id}`}>{form.title}</h3></header>
		{content}
	</section> : <Modal className="question-modal" title={form.title || (settings ? "Settings" : "")} close={close}>{content}</Modal>;
}
