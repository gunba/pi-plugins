/**
 * Ask Tool Extension - Interactive question UI for pi-coding-agent
 *
 * Refactored to use built-in TUI primitives (Container/Text/Spacer/SelectList/Editor)
 * and a custom box border instead of manual ANSI box drawing.
 */

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getMarkdownTheme, getShellConfig, resizeImage, SettingsManager } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { Type } from "typebox";
import {
   Container,
   type Component,
   decodeKittyPrintable,
   Editor,
   type EditorTheme,
   fuzzyFilter,
   Key,
   type Keybinding,
   type KeybindingsManager,
   Markdown,
   type MarkdownTheme,
   matchesKey,
   type OverlayHandle,
   Spacer,
   Text,
   type TUI,
   truncateToWidth,
   wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { renderSingleSelectRows } from "./single-select-layout.ts";
import { shellInput, type Shell } from "../pi-watch/common.ts";
import { getPresentation, type UiAnswer, type UiFile, type UiQuestion } from "../pi-ui/index.ts";

import { stripVTControlCharacters } from "node:util";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * `getMarkdownTheme()` returns a bag of closures that read through a Proxy
 * over the host's theme singleton. The Proxy only throws on property access,
 * not when the bag itself is constructed — so a naive
 * `try { getMarkdownTheme() } catch {}` silently lets a broken bag escape
 * and crashes mid-render the first time pi-tui's Markdown calls
 * `mdTheme.bold(...)`.
 *
 * That broken-bag scenario shows up whenever this extension's bundled copy
 * of `@earendil-works/pi-coding-agent` is a different module instance than
 * the host's — e.g. an older Pi still on the legacy
 * `@mariozechner/pi-coding-agent` scope (≤ 0.73.1) where npm cannot dedupe
 * across scopes, so our copy's theme singleton is never initialised
 * (`globalThis[Symbol.for("@earendil-works/pi-coding-agent:theme")]` is
 * undefined). See https://github.com/edlsh/pi-ask-user/issues/17.
 *
 * Probe `bold("")` to force the Proxy lookup eagerly; on throw, callers
 * fall back to plain `Text` rendering for context blocks.
 */
function safeMarkdownTheme(): MarkdownTheme | undefined {
   try {
      const md = getMarkdownTheme();
      if (!md) return undefined;
      md.bold("");
      return md;
   } catch {
      return undefined;
   }
}

interface QuestionOption {
   title: string;
   description?: string;
}

type AskOptionInput = QuestionOption | string;

type AskDisplayMode = "overlay" | "inline";

/** One question as the agent gives it. */
interface QuestionInput {
   question: string;
   context?: string;
   options?: AskOptionInput[];
   pick?: string | string[];
   allowMultiple?: boolean;
}

interface AskParams extends Partial<QuestionInput> {
   questions?: QuestionInput[];
   allowFreeform?: boolean;
   allowComment?: boolean;
   timeout?: number;
   done_when?: string;
   wait?: boolean;
   withdraw?: string;
}

/** A question ready to be asked. With `parts` it is several, asked in one form under this one's text and context. */
interface Question {
   question: string;
   context?: string;
   options: QuestionOption[];
   /** The options the agent recommends, by title: selected from the start. */
   picks?: string[];
   allowMultiple: boolean;
   allowFreeform: boolean;
   allowComment: boolean;
   parts?: Question[];
}

/** files: what the user attached in Desk, saved on the computer the conversation runs on. */
type AskResponse =
   | {
      kind: "selection";
      selections: string[];
      comment?: string;
      files?: UiFile[];
   }
   | {
      kind: "freeform";
      text: string;
      files?: UiFile[];
   }
   | {
      /** One for each of several questions, in the order they were asked. */
      kind: "answers";
      answers: PartResponse[];
      files?: UiFile[];
   };
type PartResponse = { question: string } & ({ kind: "selection"; selections: string[]; comment?: string } | { kind: "freeform"; text: string } | { kind: "unanswered" });

interface AskToolDetails {
   question: string;
   context?: string;
   options: QuestionOption[];
   response: AskResponse | null;
   cancelled: boolean;
   unavailable?: boolean;
   /** The question closed because its timeout passed, not because the user dismissed it. */
   timedOut?: boolean;
   /** The question closed because its done_when command succeeded. */
   detected?: boolean;
   /** A question asked without waiting (wait: false): its ID, until the answer arrives as a message. */
   pending?: string;
   /** The agent withdrew a question it had asked without waiting. */
   withdrawn?: boolean;
   /** What a call that got no answer says (wait: false, withdraw), for codemode programs, which get details, not the text. */
   note?: string;
}

/** A question asked without waiting, as recorded in the conversation so it is asked again after a restart. */
interface BackgroundQuestion extends Question { id: string }
type BackgroundRecord = { op: "ask"; question: BackgroundQuestion } | { op: "done"; id: string; withdrawn?: true };
const BACKGROUND_ENTRY = "pi-ask-user/background";
const ANSWER_MESSAGE = "pi-ask-user/answer";

type AskUIResult = AskResponse;

function displayText(text: string): string {
   return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

function normalizeOptions(given: AskOptionInput[] | string): QuestionOption[] {
   // Agents sometimes write the list as JSON text, which validation then wraps as a list of one option.
   const options = (typeof given === "string" ? [given] : given).flatMap((option): AskOptionInput[] => {
      if (typeof option !== "string" || !/^\s*\[/.test(option)) return [option];
      try {
         const parsed: unknown = JSON.parse(option);
         return Array.isArray(parsed) ? parsed as AskOptionInput[] : [option];
      } catch { return [option]; }
   });
   return options
      .map((option): QuestionOption | null => {
         if (typeof option === "string") {
            return { title: displayText(option) };
         }
         if (option && typeof option === "object" && typeof option.title === "string") {
            return { title: displayText(option.title), description: option.description === undefined ? undefined : displayText(option.description) };
         }
         return null;
      })
      .filter((option): option is QuestionOption => option !== null);
}

/** A question as the agent gave it, cleaned for display and with its picks checked against its options. */
function readyQuestion(given: QuestionInput, allowFreeform: boolean, allowComment: boolean): Question {
   const question = displayText(given.question), context = displayText(given.context ?? "").trim(), options = normalizeOptions(given.options ?? []), allowMultiple = given.allowMultiple ?? false;
   const picks = [given.pick ?? []].flat().map(pick => {
      const wanted = displayText(pick).trim().toLowerCase(), option = options.find(option => option.title.trim().toLowerCase() === wanted);
      if (!option) throw new Error(`pick is the title of the option you recommend, and "${pick}" is not an option of "${question}".`);
      return option.title;
   });
   if (picks.length > 1 && !allowMultiple) throw new Error(`"${question}" takes one of its options: pick one, or set allowMultiple.`);
   return { question, ...(context ? { context } : {}), options, ...(picks.length ? { picks } : {}), allowMultiple, allowFreeform, allowComment };
}

/** What a call asks: one question, or several as the parts of one. */
function readQuestion(given: AskParams, comments: boolean): Question {
   const { question, questions = [], allowFreeform = true, allowComment = comments } = given;
   if (!questions.length || questions.length === 1 && question === undefined) {
      const only = questions[0] ?? given;
      if (typeof only.question !== "string") throw new Error("question is required, except to withdraw a question.");
      return readyQuestion(only as QuestionInput, allowFreeform, allowComment);
   }
   if (given.options?.length || given.pick !== undefined) throw new Error("With questions, options and pick belong to each of them; question is then only their heading.");
   return { ...readyQuestion({ question: question ?? `${questions.length} questions`, context: given.context }, true, allowComment),
      parts: questions.map(part => readyQuestion(part, allowFreeform, allowComment)) };
}

function formatQuestionForMessage(item: Question): string {
   if (item.parts) return [item.question, item.context, ...item.parts.map((part, index) => `${index + 1}. ${formatQuestionForMessage(part)}`)].filter(Boolean).join("\n\n");
   return [item.question, item.context && `Context:\n${item.context}`, item.options.length && `Options:\n${formatOptionsForMessage(item.options)}`].filter(Boolean).join("\n\n");
}

function formatOptionsForMessage(options: QuestionOption[]): string {
   return options
      .map((option, index) => {
         const desc = option.description ? ` — ${option.description}` : "";
         return `${index + 1}. ${option.title}${desc}`;
      })
      .join("\n");
}

function normalizeOptionalComment(text: string | null | undefined): string | undefined {
   const trimmed = text?.trim();
   return trimmed ? trimmed : undefined;
}

function createFreeformResponse(text: string | null | undefined, files?: UiFile[]): AskResponse | null {
   const trimmed = text?.trim() ?? "";
   if (!trimmed && !files?.length) return null;
   return files?.length ? { kind: "freeform", text: trimmed, files } : { kind: "freeform", text: trimmed };
}

function createSelectionResponse(selections: string[], comment?: string | null, files?: UiFile[]): AskResponse | null {
   const normalizedSelections = selections.map((selection) => selection.trim()).filter(Boolean);
   if (normalizedSelections.length === 0) return null;

   const normalizedComment = normalizeOptionalComment(comment);
   return {
      kind: "selection", selections: normalizedSelections,
      ...(normalizedComment ? { comment: normalizedComment } : {}), ...(files?.length ? { files } : {}),
   };
}

/** A Desk answer as ask_user reports it. */
function fromAnswer(answer: UiAnswer | null, item: Question): AskResponse | null {
   switch (answer?.kind) {
      case "selection": return createSelectionResponse(answer.selections, answer.comment, answer.files);
      case "freeform": return createFreeformResponse(answer.text, answer.files);
      case "answers": return { kind: "answers", answers: (item.parts ?? []).map((part, index) => partResponse(part, fromAnswer(answer.answers[index] ?? null, part))),
         ...(answer.files?.length ? { files: answer.files } : {}) };
      default: return null;
   }
}
function partResponse(part: Question, response: AskResponse | null): PartResponse {
   return { question: part.question, ...(response && response.kind !== "answers" ? response : { kind: "unanswered" as const }) };
}

/**
 * The answer for the model: its text, the attached files' saved paths as Desk lists a message's attachments, and the
 * images themselves when the model takes images. Images are fitted to Pi's limits here: an answer to a question asked
 * without waiting arrives as a message, which Pi sends as it is, and an attached screenshot can be 8 MiB.
 */
async function answerContent(text: string, response: AskResponse | null, images: boolean): Promise<(TextContent | ImageContent)[]> {
   const files = response?.files ?? [];
   const content: (TextContent | ImageContent)[] = [{ type: "text", text: files.length ? `${text}\n\nAttached files on the host:\n${files.map(file =>
      `- ${JSON.stringify(file.name)} (${file.size} bytes): ${JSON.stringify(file.path)}`).join("\n")}` : text }];
   if (images) for (const file of files) if (/^image\/(png|jpeg|gif|webp)$/.test(file.mimeType)) {
      // One that can't be read or fitted stays listed by its path.
      try {
         const fitted = await resizeImage(readFileSync(file.path), file.mimeType);
         if (fitted) content.push({ type: "image", data: fitted.data, mimeType: fitted.mimeType });
      } catch { /* Listed by its path. */ }
   }
   return content;
}

function formatResponseSummary(response: AskResponse): string {
   if (response.kind === "answers") return response.answers.map((answer, index) =>
      `${index + 1}. ${answer.question} ${answer.kind === "unanswered" ? "(left open)" : formatResponseSummary(answer)}`).join("\n");
   if (response.kind === "freeform") return response.text || `(${response.files?.length ?? 0} attached file${response.files?.length === 1 ? "" : "s"})`;

   const selections = response.selections.join(", ");
   return response.comment ? `${selections} — ${response.comment}` : selections;
}

/** An answer after the words that introduce it: on the same line, or a line for each question. */
function formatAnswer(response: AskResponse): string {
   return (response.kind === "answers" ? "\n" : " ") + formatResponseSummary(response);
}

/** A question as Desk's form shows it. */
function toForm(item: Question): Omit<UiQuestion, "kind"> {
   return { title: item.question, context: item.context, options: item.options, ...(item.picks ? { picks: item.picks } : {}), allowMultiple: item.allowMultiple,
      allowFreeform: item.options.length === 0 || item.allowFreeform, allowComment: item.allowComment, ...(item.parts ? { parts: item.parts.map(toForm) } : {}) };
}

function buildCommentPrompt(prompt: string, selections: string[]): string {
   const label = selections.length === 1 ? "Selected option" : "Selected options";
   const lines = selections.map((selection) => `- ${selection}`).join("\n");
   return `${prompt}\n\n${label}:\n${lines}`;
}

function parseDialogSelections(input: string): string[] {
   return input
      .split(",")
      .map((selection) => selection.trim())
      .filter(Boolean);
}

function isCancelledInput(value: unknown): value is null | undefined {
   return value === null || value === undefined;
}

function isSelectionResponse(response: AskResponse): response is Extract<AskResponse, { kind: "selection" }> {
   return response.kind === "selection";
}

function createSelectListTheme(theme: Theme) {
   return {
      selectedPrefix: (t: string) => theme.fg("accent", t),
      selectedText: (t: string) => theme.fg("accent", t),
      description: (t: string) => theme.fg("muted", t),
      scrollInfo: (t: string) => theme.fg("dim", t),
      noMatch: (t: string) => theme.fg("warning", t),
   };
}

function createEditorTheme(theme: Theme): EditorTheme {
   return {
      borderColor: (s: string) => theme.fg("accent", s),
      selectList: createSelectListTheme(theme),
   };
}

const BOX_BORDER_LEFT = "│ ";
const BOX_BORDER_RIGHT = " │";
const BOX_BORDER_OVERHEAD = BOX_BORDER_LEFT.length + BOX_BORDER_RIGHT.length;

class BoxBorderTop implements Component {
   private color: (s: string) => string;
   private title?: string;
   private titleColor?: (s: string) => string;
   constructor(color: (s: string) => string, title?: string, titleColor?: (s: string) => string) {
      this.color = color;
      this.title = title;
      this.titleColor = titleColor;
   }
   invalidate(): void { }
   render(width: number): string[] {
      const inner = Math.max(0, width - 2);
      if (!this.title || inner < this.title.length + 4) {
         return [this.color(`╭${"─".repeat(inner)}╮`)];
      }
      const label = ` ${this.title} `;
      const remaining = inner - 1 - label.length;
      const titleStyle = this.titleColor ?? this.color;
      return [
         this.color("╭─") + titleStyle(label) + this.color("─".repeat(Math.max(0, remaining)) + "╮"),
      ];
   }
}

class BoxBorderBottom implements Component {
   private color: (s: string) => string;
   constructor(color: (s: string) => string) {
      this.color = color;
   }
   invalidate(): void { }
   render(width: number): string[] {
      return [this.color(`╰${"─".repeat(Math.max(0, width - 2))}╯`)];
   }
}

function formatKeyList(keys: string[]): string {
   return keys.join("/");
}

function keybindingHint(
   theme: Theme,
   keybindings: KeybindingsManager,
   keybinding: Keybinding,
   description: string,
): string {
   return `${theme.fg("dim", formatKeyList(keybindings.getKeys(keybinding)))}${theme.fg("muted", ` ${description}`)}`;
}

function literalHint(theme: Theme, key: string, description: string): string {
   return `${theme.fg("dim", key)}${theme.fg("muted", ` ${description}`)}`;
}

type ResolvedShortcut =
   | { disabled: false; spec: string; matches: (data: string) => boolean }
   | { disabled: true; spec: null; matches: (data: string) => false };

interface ResolvedAskShortcuts {
   overlayToggle: ResolvedShortcut;
   commentToggle: ResolvedShortcut;
}

const DISABLED_SHORTCUT: ResolvedShortcut = {
   disabled: true,
   spec: null,
   matches: ((_data: string) => false) as (data: string) => false,
};

const SHORTCUT_DISABLE_VALUES = new Set(["off", "none", "disabled", ""]);

function normalizeShortcutSpec(value: string | null | undefined): string | null | undefined {
   if (value === undefined) return undefined;
   if (value === null) return null;
   const trimmed = value.trim().toLowerCase();
   if (SHORTCUT_DISABLE_VALUES.has(trimmed)) return null;
   return trimmed;
}

function isValidShortcutSpec(spec: string): boolean {
   // KeyId is canonical lowercase: modifiers (`ctrl|shift|alt|super`) joined by `+`,
   // plus a base key. We do a light syntactic sanity check; matchesKey() does the rest.
   if (!spec) return false;
   if (!/^[a-z0-9+_\-!@#$%^&*()|~`'":;,./<>?[\]{}=\\]+$/i.test(spec)) return false;
   if (spec.startsWith("+") || spec.endsWith("+")) return false;
   if (spec.includes("++")) return false;
   return true;
}

function buildShortcut(spec: string): ResolvedShortcut {
   return {
      disabled: false,
      spec,
      matches: (data: string) => matchesKey(data, spec as any),
   };
}

function resolveShortcut(envValue: string | undefined, defaultSpec: string): ResolvedShortcut {
   const candidates: Array<string | undefined> = [envValue, defaultSpec];
   for (const raw of candidates) {
      const normalized = normalizeShortcutSpec(raw);
      if (normalized === undefined) continue; // not provided, fall through
      if (normalized === null) return DISABLED_SHORTCUT; // explicit disable
      if (isValidShortcutSpec(normalized)) return buildShortcut(normalized);
      // Invalid spec: silently fall through to next candidate.
   }
   return DISABLED_SHORTCUT;
}

type AskMode = "select" | "freeform" | "comment";

const ASK_OVERLAY_MAX_HEIGHT_RATIO = 0.85;
const ASK_OVERLAY_WIDTH: `${number}%` = "92%";
const ASK_OVERLAY_MAX_HEIGHT: `${number}%` = "85%";
const ASK_OVERLAY_MIN_WIDTH = 40;
const SINGLE_SELECT_SPLIT_PANE_MIN_WIDTH = 84;
const SINGLE_SELECT_SPLIT_PANE_LEFT_MIN_WIDTH = 32;
const SINGLE_SELECT_SPLIT_PANE_RIGHT_MIN_WIDTH = 28;
const SINGLE_SELECT_SPLIT_PANE_SEPARATOR = " │ ";
const FREEFORM_SENTINEL = "\u270f\ufe0f Type custom response...";
const COMMENT_TOGGLE_LABEL = "Add extra context after selection";
const DEFAULT_OVERLAY_TOGGLE_KEY = "alt+o";
const DEFAULT_COMMENT_TOGGLE_KEY = "ctrl+g";

// Vim-style aliases for navigating option lists. ctrl+j/k are safe in the
// searchable single-select because they don't collide with fuzzy-search input.
const VIM_SELECT_UP_KEY = Key.ctrl("k");
const VIM_SELECT_DOWN_KEY = Key.ctrl("j");

function matchesSelectUp(data: string, keybindings: KeybindingsManager): boolean {
   return (
      keybindings.matches(data, "tui.select.up") ||
      matchesKey(data, Key.shift("tab")) ||
      matchesKey(data, VIM_SELECT_UP_KEY)
   );
}

function matchesSelectDown(data: string, keybindings: KeybindingsManager): boolean {
   return (
      keybindings.matches(data, "tui.select.down") ||
      matchesKey(data, Key.tab) ||
      matchesKey(data, VIM_SELECT_DOWN_KEY)
   );
}

function buildCustomUIOptions(displayMode: AskDisplayMode, onHandle: (handle: OverlayHandle) => void) {
   if (displayMode === "inline") return undefined;
   return {
      overlay: true,
      overlayOptions: {
         anchor: "center" as const,
         width: ASK_OVERLAY_WIDTH,
         minWidth: ASK_OVERLAY_MIN_WIDTH,
         maxHeight: ASK_OVERLAY_MAX_HEIGHT,
         margin: 1,
      },
      onHandle,
   };
}

class MultiSelectList implements Component {
   private options: QuestionOption[];
   private allowFreeform: boolean;
   private allowComment: boolean;
   private theme: Theme;
   private keybindings: KeybindingsManager;
   private commentToggle: ResolvedShortcut;
   private selectedIndex = 0;
   private checked = new Set<number>();
   private commentEnabled = false;
   private cachedWidth?: number;
   private cachedLines?: string[];

   public onCancel?: () => void;
   public onSubmit?: (result: string[]) => void;
   public onEnterFreeform?: () => void;

   constructor(
      options: QuestionOption[],
      allowFreeform: boolean,
      allowComment: boolean,
      theme: Theme,
      keybindings: KeybindingsManager,
      commentToggle: ResolvedShortcut,
   ) {
      this.options = options;
      this.allowFreeform = allowFreeform;
      this.allowComment = allowComment;
      this.theme = theme;
      this.keybindings = keybindings;
      this.commentToggle = commentToggle;
   }

   public isCommentEnabled(): boolean {
      return this.commentEnabled;
   }

   invalidate(): void {
      this.cachedWidth = undefined;
      this.cachedLines = undefined;
   }

   private getItemCount(): number {
      return this.options.length + (this.allowComment ? 1 : 0) + (this.allowFreeform ? 1 : 0);
   }

   private getCommentToggleIndex(): number | null {
      return this.allowComment ? this.options.length : null;
   }

   private getFreeformIndex(): number {
      return this.options.length + (this.allowComment ? 1 : 0);
   }

   private isCommentToggleRow(index: number): boolean {
      const toggleIndex = this.getCommentToggleIndex();
      return toggleIndex !== null && index === toggleIndex;
   }

   private isFreeformRow(index: number): boolean {
      return this.allowFreeform && index === this.getFreeformIndex();
   }

   private toggle(index: number): void {
      if (index < 0 || index >= this.options.length) return;
      if (this.checked.has(index)) this.checked.delete(index);
      else this.checked.add(index);
   }

   private toggleComment(): void {
      if (!this.allowComment) return;
      this.commentEnabled = !this.commentEnabled;
      this.invalidate();
   }

   handleInput(data: string): void {
      if (this.keybindings.matches(data, "tui.select.cancel")) {
         this.onCancel?.();
         return;
      }

      const count = this.getItemCount();
      if (count === 0) {
         this.onCancel?.();
         return;
      }

      if (this.allowComment && !this.commentToggle.disabled && this.commentToggle.matches(data)) {
         this.toggleComment();
         return;
      }

      if (matchesSelectUp(data, this.keybindings)) {
         this.selectedIndex = this.selectedIndex === 0 ? count - 1 : this.selectedIndex - 1;
         this.invalidate();
         return;
      }

      if (matchesSelectDown(data, this.keybindings)) {
         this.selectedIndex = this.selectedIndex === count - 1 ? 0 : this.selectedIndex + 1;
         this.invalidate();
         return;
      }

      const numMatch = data.match(/^[1-9]$/);
      if (numMatch) {
         const idx = Number.parseInt(numMatch[0], 10) - 1;
         if (idx >= 0 && idx < this.options.length) {
            this.toggle(idx);
            this.selectedIndex = Math.min(idx, count - 1);
            this.invalidate();
         }
         return;
      }

      if (matchesKey(data, Key.space)) {
         if (this.isCommentToggleRow(this.selectedIndex)) {
            this.toggleComment();
            return;
         }
         if (this.isFreeformRow(this.selectedIndex)) {
            this.onEnterFreeform?.();
            return;
         }
         this.toggle(this.selectedIndex);
         this.invalidate();
         return;
      }

      if (this.keybindings.matches(data, "tui.select.confirm")) {
         if (this.isCommentToggleRow(this.selectedIndex)) {
            this.toggleComment();
            return;
         }
         if (this.isFreeformRow(this.selectedIndex)) {
            this.onEnterFreeform?.();
            return;
         }

         const selectedTitles = Array.from(this.checked)
            .sort((a, b) => a - b)
            .map((i) => this.options[i]?.title)
            .filter((t): t is string => !!t);

         const fallback = this.options[this.selectedIndex]?.title;
         const result = selectedTitles.length > 0 ? selectedTitles : fallback ? [fallback] : [];

         if (result.length > 0) this.onSubmit?.(result);
         else this.onCancel?.();
      }
   }

   render(width: number): string[] {
      if (this.cachedLines && this.cachedWidth === width) {
         return this.cachedLines;
      }

      const theme = this.theme;
      const count = this.getItemCount();
      const maxVisible = Math.min(count, 10);

      if (count === 0) {
         this.cachedLines = [theme.fg("warning", "No options")];
         this.cachedWidth = width;
         return this.cachedLines;
      }

      const startIndex = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), count - maxVisible));
      const endIndex = Math.min(startIndex + maxVisible, count);

      const lines: string[] = [];

      for (let i = startIndex; i < endIndex; i++) {
         const isSelected = i === this.selectedIndex;
         const prefix = isSelected ? theme.fg("accent", "→") : " ";

         if (this.isCommentToggleRow(i)) {
            const checkbox = this.commentEnabled ? theme.fg("success", "[✓]") : theme.fg("dim", "[ ]");
            const label = isSelected
               ? theme.fg("accent", theme.bold(COMMENT_TOGGLE_LABEL))
               : theme.fg("text", theme.bold(COMMENT_TOGGLE_LABEL));
            lines.push(truncateToWidth(`${prefix}   ${checkbox} ${label}`, width, ""));
            continue;
         }

         if (this.isFreeformRow(i)) {
            const label = theme.fg("text", theme.bold("Type something."));
            const desc = theme.fg("muted", "Enter a custom response");
            const line = `${prefix}   ${label} ${theme.fg("dim", "—")} ${desc}`;
            lines.push(truncateToWidth(line, width, ""));
            continue;
         }

         const option = this.options[i];
         if (!option) continue;

         const checkbox = this.checked.has(i) ? theme.fg("success", "[✓]") : theme.fg("dim", "[ ]");
         const num = theme.fg("dim", `${i + 1}.`);
         const title = isSelected
            ? theme.fg("accent", theme.bold(option.title))
            : theme.fg("text", theme.bold(option.title));

         const firstLine = `${prefix} ${num} ${checkbox} ${title}`;
         lines.push(truncateToWidth(firstLine, width, ""));

         if (option.description) {
            const indent = "      ";
            const wrapWidth = Math.max(10, width - indent.length);
            const wrapped = wrapTextWithAnsi(option.description, wrapWidth);
            for (const w of wrapped) {
               lines.push(truncateToWidth(indent + theme.fg("muted", w), width, ""));
            }
         }
      }

      if (startIndex > 0 || endIndex < count) {
         lines.push(theme.fg("dim", truncateToWidth(`  (${this.selectedIndex + 1}/${count})`, width, "")));
      }

      this.cachedWidth = width;
      this.cachedLines = lines;
      return lines;
   }
}

class WrappedSingleSelectList implements Component {
   private options: QuestionOption[];
   private allowFreeform: boolean;
   private allowComment: boolean;
   private theme: Theme;
   private keybindings: KeybindingsManager;
   private commentToggle: ResolvedShortcut;
   private selectedIndex = 0;
   private searchQuery = "";
   private commentEnabled = false;
   private maxVisibleRows = 12;
   private cachedWidth?: number;
   private cachedLines?: string[];

   public onCancel?: () => void;
   public onSubmit?: (result: string) => void;
   public onEnterFreeform?: () => void;

   constructor(
      options: QuestionOption[],
      allowFreeform: boolean,
      allowComment: boolean,
      theme: Theme,
      keybindings: KeybindingsManager,
      commentToggle: ResolvedShortcut,
   ) {
      this.options = options;
      this.allowFreeform = allowFreeform;
      this.allowComment = allowComment;
      this.theme = theme;
      this.keybindings = keybindings;
      this.commentToggle = commentToggle;
   }

   public isCommentEnabled(): boolean {
      return this.commentEnabled;
   }

   setMaxVisibleRows(rows: number): void {
      const next = Math.max(1, Math.floor(rows));
      if (next !== this.maxVisibleRows) {
         this.maxVisibleRows = next;
         this.invalidate();
      }
   }

   invalidate(): void {
      this.cachedWidth = undefined;
      this.cachedLines = undefined;
   }

   private getFilteredOptions(): QuestionOption[] {
      return fuzzyFilter(this.options, this.searchQuery, (option) => `${option.title} ${option.description ?? ""}`);
   }

   private getItemCount(filteredOptions: QuestionOption[]): number {
      return filteredOptions.length + (this.allowComment ? 1 : 0) + (this.allowFreeform ? 1 : 0);
   }

   private isCommentToggleRow(index: number, filteredOptions: QuestionOption[]): boolean {
      return this.allowComment && index === filteredOptions.length;
   }

   private isFreeformRow(index: number, filteredOptions: QuestionOption[]): boolean {
      return this.allowFreeform && index === filteredOptions.length + (this.allowComment ? 1 : 0);
   }

   private toggleComment(): void {
      if (!this.allowComment) return;
      this.commentEnabled = !this.commentEnabled;
      this.invalidate();
   }

   private setSearchQuery(query: string): void {
      this.searchQuery = query;
      this.selectedIndex = 0;
      this.invalidate();
   }

   private popSearchCharacter(): void {
      if (!this.searchQuery) return;
      const characters = [...this.searchQuery];
      characters.pop();
      this.setSearchQuery(characters.join(""));
   }

   private getPrintableInput(data: string): string | null {
      const kittyPrintable = decodeKittyPrintable(data);
      if (kittyPrintable !== undefined) return kittyPrintable;

      const characters = [...data];
      if (characters.length !== 1) return null;

      const [character] = characters;
      if (!character) return null;

      const code = character.charCodeAt(0);
      if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
         return null;
      }

      return character;
   }

   private styleListLine(line: string, width: number, isSelected: boolean): string {
      const trimmed = line.trim();

      if (trimmed.startsWith("(")) {
         return truncateToWidth(this.theme.fg("dim", line), width, "");
      }

      if (isSelected) {
         return truncateToWidth(this.theme.fg("accent", this.theme.bold(line)), width, "");
      }

      if (line.startsWith("      ")) {
         return truncateToWidth(this.theme.fg("muted", line), width, "");
      }

      if (line.startsWith("→")) {
         return truncateToWidth(this.theme.fg("accent", this.theme.bold(line)), width, "");
      }

      return truncateToWidth(this.theme.fg("text", line), width, "");
   }

   private getSplitPaneWidths(width: number): { left: number; right: number } | null {
      if (width < SINGLE_SELECT_SPLIT_PANE_MIN_WIDTH) return null;

      const availableWidth = width - SINGLE_SELECT_SPLIT_PANE_SEPARATOR.length;
      if (availableWidth < SINGLE_SELECT_SPLIT_PANE_LEFT_MIN_WIDTH + SINGLE_SELECT_SPLIT_PANE_RIGHT_MIN_WIDTH) {
         return null;
      }

      const preferredLeftWidth = Math.floor(availableWidth * 0.42);
      const left = Math.max(
         SINGLE_SELECT_SPLIT_PANE_LEFT_MIN_WIDTH,
         Math.min(preferredLeftWidth, availableWidth - SINGLE_SELECT_SPLIT_PANE_RIGHT_MIN_WIDTH),
      );
      const right = availableWidth - left;

      if (right < SINGLE_SELECT_SPLIT_PANE_RIGHT_MIN_WIDTH) return null;
      return { left, right };
   }

   private buildListLines(width: number, filteredOptions: QuestionOption[], hideDescriptions = false): string[] {
      const lines: string[] = [];
      const count = this.getItemCount(filteredOptions);
      const searchValue = this.searchQuery ? this.theme.fg("text", this.searchQuery) : this.theme.fg("dim", "type to filter");
      lines.push(truncateToWidth(`${this.theme.fg("accent", "Filter:")} ${searchValue}`, width, ""));

      if (this.searchQuery && filteredOptions.length === 0) {
         lines.push(truncateToWidth(this.theme.fg("warning", "No matching options"), width, ""));
      }

      if (count === 0) {
         if (!this.searchQuery) {
            lines.push(truncateToWidth(this.theme.fg("warning", "No options"), width, ""));
         }
         return lines.slice(0, this.maxVisibleRows);
      }

      const maxRows = Math.max(1, this.maxVisibleRows - lines.length);
      const optionRows = renderSingleSelectRows({
         options: filteredOptions,
         selectedIndex: this.selectedIndex,
         width,
         allowFreeform: this.allowFreeform,
         allowComment: this.allowComment,
         commentEnabled: this.commentEnabled,
         maxRows,
         hideDescriptions,
      });
      const optionLines = optionRows.map((row) => this.styleListLine(row.line, width, row.selected));

      lines.push(...optionLines);
      return lines.slice(0, this.maxVisibleRows);
   }

   private buildPreviewLines(width: number, filteredOptions: QuestionOption[], maxLines: number): string[] {
      if (maxLines <= 0) return [];

      const mdTheme = safeMarkdownTheme();

      let md = "";

      if (this.isCommentToggleRow(this.selectedIndex, filteredOptions)) {
         md += "## Additional context\n\n";
         md += `Currently: **${this.commentEnabled ? "Enabled" : "Disabled"}**\n\n`;
         md += "Turn this on when the selected option needs extra explanation before the tool submits.\n";
      } else if (this.isFreeformRow(this.selectedIndex, filteredOptions)) {
         md += "## Custom response\n\n";
         md += "Open the editor to write **any** answer.\n\n";
         md += "*Use this when none of the listed options fit.*\n";
         if (this.searchQuery) {
            md += `\n> Current filter: \`${this.searchQuery}\`\n`;
         }
      } else {
         const selected = filteredOptions[this.selectedIndex];
         if (!selected) {
            md += "*No option selected*\n";
         } else {
            md += `## ${selected.title}\n\n`;
            if (selected.description?.trim()) {
               md += `${selected.description}\n`;
            } else {
               md += "*No additional details provided for this option.*\n";
            }
            md += `\n---\n\nPress \`Enter\` to select this option.\n`;
            if (this.searchQuery) {
               md += `\n> Filter: \`${this.searchQuery}\`\n`;
            }
         }
      }

      let lines: string[];
      if (mdTheme) {
         const mdComponent = new Markdown(md.trim(), 0, 0, mdTheme);
         lines = [...mdComponent.render(width)];
      } else {
         lines = [];
         for (const line of wrapTextWithAnsi(md.trim(), Math.max(10, width))) {
            lines.push(truncateToWidth(line, width, ""));
         }
      }

      while (lines.length > 0 && lines[lines.length - 1]?.trim() === "") {
         lines.pop();
      }

      if (lines.length <= maxLines) return lines;
      if (maxLines === 1) return [truncateToWidth(this.theme.fg("dim", "…"), width, "")];

      const visibleLines = lines.slice(0, maxLines - 1);
      visibleLines.push(truncateToWidth(this.theme.fg("dim", "…"), width, ""));
      return visibleLines;
   }

   handleInput(data: string): void {
      if (this.searchQuery && matchesKey(data, Key.escape)) {
         this.setSearchQuery("");
         return;
      }

      if (this.keybindings.matches(data, "tui.select.cancel")) {
         this.onCancel?.();
         return;
      }

      if (this.allowComment && !this.commentToggle.disabled && this.commentToggle.matches(data)) {
         this.toggleComment();
         return;
      }

      const filteredOptions = this.getFilteredOptions();
      const count = this.getItemCount(filteredOptions);

      if (matchesSelectUp(data, this.keybindings) && count > 0) {
         this.selectedIndex = this.selectedIndex === 0 ? count - 1 : this.selectedIndex - 1;
         this.invalidate();
         return;
      }

      if (matchesSelectDown(data, this.keybindings) && count > 0) {
         this.selectedIndex = this.selectedIndex === count - 1 ? 0 : this.selectedIndex + 1;
         this.invalidate();
         return;
      }

      const numMatch = data.match(/^[1-9]$/);
      if (numMatch && filteredOptions.length > 0) {
         const idx = Number.parseInt(numMatch[0], 10) - 1;
         if (idx >= 0 && idx < filteredOptions.length) {
            this.selectedIndex = idx;
            this.invalidate();
            return;
         }
      }

      if (matchesKey(data, Key.space) && count > 0 && this.isCommentToggleRow(this.selectedIndex, filteredOptions)) {
         this.toggleComment();
         return;
      }

      if (this.keybindings.matches(data, "tui.select.confirm") && count > 0) {
         if (this.isCommentToggleRow(this.selectedIndex, filteredOptions)) {
            this.toggleComment();
            return;
         }
         if (this.isFreeformRow(this.selectedIndex, filteredOptions)) {
            this.onEnterFreeform?.();
            return;
         }

         const result = filteredOptions[this.selectedIndex]?.title;
         if (result) this.onSubmit?.(result);
         else this.onCancel?.();
         return;
      }

      if (this.keybindings.matches(data, "tui.editor.deleteCharBackward") || matchesKey(data, Key.backspace)) {
         this.popSearchCharacter();
         return;
      }

      const printableInput = this.getPrintableInput(data);
      if (printableInput) {
         this.setSearchQuery(this.searchQuery + printableInput);
      }
   }

   render(width: number): string[] {
      if (this.cachedLines && this.cachedWidth === width) {
         return this.cachedLines;
      }

      const filteredOptions = this.getFilteredOptions();
      const count = this.getItemCount(filteredOptions);
      this.selectedIndex = count > 0 ? Math.max(0, Math.min(this.selectedIndex, count - 1)) : 0;

      const splitPane = this.getSplitPaneWidths(width);
      let lines: string[];

      if (!splitPane) {
         lines = this.buildListLines(width, filteredOptions);
      } else {
         const listLines = this.buildListLines(splitPane.left, filteredOptions, true);
         const previewLines = this.buildPreviewLines(splitPane.right, filteredOptions, this.maxVisibleRows);
         const rowCount = Math.min(this.maxVisibleRows, Math.max(listLines.length, previewLines.length));
         const separator = this.theme.fg("dim", SINGLE_SELECT_SPLIT_PANE_SEPARATOR);
         lines = Array.from({ length: rowCount }, (_, index) => {
            const left = truncateToWidth(listLines[index] ?? "", splitPane.left, "", true);
            const right = truncateToWidth(previewLines[index] ?? "", splitPane.right, "");
            return `${left}${separator}${right}`;
         });
      }

      this.cachedWidth = width;
      this.cachedLines = lines;
      return lines;
   }
}

/**
 * Interactive ask UI. Uses a root Container for layout and swaps the center
 * component between SelectList/MultiSelectList and an Editor (freeform mode).
 */
class AskComponent extends Container {
   private question: string;
   private context?: string;
   private options: QuestionOption[];
   private allowMultiple: boolean;
   private allowFreeform: boolean;
   private allowComment: boolean;
   private displayMode: AskDisplayMode;
   private tui: TUI;
   private theme: Theme;
   private keybindings: KeybindingsManager;
   private shortcuts: ResolvedAskShortcuts;
   private onDone: (result: AskUIResult | null) => void;

   private mode: AskMode = "select";
   private pendingSelections: string[] = [];
   private freeformDraft = "";
   private commentDraft = "";

   // Static layout components
   private titleText: Text;
   private questionText: Text;
   private contextComponent?: Component;
   private modeContainer: Container;
   private helpText: Text;

   // Mode components
   private singleSelectList?: WrappedSingleSelectList;
   private multiSelectList?: MultiSelectList;
   private editor?: Editor;

   // Focusable - propagate to Editor for IME cursor positioning
   private _focused = false;
   get focused(): boolean {
      return this._focused;
   }
   set focused(value: boolean) {
      this._focused = value;
      if (this.editor && (this.mode === "freeform" || this.mode === "comment")) {
         this.editor.focused = value;
      }
   }

   constructor(
      question: string,
      context: string | undefined,
      options: QuestionOption[],
      allowMultiple: boolean,
      allowFreeform: boolean,
      allowComment: boolean,
      displayMode: AskDisplayMode,
      tui: TUI,
      theme: Theme,
      keybindings: KeybindingsManager,
      shortcuts: ResolvedAskShortcuts,
      onDone: (result: AskUIResult | null) => void,
   ) {
      super();

      this.question = question;
      this.context = context;
      this.options = options;
      this.allowMultiple = allowMultiple;
      this.allowFreeform = allowFreeform;
      this.allowComment = allowComment;
      this.displayMode = displayMode;
      this.tui = tui;
      this.theme = theme;
      this.keybindings = keybindings;
      this.shortcuts = shortcuts;
      this.onDone = onDone;

      // Layout skeleton
      this.addChild(new BoxBorderTop(
         (s: string) => theme.fg("accent", s),
         "ask_user",
         (s: string) => theme.fg("dim", theme.bold(s)),
      ));
      this.addChild(new Spacer(1));

      this.titleText = new Text("", 1, 0);
      this.addChild(this.titleText);
      this.addChild(new Spacer(1));

      this.questionText = new Text("", 1, 0);
      this.addChild(this.questionText);

      if (this.context) {
         this.addChild(new Spacer(1));
         const mdTheme = safeMarkdownTheme();
         if (mdTheme) {
            this.contextComponent = new Markdown("", 1, 0, mdTheme);
         } else {
            this.contextComponent = new Text("", 1, 0);
         }
         this.addChild(this.contextComponent);
      }

      this.addChild(new Spacer(1));

      this.modeContainer = new Container();
      this.addChild(this.modeContainer);

      this.addChild(new Spacer(1));
      this.helpText = new Text("", 1, 0);
      this.addChild(this.helpText);

      this.addChild(new Spacer(1));
      this.addChild(new BoxBorderBottom((s: string) => theme.fg("accent", s)));

      this.updateStaticText();
      this.showSelectMode();
   }

   override invalidate(): void {
      super.invalidate();
      this.updateStaticText();
      this.updateHelpText();
   }

   override render(width: number): string[] {
      const innerWidth = Math.max(1, width - BOX_BORDER_OVERHEAD);

      if (this.mode === "select" && !this.allowMultiple) {
         const overlayMaxHeight = Math.max(12, Math.floor(this.tui.terminal.rows * ASK_OVERLAY_MAX_HEIGHT_RATIO));
         const staticLines = this.countStaticLines(innerWidth);
         const availableOptionRows = Math.max(4, overlayMaxHeight - staticLines);
         this.ensureSingleSelectList().setMaxVisibleRows(availableOptionRows);
      }

      // Render children at the inner width (excluding side border characters)
      const rawLines = super.render(innerWidth);

      // First and last lines are the top/bottom box borders — pass through at full width.
      // All inner lines get wrapped with side borders.
      const borderColor = (s: string) => this.theme.fg("accent", s);
      const titleColor = (s: string) => this.theme.fg("dim", this.theme.bold(s));
      return rawLines.map((line, index) => {
         if (index === 0 || index === rawLines.length - 1) {
            // Box top/bottom borders already rendered at innerWidth — re-render at full width
            if (index === 0) return new BoxBorderTop(borderColor, "ask_user", titleColor).render(width)[0];
            return new BoxBorderBottom(borderColor).render(width)[0];
         }
         const padded = truncateToWidth(line, innerWidth, "", true);
         return `${borderColor(BOX_BORDER_LEFT)}${padded}${borderColor(BOX_BORDER_RIGHT)}`;
      }).map((line) => truncateToWidth(line, Math.max(0, width), ""));
   }

   private countWrappedLines(text: string, width: number): number {
      return Math.max(1, wrapTextWithAnsi(text, Math.max(10, width - 2)).length);
   }

   private countStaticLines(width: number): number {
      const titleLines = 1;
      const questionLines = this.countWrappedLines(this.question, width);
      const contextLines = this.context ? 1 + this.countWrappedLines(this.context, width) : 0;
      const helpLines = 1;
      const borderLines = 2;
      const spacerLines = this.context ? 6 : 5;
      return borderLines + spacerLines + titleLines + questionLines + contextLines + helpLines;
   }

   private updateStaticText(): void {
      const theme = this.theme;
      const title = this.mode === "comment" ? "Optional comment" : "Question";
      this.titleText.setText(theme.fg("accent", theme.bold(title)));
      this.questionText.setText(theme.fg("text", theme.bold(this.question)));
      if (this.contextComponent && this.context) {
         if (this.contextComponent instanceof Markdown) {
            (this.contextComponent as Markdown).setText(
               `**Context:**\n${this.context}`,
            );
         } else {
            (this.contextComponent as Text).setText(
               `${theme.fg("accent", theme.bold("Context:"))}\n${theme.fg("dim", this.context)}`,
            );
         }
      }
   }

   private updateHelpText(): void {
      const theme = this.theme;
      const overlayHint = this.displayMode === "overlay" && !this.shortcuts.overlayToggle.disabled
         ? literalHint(theme, this.shortcuts.overlayToggle.spec, "hide")
         : null;
      const commentHint = this.allowComment && !this.shortcuts.commentToggle.disabled
         ? literalHint(theme, this.shortcuts.commentToggle.spec, "toggle context")
         : null;
      if (this.mode === "freeform" || this.mode === "comment") {
         const alternateCancelKeys = this.keybindings
            .getKeys("tui.select.cancel")
            .filter((key) => key !== "escape" && key !== "esc");
         const hints = [
            keybindingHint(theme, this.keybindings, "tui.input.submit", this.mode === "comment" ? "submit/skip" : "submit"),
            keybindingHint(theme, this.keybindings, "tui.input.newLine", "newline"),
            literalHint(theme, "esc", "back"),
            overlayHint,
            alternateCancelKeys.length > 0 ? literalHint(theme, formatKeyList(alternateCancelKeys), "cancel") : null,
         ]
            .filter((hint): hint is string => !!hint)
            .join(" • ");
         this.helpText.setText(theme.fg("dim", hints));
         return;
      }

      if (this.allowMultiple) {
         const hints = [
            literalHint(theme, "↑↓", "navigate"),
            literalHint(theme, "space", "toggle"),
            commentHint,
            overlayHint,
            keybindingHint(theme, this.keybindings, "tui.select.confirm", "submit"),
            keybindingHint(theme, this.keybindings, "tui.select.cancel", "cancel"),
         ]
            .filter((hint): hint is string => !!hint)
            .join(" • ");
         this.helpText.setText(theme.fg("dim", hints));
      } else {
         const alternateCancelKeys = this.keybindings
            .getKeys("tui.select.cancel")
            .filter((key) => key !== "escape" && key !== "esc");
         const hints = [
            literalHint(theme, "type", "filter"),
            keybindingHint(theme, this.keybindings, "tui.editor.deleteCharBackward", "erase"),
            literalHint(theme, "↑↓", "navigate"),
            commentHint,
            overlayHint,
            keybindingHint(theme, this.keybindings, "tui.select.confirm", "select"),
            literalHint(theme, "esc", "clear/cancel"),
            alternateCancelKeys.length > 0
               ? literalHint(theme, formatKeyList(alternateCancelKeys), "cancel")
               : null,
         ]
            .filter((hint): hint is string => !!hint)
            .join(" • ");
         this.helpText.setText(theme.fg("dim", hints));
      }
   }

   private ensureSingleSelectList(): WrappedSingleSelectList {
      if (this.singleSelectList) return this.singleSelectList;

      const list = new WrappedSingleSelectList(
         this.options,
         this.allowFreeform,
         this.allowComment,
         this.theme,
         this.keybindings,
         this.shortcuts.commentToggle,
      );
      list.onSubmit = (result) => this.handleSelectionSubmit([result], list.isCommentEnabled());
      list.onCancel = () => this.onDone(null);
      list.onEnterFreeform = () => this.showFreeformMode();

      this.singleSelectList = list;
      return list;
   }

   private ensureMultiSelectList(): MultiSelectList {
      if (this.multiSelectList) return this.multiSelectList;

      const list = new MultiSelectList(
         this.options,
         this.allowFreeform,
         this.allowComment,
         this.theme,
         this.keybindings,
         this.shortcuts.commentToggle,
      );
      list.onCancel = () => this.onDone(null);
      list.onSubmit = (result) => this.handleSelectionSubmit(result, list.isCommentEnabled());
      list.onEnterFreeform = () => this.showFreeformMode();

      this.multiSelectList = list;
      return list;
   }

   private ensureEditor(): Editor {
      if (this.editor) return this.editor;
      const editor = new Editor(this.tui, createEditorTheme(this.theme));
      editor.disableSubmit = false;
      editor.onSubmit = (text: string) => {
         this.handleEditorSubmit(text);
      };
      this.editor = editor;
      return editor;
   }

   private saveEditorDraft(): void {
      if (!this.editor) return;
      const currentText = this.editor.getText();
      if (this.mode === "freeform") {
         this.freeformDraft = currentText;
      } else if (this.mode === "comment") {
         this.commentDraft = currentText;
      }
   }

   private setEditorText(text: string): void {
      this.ensureEditor().setText(text);
   }

   private handleSelectionSubmit(selections: string[], wantsComment: boolean): void {
      if (this.allowComment && wantsComment) {
         this.pendingSelections = selections;
         this.commentDraft = "";
         this.showCommentMode();
         return;
      }

      this.onDone(createSelectionResponse(selections));
   }

   private handleEditorSubmit(text: string): void {
      if (this.mode === "freeform") {
         this.onDone(createFreeformResponse(text));
         return;
      }

      if (this.mode === "comment") {
         this.commentDraft = text;
         this.onDone(createSelectionResponse(this.pendingSelections, text));
      }
   }

   private showSelectMode(): void {
      if (this.mode === "freeform" || this.mode === "comment") {
         this.saveEditorDraft();
      }

      this.mode = "select";
      this.pendingSelections = [];
      this.modeContainer.clear();

      if (this.allowMultiple) {
         this.modeContainer.addChild(this.ensureMultiSelectList());
      } else {
         this.modeContainer.addChild(this.ensureSingleSelectList());
      }

      this.updateHelpText();
      this.invalidate();
      this.tui.requestRender();
   }

   private showFreeformMode(): void {
      if (this.mode === "comment") {
         this.saveEditorDraft();
      }

      this.mode = "freeform";
      this.modeContainer.clear();

      const editor = this.ensureEditor();
      this.setEditorText(this.freeformDraft);
      editor.focused = this._focused;

      this.modeContainer.addChild(new Text(this.theme.fg("accent", this.theme.bold("Custom response")), 1, 0));
      this.modeContainer.addChild(new Spacer(1));
      this.modeContainer.addChild(editor);

      this.updateHelpText();
      this.invalidate();
      this.tui.requestRender();
   }

   private showCommentMode(): void {
      if (this.mode === "freeform") {
         this.saveEditorDraft();
      }

      this.mode = "comment";
      this.modeContainer.clear();

      const editor = this.ensureEditor();
      this.setEditorText(this.commentDraft);
      editor.focused = this._focused;

      const selectedLabel = this.pendingSelections.length === 1 ? "Selected option:" : "Selected options:";
      this.modeContainer.addChild(new Text(this.theme.fg("accent", this.theme.bold(selectedLabel)), 1, 0));
      this.modeContainer.addChild(new Text(this.theme.fg("text", this.pendingSelections.join(", ")), 1, 0));
      this.modeContainer.addChild(new Spacer(1));
      this.modeContainer.addChild(editor);

      this.updateHelpText();
      this.invalidate();
      this.tui.requestRender();
   }

   handleInput(data: string): void {
      if (this.mode === "freeform" || this.mode === "comment") {
         if (matchesKey(data, Key.escape)) {
            this.showSelectMode();
            return;
         }

         if (this.keybindings.matches(data, "tui.select.cancel")) {
            this.onDone(null);
            return;
         }

         this.ensureEditor().handleInput(data);
         this.tui.requestRender();
         return;
      }

      if (this.allowMultiple) {
         this.ensureMultiSelectList().handleInput?.(data);
         this.tui.requestRender();
         return;
      }

      this.ensureSingleSelectList().handleInput?.(data);
      this.tui.requestRender();
   }
}

/**
 * RPC/headless fallback: use dialog methods (select/input) instead of the rich TUI overlay.
 * ctx.ui.custom() returns undefined in RPC mode, so we degrade gracefully.
 */
async function askViaDialogs(
   ui: { select: Function; input: Function },
   question: string,
   context: string | undefined,
   options: QuestionOption[],
   allowMultiple: boolean,
   allowFreeform: boolean,
   allowComment: boolean,
   timeout?: number,
   signal?: AbortSignal,
): Promise<AskUIResult | null> {
   const dialogOpts = { signal, ...(timeout ? { timeout } : {}) };
   const prompt = context ? `${question}\n\nContext:\n${context}` : question;

   if (allowMultiple) {
      const optionList = formatOptionsForMessage(options);
      const rawSelections = await ui.input(
         `${prompt}\n\nOptions (select one or more):\n${optionList}`,
         "Type your selection(s)...",
         dialogOpts,
      ) as string | undefined;
      if (signal?.aborted || isCancelledInput(rawSelections)) return null;

      const selections = parseDialogSelections(rawSelections);
      if (selections.length === 0) return null;

      if (!allowComment) {
         return createSelectionResponse(selections);
      }

      const comment = await ui.input(
         buildCommentPrompt(prompt, selections),
         "Optional comment (press Enter to skip)...",
         dialogOpts,
      ) as string | undefined;
      return signal?.aborted ? null : createSelectionResponse(selections, comment);
   }

   const selectOptions = options.map((o) => o.title);
   if (allowFreeform) selectOptions.push(FREEFORM_SENTINEL);

   const selected = await ui.select(prompt, selectOptions, dialogOpts) as string | undefined;
   if (signal?.aborted || isCancelledInput(selected)) return null;

   if (selected === FREEFORM_SENTINEL) {
      const answer = await ui.input(prompt, "Type your answer...", dialogOpts) as string | undefined;
      if (signal?.aborted || isCancelledInput(answer)) return null;
      return createFreeformResponse(answer);
   }

   if (!allowComment) {
      return createSelectionResponse([selected]);
   }

   const comment = await ui.input(
      buildCommentPrompt(prompt, [selected]),
      "Optional comment (press Enter to skip)...",
      dialogOpts,
   ) as string | undefined;
   return signal?.aborted ? null : createSelectionResponse([selected], comment);
}

/** How often a done_when command is re-run, and how long one run may take. */
const DONE_EVERY_MS = 5_000, DONE_RUN_MS = 30_000;
function stopRun(child: ChildProcess | undefined): void {
   if (!child?.pid || child.exitCode !== null) return;
   if (process.platform === "win32") {
      spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(child.pid)],
         { stdio: "ignore", windowsHide: true }).once("error", () => {});
   } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
   }
}
/**
 * Re-runs `command` in the bash tool's shell until it exits 0 (true) or `signal` aborts (false). A command that
 * cannot start leaves the question to the user.
 */
