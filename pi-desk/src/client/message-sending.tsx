import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ChatMessage, SessionView, WorkerCommand } from "../shared/protocol.ts";
import type { InputStatus, PromptCommand } from "../shared/inputs.ts";
import type { DraftFile, useAttachments } from "./attachments.tsx";
import { dictatedKey, draftKey, type Delivery } from "./composer-keys.ts";
import type { useConfirmation } from "./confirmation.tsx";
import { api, ApiError } from "./connection.ts";
import { withComments, type Comments } from "./comments.tsx";
import { deskCommand, startsWithCommand, type DeskCommandHandlers } from "./desk-commands.ts";
import { withDictation } from "./dictation.tsx";
import { arrived, newest, queuedCount, type Outgoing } from "./outgoing.ts";
import { admittedInput, clearSubmission, createSubmission, readSubmission, submissionDraft, submissionDecision, submissionFingerprint, submissionKey, submitWithReceipt, type SubmissionReceipt } from "./input-submission.ts";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function uploadedPrompt(text: string, files: DraftFile[], session: string): PromptCommand | undefined {
  if (files.some(file => file.uploaded?.session !== session)) return;
  return { kind: "prompt", text, ...(files.length ? { attachments: files.map(file => file.uploaded!.id) } : {}) };
}

/**
 * Sending the message box: a slash command runs here or in Pi; anything else is delivered to the conversation with a
 * receipt kept in this browser, so a message whose delivery was not confirmed is checked rather than sent twice,
 * including after a reload or reconnection.
 */