function whenDone(command: string, ctx: ExtensionContext, signal: AbortSignal): Promise<boolean> {
   const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
   const shell: Shell = getShellConfig(settings.getShellPath()), viaStdin = shell.commandTransport === "stdin", sent = shellInput(shell, command);
   return new Promise(resolve => {
      let child: ChildProcess | undefined, next: ReturnType<typeof setTimeout> | undefined;
      const stop = () => { clearTimeout(next); stopRun(child); resolve(false); };
      if (signal.aborted) return resolve(false);
      signal.addEventListener("abort", stop, { once: true });
      const run = () => {
         const current = child = spawn(shell.shell, viaStdin || shell.commandTransport === "env" ? shell.args : [...shell.args, sent.command], {
            cwd: ctx.cwd, env: { ...process.env, ...sent.env }, stdio: [viaStdin ? "pipe" : "ignore", "ignore", "ignore"], windowsHide: true,
            detached: process.platform !== "win32",
         });
         if (viaStdin) current.stdin?.end(sent.command);
         const limit = setTimeout(() => stopRun(current), DONE_RUN_MS);
         current.once("error", () => { clearTimeout(limit); signal.removeEventListener("abort", stop); resolve(false); });
         current.once("close", code => {
            clearTimeout(limit);
            if (signal.aborted) return;
            if (code === 0) { signal.removeEventListener("abort", stop); resolve(true); }
            else next = setTimeout(run, DONE_EVERY_MS);
         });
      };
      run();
   });
}

const OPTIONS = Type.Array(Type.Union([Type.String(), Type.Object({ title: Type.String(), description: Type.Optional(Type.String()) })]));
const PICK = Type.Union([Type.String(), Type.Array(Type.String())], { description: "The option you recommend, by its title; several with allowMultiple. It is marked and selected from the start, so the user only has to send it." });

export default function(pi: ExtensionAPI) {
   /**
    * Questions asked without waiting stay open in Desk, marked as not blocking, while the agent works on; the answer
    * comes back as a message that joins the agent's run or starts a turn. They are recorded in the conversation and
    * asked again when it restarts, under their ID as key (UiQuestion.key), so an answer given after a Desk update, or
    * given to Desk while the conversation was closed, still arrives.
    */
   let running = false;
   /** Whether the conversation's model takes images, for attached pictures. */
   let images = () => false;
   /**
    * The questions on screen, each closed by its own signal: by the agent withdrawing it, or with the conversation, when
    * they are asked again on restart. `answered` is set while the user's answer is being prepared for the agent.
    */
   const asking = new Map<string, { stop: AbortController; answered?: boolean }>();
   const closeAll = () => { for (const open of asking.values()) open.stop.abort(); asking.clear(); };
   /** The questions asked without waiting in the conversation, those of them still open, and those the agent withdrew. */
   const recorded = (ctx: ExtensionContext) => {
      const asked = new Set<string>(), pending = new Map<string, BackgroundQuestion>(), withdrawn = new Set<string>();
      for (const entry of ctx.sessionManager.getBranch()) {
         if (entry.type !== "custom" || entry.customType !== BACKGROUND_ENTRY) continue;
         const record = entry.data as BackgroundRecord;
         if (record.op === "ask") { asked.add(record.question.id); pending.set(record.question.id, record.question); }
         else { pending.delete(record.id); if (record.withdrawn) withdrawn.add(record.id); }
      }
      return { asked, pending, withdrawn };
   };
   const askInBackground = (item: BackgroundQuestion) => {
      const presentation = getPresentation(pi);
      if (!presentation || asking.has(item.id)) return;
      const open = { stop: new AbortController(), answered: false }, { signal } = open.stop;
      asking.set(item.id, open);
      void presentation.request({ kind: "question", ...toForm(item), background: true, key: item.id }, { signal }).then(async answer => {
            // Withdrawn, or closed with the conversation and asked again when it restarts.
            if (signal.aborted) return;
            open.answered = true;
            const response = fromAnswer(answer, item);
            const content = await answerContent(response ? `The user answered your question ${item.id} ("${item.question}"):${formatAnswer(response)}`
               : `The user closed your question ${item.id} ("${item.question}") without answering.`, response, images());
            if (signal.aborted) return;
            pi.appendEntry(BACKGROUND_ENTRY, { op: "done", id: item.id } satisfies BackgroundRecord);
            // A closed question asks nothing of the agent, so no turn starts for it: the agent reads it in its next run. Steered
            // into a run, it would start one more turn when it arrived during the run's last reply.
            pi.sendMessage({ customType: ANSWER_MESSAGE, content, display: true, details: { id: item.id, question: item.question, response } },
               response ? { deliverAs: running ? "steer" : "followUp", triggerTurn: true } : { triggerTurn: false });
         }, () => {}).catch(() => { /* The conversation closed as the answer arrived. */ })
         .finally(() => { if (asking.get(item.id) === open) asking.delete(item.id); });
   };
   /** Closes a question asked without waiting that the agent no longer needs answered, so the user stops seeing it. */
   const withdraw = (id: string, ctx: ExtensionContext): AgentToolResult<AskToolDetails> => {
      const open = asking.get(id), { asked, pending, withdrawn } = recorded(ctx), item = pending.get(id);
      const result = (note: string, done = false) => ({ content: [{ type: "text" as const, text: note }],
         details: { question: item?.question ?? "", context: item?.context, options: item?.options ?? [], response: null, cancelled: done, note,
            ...(done ? { withdrawn: true } : {}) } });
      if (open?.answered) return result(`The user has just answered or closed ${id}; that is on its way to you.`);
      if (!item) {
         if (withdrawn.has(id)) return result(`You withdrew ${id} already.`);
         if (asked.has(id)) return result(`${id} is closed already; the user's answer, or their closing it, is in the conversation.`);
         throw new Error(`No question ${id} was asked without waiting in this conversation. Asked with wait: false, a question's ID is in the call's result.`);
      }
      open?.stop.abort(); asking.delete(id);
      pi.appendEntry(BACKGROUND_ENTRY, { op: "done", id, withdrawn: true } satisfies BackgroundRecord);
      return result(`Withdrew ${id} ("${item.question}"); the user no longer sees it.`, true);
   };
   const restore = (ctx: ExtensionContext) => {
      images = () => ctx.model?.input.includes("image") ?? false;
      closeAll();
      for (const item of recorded(ctx).pending.values()) askInBackground(item);
   };
   pi.on("session_start", (_event, ctx) => restore(ctx));
   pi.on("session_tree", (_event, ctx) => restore(ctx));
   pi.on("session_shutdown", () => closeAll());
   pi.on("agent_start", () => { running = true; });
   pi.on("agent_end", () => { running = false; });

   pi.registerTool({
      name: "ask_user",
      label: "Ask User",
      description:
         "Ask the user a question.",
      promptSnippet:
         "Collect a user decision or approval",
      // Block other tool calls in the same assistant turn until the user answers,
      // so the model can't batch ask_user with bash/edit/write and let those run
      // (potentially with side effects) before the user sees the prompt.
      executionMode: "sequential",
      parameters: Type.Object({
         question: Type.Optional(Type.String({ description: "Required, except with questions, where it is an optional heading, or to withdraw a question." })),
         context: Type.Optional(
            Type.String({
               description: "Shown above the question: what the user needs to know to answer it.",
            }),
         ),
         options: Type.Optional(OPTIONS),
         pick: Type.Optional(PICK),
         allowMultiple: Type.Optional(
            Type.Boolean({ description: "Tick boxes: the user can choose any number of the options, such as which items on a list to act on." }),
         ),
         questions: Type.Optional(Type.Array(Type.Object({ question: Type.String(), context: Type.Optional(Type.String()), options: Type.Optional(OPTIONS), pick: Type.Optional(PICK),
            allowMultiple: Type.Optional(Type.Boolean()) }), { description: "Several decisions in one form, answered together: use it rather than a numbered list of questions in a reply. Each works as a single one does; context above them all goes in context." })),
         allowFreeform: Type.Optional(
            Type.Boolean({ description: "Default true." }),
         ),
         allowComment: Type.Optional(
            Type.Boolean(),
         ),
         timeout: Type.Optional(Type.Number({ description: "Milliseconds; only if the answer is useful only soon." })),
         done_when: Type.Optional(Type.String({ description: "For a request to do something: a shell command that exits 0 once it is done. The question then closes by itself." })),
         wait: Type.Optional(Type.Boolean({ description: "false: don't wait. The question stays open for the user while you carry on, and the answer wakes you. For answers not needed yet." })),
         withdraw: Type.Optional(Type.String({ description: "The ID of a question you asked with wait: false that no longer needs an answer, such as one answered elsewhere: it closes for the user, and nothing else is asked." })),
      }),

      async execute(_toolCallId, params, toolSignal, onUpdate, ctx) {
         const given = params as AskParams, withdrawn = given.withdraw?.trim();
         if (withdrawn) return withdraw(withdrawn, ctx);
         // Desk offers a note on every choice; the terminal only when asked to, because it adds a row there.
         const presentation = getPresentation(pi), item = readQuestion(given, !!presentation), { question } = item;
         const details = (rest: Partial<AskToolDetails>): AskToolDetails => ({ question, context: item.context, options: item.options, response: null, cancelled: false, ...rest });
         if (given.wait === false) {
            if (given.done_when !== undefined || given.timeout !== undefined) throw new Error("wait: false takes neither done_when nor timeout: the question stays open until the user answers.");
            if (!presentation) throw new Error("wait: false needs Desk; here, ask and wait for the answer.");
            const asked: BackgroundQuestion = { id: `q${randomUUID().slice(0, 8)}`, ...item };
            pi.appendEntry(BACKGROUND_ENTRY, { op: "ask", question: asked } satisfies BackgroundRecord);
            askInBackground(asked);
            const note = `Asked as ${asked.id}; carry on with work that doesn't depend on the answer. It wakes you when the user answers. If the answer stops being needed, withdraw it: ask_user({withdraw: "${asked.id}"}).`;
            return { content: [{ type: "text", text: note }], details: details({ pending: asked.id, note }) };
         }
         const doneWhen = given.done_when?.trim(), { timeout } = given;
         let detected = false;
         if (!doneWhen || !ctx.hasUI) return ask(toolSignal);
         // With done_when, the question is withdrawn through a signal of its own when the check succeeds or the turn
         // stops; ending it also ends the check.
         const local = new AbortController(), forward = () => local.abort();
         if (toolSignal?.aborted) local.abort(); else toolSignal?.addEventListener("abort", forward, { once: true });
         void whenDone(doneWhen, ctx, local.signal).then(done => { if (done) { detected = true; local.abort(); } });
         try { return await ask(local.signal); } finally { toolSignal?.removeEventListener("abort", forward); local.abort(); }

         async function ask(signal: AbortSignal | undefined): Promise<AgentToolResult<AskToolDetails | { error: string }>> {
            if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: details({ options: [], cancelled: true }) };
            if (!ctx.hasUI || !ctx.ui) {
               const freely = item.parts || item.allowFreeform ? "\n\nYou can also answer freely." : "";
               return { content: [{ type: "text", text: `Ask requires interactive mode. Please answer:\n\n${formatQuestionForMessage(item)}${freely}` }],
                  isError: true, details: details({ cancelled: true }) };
            }
            const asked = Date.now();
            let response: AskResponse | null;
            try {
               onUpdate?.({ content: [{ type: "text", text: "Waiting for user input..." }], details: details({}) });
               response = presentation ? fromAnswer(await presentation.request({ kind: "question", ...toForm(item) }, { signal, timeout }), item)
                  : item.parts ? await askInTurn(item.parts, signal) : await askInTerminal(item, signal);
            } catch (error) {
               const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
               return { content: [{ type: "text", text: `Ask tool failed: ${message}` }], isError: true, details: { error: message } };
            }
            if (response && !signal?.aborted) return {
               content: await answerContent(`User answered:${formatAnswer(response)}`, response, ctx.model?.input.includes("image") ?? false), details: details({ response }) };
            // A question that ends unanswered says how it ended: a timeout or a stopped turn is not the user saying no.
            if (detected) return { content: [{ type: "text", text: `Done: \`${doneWhen}\` succeeded, so the question closed without an answer.` }], details: details({ detected: true }) };
            const timedOut = !toolSignal?.aborted && !!timeout && timeout > 0 && Date.now() - asked >= timeout - 100;
            const text = toolSignal?.aborted ? "The question was withdrawn because the turn stopped. The user did not answer it."
               : timedOut ? `No answer within ${Math.round(timeout! / 1000)} seconds, so the question closed. This is not a refusal; the user may not have seen it.`
               : "The user closed the question without answering.";
            return { content: [{ type: "text", text }], details: details({ cancelled: true, ...(timedOut ? { timedOut: true } : {}) }) };
         }

         /** Several questions one after the other, until one is closed without an answer; the rest stay open. */
         async function askInTurn(parts: Question[], signal: AbortSignal | undefined): Promise<AskResponse | null> {
            const responses: (AskResponse | null)[] = [];
            for (const [index, part] of parts.entries()) {
               const context = [...(index ? [] : [given.question && question, item.context]), part.context].filter(Boolean).join("\n\n");
               const response = await askInTerminal({ ...part, question: `${index + 1} of ${parts.length}: ${part.question}`, ...(context ? { context } : {}) }, signal);
               if (signal?.aborted || !response) break;
               responses.push(response);
            }
            return responses.length ? { kind: "answers", answers: parts.map((part, index) => partResponse(part, responses[index] ?? null)) } : null;
         }

         async function askInTerminal(item: Question, signal: AbortSignal | undefined): Promise<AskResponse | null> {
            const { question, context, allowMultiple, allowFreeform, allowComment } = item;
            const options = item.options.map(option => !item.picks?.includes(option.title) ? option
               : { ...option, description: ["Recommended.", option.description].filter(Boolean).join(" ") });
            if (options.length === 0) {
               const prompt = context ? `${question}\n\nContext:\n${context}` : question;
               return createFreeformResponse(await ctx.ui.input(prompt, "Type your answer...", { signal, ...(timeout ? { timeout } : {}) }));
            }
            // RPC clients surface select()/input() through their native modal protocol.
            // ctx.ui.custom() is TUI-only (RPC returns undefined), so skip it here to
            // avoid a no-op custom UI before the real user-choice request is emitted.
            if (ctx.mode !== "tui") return askViaDialogs(ctx.ui, question, context, options, allowMultiple, allowFreeform, allowComment, timeout, signal);

            const displayMode: AskDisplayMode = process.env.PI_ASK_USER_DISPLAY_MODE === "inline" ? "inline" : "overlay";
            const shortcuts: ResolvedAskShortcuts = {
               overlayToggle: resolveShortcut(process.env.PI_ASK_USER_OVERLAY_TOGGLE_KEY, DEFAULT_OVERLAY_TOGGLE_KEY),
               commentToggle: resolveShortcut(process.env.PI_ASK_USER_COMMENT_TOGGLE_KEY, DEFAULT_COMMENT_TOGGLE_KEY),
            };
            let overlayHandle: OverlayHandle | undefined;
            let removeOverlayInputListener: (() => void) | undefined;
            let cleanupDialog: (() => void) | undefined;
            let hasAnnouncedHide = false;
            try {
               const customFactory = (tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (result: AskUIResult | null) => void) => {
                  let completed = false;
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  const onAbort = () => finish(null);
                  cleanupDialog = () => {
                     completed = true;
                     signal?.removeEventListener("abort", onAbort);
                     clearTimeout(timer);
                  };
                  const finish = (value: AskUIResult | null) => {
                     if (completed) return;
                     cleanupDialog?.();
                     done(value);
                  };
                  const component = new AskComponent(
                     question,
                     context,
                     options,
                     allowMultiple,
                     allowFreeform,
                     allowComment,
                     displayMode,
                     tui,
                     theme,
                     keybindings,
                     shortcuts,
                     finish,
                  );
                  signal?.addEventListener("abort", onAbort, { once: true });
                  if (timeout && timeout > 0) timer = setTimeout(onAbort, timeout);
                  if (signal?.aborted) finish(null);
                  return component;
               };

               // Register a raw terminal input listener for the overlay-toggle key so the
               // overlay can be toggled even while it is hidden (hidden overlays do not
               // receive input). Inline mode does not need this because the prompt is
               // already non-modal. Skipped entirely if the user disabled the shortcut.
               const overlayToggle = shortcuts.overlayToggle;
               if (displayMode === "overlay" && !overlayToggle.disabled) {
                  removeOverlayInputListener = ctx.ui.onTerminalInput((data) => {
                     if (!overlayToggle.matches(data) || !overlayHandle) return undefined;
                     const nextHidden = !overlayHandle.isHidden();
                     overlayHandle.setHidden(nextHidden);
                     if (nextHidden && !hasAnnouncedHide) {
                        hasAnnouncedHide = true;
                        ctx.ui.notify?.(`ask_user hidden — press ${overlayToggle.spec} to reopen`, "info");
                     }
                     return { consume: true };
                  });
               }

               return await ctx.ui.custom<AskUIResult | null>(
                  customFactory,
                  buildCustomUIOptions(displayMode, (handle) => {
                     overlayHandle = handle;
                  }),
               );
            } finally {
               cleanupDialog?.();
               removeOverlayInputListener?.();
            }
         }
      },

      renderCall(args, theme) {
         if (typeof args.withdraw === "string" && args.withdraw.trim()) return new Text(theme.fg("toolTitle", theme.bold("ask_user ")) + theme.fg("muted", `withdraw ${args.withdraw.trim()}`), 0, 0);
         const several = Array.isArray(args.questions) ? args.questions as Partial<QuestionInput>[] : [];
         const question = several.length ? [args.question, ...several.map((part, index) => `${index + 1}. ${part?.question ?? ""}`)].filter(Boolean).join("\n  ") : (args.question as string) || "";
         const rawOptions = Array.isArray(args.options) ? args.options : [];
         let text = theme.fg("toolTitle", theme.bold("ask_user "));
         text += theme.fg("muted", question);
         if (rawOptions.length > 0) {
            const labels = rawOptions.map((o: unknown) =>
               typeof o === "string" ? o : (o as QuestionOption)?.title ?? "",
            );
            text += "\n" + theme.fg("dim", `  ${rawOptions.length} option(s): ${labels.join(", ")}`);
         }
         if (args.allowMultiple) {
            text += theme.fg("dim", " [multi-select]");
         }
         if (args.allowComment) {
            text += theme.fg("dim", " [optional comment]");
         }
         return new Text(text, 0, 0);
      },

      renderResult(result, options, theme) {
         const details = result.details as (AskToolDetails & { error?: string }) | undefined;

         if (details?.error) {
            return new Text(theme.fg("error", `✗ ${details.error}`), 0, 0);
         }

         if (options.isPartial) {
            const waitingText = result.content
               ?.filter((part) => part?.type === "text")
               .map((part) => ("text" in part ? part.text ?? "" : ""))
               .join("\n")
               .trim() || "Waiting for user input...";
            return new Text(theme.fg("muted", waitingText), 0, 0);
         }

         // Results from before Desk 0.5.219, when a question asked while the user was away was refused.
         if (details?.unavailable) return new Text(theme.fg("muted", "User is away · unanswered"), 0, 0);
         if (details?.withdrawn) return new Text(theme.fg("muted", "Withdrawn"), 0, 0);
         if (details?.note && !details.response) return new Text(theme.fg("muted", details.note), 0, 0);
         if (!details || details.cancelled || !details.response) {
            return new Text(theme.fg("warning", "Cancelled"), 0, 0);
         }

         const response = details.response;
         let text = theme.fg("success", "✓ ");
         if (response.kind === "freeform") {
            text += theme.fg("muted", "(wrote) ");
         }
         text += theme.fg("accent", formatResponseSummary(response).replaceAll("\n", "\n  "));
         if (response.files?.length) text += theme.fg("dim", ` · ${response.files.map(file => file.name).join(", ")}`);

         if (options.expanded) {
            text += "\n" + theme.fg("dim", `Q: ${details.question}`);
            if (details.context) {
               text += "\n" + theme.fg("dim", details.context);
            }

            if (isSelectionResponse(response) && details.options.length > 0) {
               const selectedTitles = new Set(response.selections);
               text += "\n" + theme.fg("dim", "Options:");
               for (const opt of details.options) {
                  const desc = opt.description ? ` — ${opt.description}` : "";
                  const marker = selectedTitles.has(opt.title) ? theme.fg("success", "●") : theme.fg("dim", "○");
                  text += `\n  ${marker} ${theme.fg("dim", opt.title)}${theme.fg("dim", desc)}`;
               }
               if (response.comment) {
                  text += `\n${theme.fg("dim", "Comment:")} ${theme.fg("dim", response.comment)}`;
               }
            }
         }

         return new Text(text, 0, 0);
      },
   });
}