export function useMessageSending({ selected, selectedRef, session, messages, connected, epoch, attachments, comments, draft, setDraft, deliveryMode, controlBusy, extensionErrors,
  commandHandlers, command, confirmation, confirmationContext, show, delivered, report }: {
  selected: string; selectedRef: { readonly current: string }; session?: SessionView;
  /** The selected conversation's messages, where a sent message arrives. */
  messages: readonly ChatMessage[]; connected: boolean; epoch: number;
  attachments: ReturnType<typeof useAttachments>; /** Go with the message, before its text. */ comments: Comments; draft: string; setDraft: Dispatch<SetStateAction<string>>; deliveryMode: Delivery;
  controlBusy: boolean; extensionErrors: readonly unknown[]; commandHandlers: DeskCommandHandlers;
  command: <T = unknown>(command: WorkerCommand) => Promise<T>;
  confirmation: ReturnType<typeof useConfirmation>; confirmationContext: string;
  /** Shows a read-only command's output. */
  show: (title: string, text: string) => void;
  /** A message was delivered: the transcript follows it. */
  delivered: () => void;
  report: (error: string) => void;
}) {
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const waiting = outgoing.filter(item => item.session === selected && !arrived(item, session, messages));
  useEffect(() => {
    if (waiting.length < outgoing.filter(item => item.session === selected).length)
      setOutgoing(list => list.filter(item => item.session !== selected || !arrived(item, session, messages)));
  }, [outgoing, session, messages, selected]);
  useEffect(() => {
    if (!connected || !session?.activation || !attachments.ready || sendingRef.current) return;
    const receipt = JSON.parse(localStorage.getItem(submissionKey(selected)) ?? "null") as SubmissionReceipt | null;
    if (!receipt) return;
    let cancelled = false;
    const { text, modelText } = submissionDraft(localStorage, selected);
    const files = attachments.files;
    void (async () => {
      const status = await readSubmission(receipt, readInput);
      if (!admittedInput(status)) return;
      const prompt = uploadedPrompt(modelText, files, selected);
      const fingerprint = prompt ? await submissionFingerprint(prompt) : undefined;
      if (cancelled || sendingRef.current) return;
      if (fingerprint === receipt.fingerprint) await finishSubmission(receipt, text, files.map(file => file.id));
      else clearSubmission(localStorage, selected, receipt.id);
    })().catch(error => { if (!cancelled) report(errorText(error)); });
    return () => { cancelled = true; };
  }, [selected, connected, epoch, session?.activation, attachments.ready]);

  async function readInput(id: string): Promise<InputStatus> {
    return (await api<{ status: InputStatus }>(`/sessions/${selected}/inputs/${id}`)).status;
  }
  async function finishSubmission(receipt: SubmissionReceipt, text: string, fileIds: string[]) {
    if (JSON.parse(localStorage.getItem(submissionKey(selected)) ?? "null")?.id !== receipt.id) return;
    try { if (fileIds.length) await attachments.clear(fileIds); }
    catch { throw new Error("Message queued on the computer, but its attachment draft could not be cleared. The receipt is retained to prevent a duplicate."); }
    if (!clearSubmission(localStorage, selected, receipt.id)) return;
    if (localStorage.getItem(draftKey(selected)) === text) { localStorage.removeItem(draftKey(selected)); localStorage.removeItem(dictatedKey(selected)); }
    if (selectedRef.current === selected) {
      setDraft(current => current === text ? "" : current); delivered();
    }
  }
  /** A message leaving now, as the conversation shows it until Pi's own copy arrives. */
  const onItsWay = (draft: string, shown: string): Outgoing => ({ id: crypto.randomUUID(), session: selected, draft, after: newest(messages), queued: queuedCount(session),
    ahead: outgoing.filter(entry => entry.session === selected && !arrived(entry, session, messages)).length,
    message: { id: `outgoing:${crypto.randomUUID()}`, order: Number.MAX_SAFE_INTEGER, revision: 0, role: "user", timestamp: Date.now(), complete: false,
      blocks: [{ type: "text", text: shown }] } });
  /** Sends text as the user's message, leaving the message box and its draft alone. Rejects when it did not go. */
  async function sendText(text: string): Promise<void> {
    if (!connected || !session?.activation || !["starting", "ready"].includes(session.state)) throw new Error("Open this conversation to send it.");
    const prompt: PromptCommand = { kind: "prompt", text };
    const receipt = createSubmission({ activation: session.activation, state: session.state, generation: session.ui?.generation }, await submissionFingerprint(prompt), "steer");
    const sent = { ...onItsWay("", text), receipt: receipt.id };
    setOutgoing(list => [...list, sent]);
    try {
      const input = await submitWithReceipt(receipt, async () => (await api<{ input: InputStatus }>(`/sessions/${selected}/inputs`, {
        id: receipt.id, activation: receipt.activation, generation: receipt.generation, command: { ...prompt, behavior: receipt.behavior },
      })).input, readInput);
      if (!admittedInput(input)) throw new Error(input.error ?? "This message was cancelled.");
      if (selectedRef.current === selected) delivered();
    } catch (error) { setOutgoing(list => list.filter(entry => entry.id !== sent.id)); throw error; }
  }
  /** Sends the draft; `dictated` text is sent with it without passing through the composer. */
  async function send(delivery: Delivery = deliveryMode, dictated?: string) {
    const shown = draft, typed = dictated === undefined ? draft : withDictation(draft, dictated);
    // A command goes by itself; the comments wait for a message.
    const carried = comments.list.length > 0 && !startsWithCommand(typed, session?.snapshot?.commands ?? [], commandHandlers), text = carried ? withComments(comments.list, typed) : typed;
    // Dictated words that can't be sent now stay in the draft rather than being lost.
    const keep = () => {
      if (dictated === undefined || selectedRef.current !== selected) return;
      setDraft(current => current === shown ? typed : current); localStorage.setItem(draftKey(selected), typed); localStorage.setItem(dictatedKey(selected), "1");
    };
    if (!text.trim() && !attachments.files.length) return;
    if (!attachments.ready || sendingRef.current || controlBusy || !connected
      || extensionErrors.length || !session?.activation || !["starting", "ready"].includes(session.state)) { keep(); return; }
    if (delivery === "now" && !session.workerRuntime?.sendNow) {
      keep(); report("This worker does not support Send now. Restart this conversation when idle to enable it."); return;
    }
    const fileIds = attachments.files.map(file => file.id);
    sendingRef.current = true; setSending(true);
    let item: Outgoing | undefined;
    const forget = () => { const id = item?.id; item = undefined; if (id) setOutgoing(list => list.filter(entry => entry.id !== id)); };
    /** The message did not go: it leaves the conversation and goes back in the box, before anything typed since. */
    const giveBack = () => {
      if (!item) { keep(); return; }
      forget();
      const stored = localStorage.getItem(draftKey(selected)) ?? "";
      const next = !stored.trim() || stored === text ? text : `${text}\n\n${stored}`;
      localStorage.setItem(draftKey(selected), next);
      if (dictated !== undefined) localStorage.setItem(dictatedKey(selected), "1");
      if (selectedRef.current === selected) setDraft(next);
    };
    try {
      const local = carried ? undefined : deskCommand(text, session.snapshot?.commands ?? [], commandHandlers);
      if (local) {
        if (fileIds.length) throw Error("Commands cannot include file attachments.");
        if (Object.hasOwn(commandHandlers, local.name)) await commandHandlers[local.name].execute(local.args);
        else {
          const info = session.snapshot?.commands.find(item => item.name === local.name);
          if (info?.execution === "read") {
            const value = await command<{ result: unknown }>({ kind: "native_read", name: local.name, args: local.args });
            if (selectedRef.current === selected) show(`/${local.name}`, typeof value.result === "string" ? value.result : JSON.stringify(value.result, null, 2) ?? "");
          } else if (info?.execution === "control") await command({ kind: "native", name: local.name, args: local.args });
          else throw Error(`/${local.name} has no Desk adapter.`);
        }
        if (localStorage.getItem(draftKey(selected)) === text) localStorage.removeItem(draftKey(selected));
        if (selectedRef.current === selected) setDraft(current => current === text ? "" : current);
        return;
      }
      // From here the comments are part of the message's text, which the saved draft holds until it has arrived.
      if (carried) { localStorage.setItem(draftKey(selected), text); comments.clear(); }
      const { modelText } = submissionDraft(localStorage, selected, text, dictated !== undefined);
      // The message shows in the conversation and leaves the box at once; Pi's own copy replaces it when it arrives.
      // The saved draft keeps it until delivery is confirmed.
      const sent: Outgoing = item = onItsWay(text, text.trim() || `${fileIds.length} attachment${fileIds.length === 1 ? "" : "s"}`);
      setOutgoing(list => [...list, sent]);
      if (selectedRef.current === selected) { setDraft(current => current === shown ? "" : current); delivered(); }
      const receiptKey = submissionKey(selected);
      let previous = JSON.parse(localStorage.getItem(receiptKey) ?? "null") as SubmissionReceipt | null;
      const status = previous ? await readSubmission(previous, readInput) : undefined;
      if (previous && admittedInput(status)) {
        // Check cached upload IDs before touching files that may already have been consumed.
        const cached = uploadedPrompt(modelText, attachments.files, session.key);
        if (cached && submissionDecision(previous, session.activation, await submissionFingerprint(cached), status) === "confirmed") {
          // It arrived before; the conversation already shows it.
          forget(); await finishSubmission(previous, text, fileIds); return;
        }
        clearSubmission(localStorage, selected, previous.id);
        previous = null;
      }
      const uploaded = await attachments.upload(session.key, value => api(`/sessions/${selected}/uploads`, {
        activation: session.activation, command: value,
      }));
      const prompt: PromptCommand = {
        kind: "prompt", text: modelText, ...(uploaded.length ? { attachments: uploaded } : {}),
      };
      const fingerprint = await submissionFingerprint(prompt);
      const decision = submissionDecision(previous, session.activation, fingerprint, status);
      const reusable = decision === "reuse";
      if (decision === "confirm"
        && !await confirmation.request({
          title: "Send this message again?", context: confirmationContext, accept: "Send again", cancel: "Keep draft",
          body: <>
            <p>The earlier delivery was not confirmed. Check its history first.
              Sending now could duplicate a message that already arrived.</p>
            {text && <pre className="confirmation-preview">{text.slice(0, 2000)}{text.length > 2000 ? "…" : ""}</pre>}
            {!!fileIds.length && <p>{fileIds.length} attachment{fileIds.length === 1 ? "" : "s"}</p>}
          </>,
        })) { giveBack(); return; }
      const receipt = reusable ? previous! : createSubmission({
        activation: session.activation, state: session.state, generation: session.ui?.generation,
      }, fingerprint, delivery);
      localStorage.setItem(receiptKey, JSON.stringify(receipt));
      setOutgoing(list => list.map(entry => entry.id === sent.id ? { ...entry, receipt: receipt.id } : entry));
      try {
        const input = await submitWithReceipt(receipt, async () => (await api<{ input: InputStatus }>(`/sessions/${selected}/inputs`, {
          id: receipt.id, activation: receipt.activation, generation: receipt.generation,
          command: { ...prompt, behavior: receipt.behavior },
        })).input, readInput);
        if (!admittedInput(input)) {
          localStorage.setItem(receiptKey, JSON.stringify({ ...receipt, requiresConfirmation: true }));
          throw new Error(input.error ?? "This message was cancelled. It was not sent again.");
        }
      }
      catch (error) {
        if (JSON.parse(localStorage.getItem(receiptKey) ?? "null")?.id === receipt.id) {
          if (error instanceof ApiError && error.status === 409) localStorage.setItem(receiptKey, JSON.stringify({ ...receipt, requiresConfirmation: true }));
        }
        throw error;
      }
      await finishSubmission(receipt, text, fileIds);
    } catch (error) {
      giveBack();
      report(`${errorText(error)} Your draft has been kept.`);
    } finally {
      sendingRef.current = false; setSending(false);
    }
  }
  /** Messages on their way in the selected conversation, and the receipts of those its pending-message cards would show. */
  return { send, sendText, sending, outgoing: waiting, outgoingReceipts: new Set(waiting.flatMap(item => item.receipt ? [item.receipt] : [])),
    /** Whether the saved draft is a message on its way, which the box leaves out. */
    inFlight: (key: string, stored: string) => outgoing.some(item => item.session === key && item.draft === stored) };
}
