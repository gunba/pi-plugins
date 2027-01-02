import { restorePaneWidths } from "./pane-width.ts";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { UiAnswer, UiConversation, UiDetails } from "../../../pi-ui/index.ts";
import { isControl } from "../shared/controls.ts";
import { asksInBackground, openQuestions, questionKey } from "../shared/attention.ts";
import { splitDictationNote } from "../shared/dictation-note.ts";
import type { ChatMessage, HistoryPage, WorkerCommand, SessionView } from "../shared/protocol.ts";
import type { BrowserAccount } from "./account.ts";
import { activityLabel, sessionActivity } from "./activity.ts";
import { HOUR_MINUTE, localTime } from "./local-format.ts";
import { agentInventory } from "./agent-inventory.ts";
import { AgentPane } from "./agent-pane.tsx";
import { applyTextFont, textFont } from "./fonts.ts";
import { forgetQuestionFiles, useAttachments } from "./attachments.tsx";
import type { Brief, BriefState } from "./brief.tsx";
import { WorkFocus, WorkModal, WorkPane, messageLinks, workItems, type WorkItem } from "./change-view.tsx";
import { SendText } from "./html-page.tsx";
import { CloseConversationButton } from "./close-conversation.tsx";
import { useCommandCompletion } from "./command-completion.tsx";
import { deskCommandHandlers } from "./command-handlers.ts";
import { CompactionOverlay } from "./compaction-overlay.tsx";
import { CommentTool, useComments } from "./comments.tsx";
import { Composer } from "./composer.tsx";
import { draftKey, readDelivery } from "./composer-keys.ts";
import { useConfirmation } from "./confirmation.tsx";
import { api, ApiError, showConversation, subscribe, onUpgrade } from "./connection.ts";
import { openableViews } from "../shared/session-row.ts";
import { ResumeModel } from "./new-model.tsx";
import { connectionLabel, isOffline } from "./connection-state.ts";
import { ControlActivity, EditorSuggestion } from "./control-status.tsx";
import { ConversationTitle } from "./conversation-title.tsx";
import { readsStopped, VersionBanner } from "./conversation-version.tsx";
import { deskCommandCatalog } from "./desk-commands.ts";
import { DeskStatusBar } from "./desk-status-bar.tsx";
import { LiveNotices, reportDeskError } from "./desk-status.ts";
import { dictationComputer } from "./dictation.tsx";
import { Dashboards } from "./dashboards.tsx";
import { Home } from "./home.tsx";
import { Icon } from "./icons.tsx";
import { InteractionForm, type AnswerUploads, type InteractionDraft } from "./interaction-form.tsx";
import { Loading } from "./loading.tsx";
import type { Recall } from "./message-history.ts";
import { useMessageSending } from "./message-sending.tsx";
import { BriefContext, MessageView as Message, RewindContext, rowProps } from "./message-view.tsx";
import { MoveConversation, type MoveRequest } from "./move-conversation.tsx";
import { NativeQueue } from "./native-queue.tsx";
import { useNewConversation } from "./new-conversation.tsx";
import { PendingInputs } from "./pending-inputs.tsx";
import { PlanHeader } from "./plan-header.tsx";
import { askForNotificationsOnFirstClick, useQuestionAlerts } from "./question-alerts.ts";
import { trackUse } from "./presence.ts";
import { useSeen, useTyping, useWaitingBadge } from "./finished.ts";
import { HomeAgents, InboxActions, InboxPage, useInbox, useKeys, waitingItems, type Item as InboxItem } from "./inbox.tsx";
import { useNoticeLinks, useSharedTask } from "./notice-links.ts";
import { WakeNotice, waitsToWake } from "./wake-notice.tsx";
import { ResumeConversation } from "./resume.tsx";
import type { SettingsRequest } from "./settings.tsx";
import { Sidebar } from "./sidebar.tsx";
import { cacheTranscript, trimCaches, reconcileHistory, reduceEvents, transcriptKey, type ClientState } from "./state.ts";
import { Inspector, Modal, useBack, useMedia } from "./surfaces.tsx";
import { TranscriptView } from "./transcript-view.tsx";
import { ViewCard } from "./view-card.tsx";
import { ViewPreviews } from "./view-previews.tsx";
import { openView, panelViews } from "./work-views.ts";
import { Banner } from "./picture.tsx";
import { CallStrip } from "./call-strip.tsx";
import { callLeft } from "./voice-call.ts";
import { agentParts, conversationTitle, folderName, sessionKey, sessionNamed, type WorkspaceState as HostState } from "./workspace.ts";

// Loaded when first opened; most visits never do.
const Settings = lazy(() => import("./settings.tsx").then(module => ({ default: module.Settings })));

/** What "Review the changes" sends: a review of the turn's work with the code-review skill, reported before anything changes. */
const REVIEW_REQUEST = "Use the code-review skill to review the changes you made in your last turn. Check each finding against the code before you report it, and don't change anything yet.";
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
const emptyMessages: NonNullable<ClientState["messages"][string]> = [];

const WORK_HIDDEN = "pi-desk:work-pane-hidden", WORK_BY_CONVERSATION = "pi-desk:work-pane";
/** Whether Work was hidden in this conversation; one not opened here before takes the last choice made in any. */
function workHiddenFor(conversation: string): boolean {
  try {
    const choice = (JSON.parse(localStorage.getItem(WORK_BY_CONVERSATION) ?? "{}") as Record<string, unknown>)[conversation];
    if (typeof choice === "boolean") return choice;
  } catch { /* unreadable: the last choice */ }
  return localStorage.getItem(WORK_HIDDEN) === "true";
}
/** Keeps the choice for this conversation, for the 300 most recently changed. */
function rememberWorkHidden(conversation: string, hidden: boolean): void {
  localStorage.setItem(WORK_HIDDEN, String(hidden));
  let choices: Record<string, boolean> = {};
  try { choices = JSON.parse(localStorage.getItem(WORK_BY_CONVERSATION) ?? "{}") as Record<string, boolean>; } catch { /* start again */ }
  delete choices[conversation]; choices[conversation] = hidden;
  const kept = Object.keys(choices);
  for (const old of kept.slice(0, Math.max(0, kept.length - 300))) delete choices[old];
  localStorage.setItem(WORK_BY_CONVERSATION, JSON.stringify(choices));
}

export function App({ account }: { account?: BrowserAccount }) {
  const [state, setState] = useState<ClientState>({ messages: {} });
  const [authorized, setAuthorized] = useState<boolean | undefined>();
  const [upgrade, setUpgrade] = useState<string>();
  useEffect(() => onUpgrade(setUpgrade), []);
  const [selected, setSelected] = useState(
    ["dot", "quests", ""].includes(localStorage.getItem("pi-desk:selected") ?? "") ? "home" : localStorage.getItem("pi-desk:selected")!,
  );
  // Below this width the sidebar is a drawer, so the header names the conversation and closes it.
  const phone = useMedia("(max-width: 760px)");
  // The inbox is a page of its own on a phone; elsewhere it is part of Home.
  const homeSelected = selected === "home" || selected === "inbox" && !phone;
  /** The agent opened from the inbox, as it was listed then: on a phone it takes the list's place, elsewhere it opens over Home, beside the list. */
  const [opened, setOpened] = useState<InboxItem>();
  const fromInbox = opened?.session.key === selected ? opened : undefined;
  // Opened again in any other way, it has a page of its own.
  useEffect(() => { if (opened && !fromInbox) setOpened(undefined); }, [selected]);
  /** Whether the Dashboards page was opened by choosing one on Home. */
  const [dashboardChosen, setDashboardChosen] = useState(false);
  const workspaceServer = state.host?.computers?.find(computer => computer.teleport?.hold)?.id;
  const [transportConnected, setConnected] = useState(false);
  const [localEpoch, setEpoch] = useState(0);
  const [sidebar, setSidebar] = useState(false);
  const wideWorkspace = useMedia("(min-width: 1280px)");
  // Home stays open behind the other pages: opened afresh, it filled in piece by piece for half a second. On a computer
  // it opens by itself once Desk has loaded, so that its first visit shows it complete too.
  const [homeOpen, setHomeOpen] = useState(homeSelected || callLeft);
  if (homeSelected && !homeOpen) setHomeOpen(true);
  useEffect(() => { if (phone) return; const timer = setTimeout(() => setHomeOpen(true), 3000); return () => clearTimeout(timer); }, [phone]);
  const [panel, setPanel] = useState<
    "settings" | "view" | "agents" | undefined
  >();
  const panelRef = useRef(panel); panelRef.current = panel;
  // Changes and shown work open beside the conversation; hidden stays hidden until the agent shows something new.
  const [workHidden, setWorkHidden] = useState(() => workHiddenFor(localStorage.getItem("pi-desk:selected") ?? ""));
  const [workSelected, setWorkSelected] = useState<string>();
  const [workExtra, setWorkExtra] = useState<WorkItem>();
  const [workModal, setWorkModal] = useState<WorkItem>();
  const [mobileWorkOpen, setMobileWorkOpen] = useState(false);
  useEffect(restorePaneWidths, []);
  const [resumeOpen, setResumeOpen] = useState<boolean | "switch" | ReturnType<typeof agentParts>>(false);
  const [focusedView, setFocusedView] = useState("");
  const [settingsRequest, setSettingsRequest] = useState<SettingsRequest & { serial: number }>({ section: "general", serial: 0 });
  const [settingsOwner, setSettingsOwner] = useState<string>();
  const [focusedAgent, setFocusedAgent] = useState("");
  const autoAgents = useRef("");
  const [draft, setDraft] = useState("");
  const [deliveryMode, setDeliveryMode] = useState(() => readDelivery(localStorage));
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const liveNotices = useRef(new LiveNotices());
  const setError = useCallback((text: string) => { if (text) reportDeskError(text); }, []);
  useEffect(() => {
    // Browsers report a resize made during a ResizeObserver callback, as measured transcript rows do,
    // then deliver the rest next frame. Nothing is lost, so it is not an error worth showing.
    const failed = (event: ErrorEvent) => { if (!event.error && /^ResizeObserver loop/.test(event.message)) return; reportDeskError(event.error ?? event.message); };
    const rejected = (event: PromiseRejectionEvent) => reportDeskError(event.reason);
    window.addEventListener("error", failed); window.addEventListener("unhandledrejection", rejected);
    return () => { window.removeEventListener("error", failed); window.removeEventListener("unhandledrejection", rejected); };
  }, []);
  const titleControl = useRef<{ edit: () => void }>(null);
  const [commandOutput, setCommandOutput] = useState<{ title: string; text: string }>();
  const [latestRequest, setLatestRequest] = useState(0);
  const [dismissedQuestion, setDismissedQuestion] = useState("");
  const [activeQuestion, setActiveQuestion] = useState("");
  const questionDrafts = useRef(new Map<string, InteractionDraft>());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const session = state.host?.sessions.find(
    (session) => session.key === selected,
  );
  const overHome = !!fromInbox && !phone && !!session, homeShown = homeSelected || overHome;
  const previousSession = useRef<string | undefined>(undefined);
  // The agent shown, so that one which moves itself to another computer is followed there: its conversation leaves
  // this computer before it starts on the other.
  const following = useRef<{ agent: string; until: number } | undefined>(undefined);
  const shownAgent = session && !session.moved ? session.agentId ?? session.snapshot?.id : undefined;
  if (shownAgent) following.current = { agent: shownAgent, until: 0 };
  useEffect(() => {
    if ((!session || session.moved) && previousSession.current === selected && following.current) following.current.until = Date.now() + 120_000;
    if (!session && previousSession.current === selected) {
      setSelected(fromInbox ? phone ? "inbox" : "home" : ""); setPanel(undefined);
    }
    previousSession.current = session?.key;
  }, [session?.key, session?.moved, selected]);
  useEffect(() => {
    const follow = following.current;
    if (!follow || follow.until < Date.now() || (session && !session.moved)) return;
    const there = state.host?.sessions.find(item => (item.agentId ?? item.snapshot?.id) === follow.agent && item.key !== session?.key
      && !item.moved && item.state !== "closed");
    if (there) { follow.until = 0; setSelected(there.key); }
  }, [state.host?.sessions, session]);
  const canCompose = session?.state === "starting" || session?.state === "ready";
  const currentComputer = state.host?.computers?.find(computer => computer.id === session?.computer);
  const newConversation = useNewConversation({ host: state.host, session, current: currentComputer,
    created: (key, text) => { if (text) localStorage.setItem(draftKey(key), text); setSelected(key); setSidebar(false); setPanel(undefined); } });
  // The selected conversation's computer, while its conversations have not arrived: a loading view, not the empty
  // Welcome page, which looked as if there were no conversations. An offline computer says so instead.
  const selectedComputer = !session && selected.includes(":") ? state.host?.computers?.find(computer => computer.id === selected.slice(0, selected.indexOf(":"))) : undefined;
  const waiting = selectedComputer && !selectedComputer.loaded
    ? isOffline(selectedComputer) ? <div className="welcome"><div className="welcome-mark">π</div><h1>{selectedComputer.name} is offline</h1>
        <p>This conversation opens when {selectedComputer.name} is back online.</p></div>
      : <div className="welcome"><Loading label={`Loading this conversation from ${selectedComputer.name}…`} /></div>
    : !session && state.host?.computers?.length && state.host.computers.every(computer => !computer.loaded) && !state.host.computers.every(isOffline)
      ? <div className="welcome"><Loading label="Connecting to your computers…" /></div> : undefined;
  const connected = state.host?.computers
    ? currentComputer?.connected ?? state.host.computers.some(computer => computer.connected)
    : transportConnected;
  const epoch = currentComputer?.epoch ?? localEpoch;
  const comments = useComments(selected);
  const attachments = useAttachments(selected, setError, session?.activation && canCompose && connected
    ? { session: session.key, send: command => api(`/sessions/${session.key}/uploads`, { activation: session.activation, command }) } : undefined);
  const ui = session?.ui, views = useMemo(() => openableViews(session), [session]);
  // Before the transcript asks for its messages (an ordinary effect), so that none sent in between is missed.
  useLayoutEffect(() => showConversation(selected), [selected]);
  const extensionErrors = session?.snapshot?.extensions.filter(extension => extension.error) ?? [];
  const controls = session?.controls ?? [];
  const controlBusy = controls.some(control => control.state === "running");
  const closing = controls.some(control => control.kind === "close" && control.state === "running");
  const confirmation = useConfirmation(`${authorized}:${selected}:${session?.activation}:${ui?.generation}:${connected}`);
  /** The conversation whose earlier process is being stopped so it can open. */
  const [stoppingOld, setStoppingOld] = useState<string>();
  /** Since when the open conversation's process has left reads unanswered; its messages then come from its file. */
  const unanswered = session?.state === "ready" ? session.unanswered : undefined;
  // Once the process answers again, its own history replaces what the file gave: counted so the transcript reads it.
  const [recoveries, setRecoveries] = useState(0);
  const silent = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (silent.current && silent.current === session?.key && unanswered === undefined && session.state === "ready") setRecoveries(count => count + 1);
    silent.current = unanswered === undefined ? undefined : session?.key;
  }, [session?.key, session?.state, unanswered]);
  const confirmationContext = session ? `${currentComputer?.name ?? "This computer"} · ${conversationTitle(session)}` : "";
  const visibleViews = panelViews(views, focusedView);
  const settings = panel === "settings";
  const settingsView = panel === "view" && visibleViews[0]?.surface === "settings" ? visibleViews[0].id : undefined;
  const planView = views.find(view => view.id === "plan" && view.kind === "details" && !view.scope);
  const headerPlan = !phone && !!planView && !!(planView.data as UiDetails).items?.length ? planView : undefined;
  const messagesView = views.find(view => view.id === "messages" && !view.scope && (view.data as UiDetails | null)?.items?.length);
  const agentViews = views.filter(view => view.kind === "conversation");
  const activeAgents = agentViews.filter(view => (view.data as UiConversation).active).length;
  const { historyView: agentHistory, total: totalAgents } = agentInventory(views);
  const chooseAgent = setFocusedAgent;
  // The pane opens on its list unless it is opened for one agent.
  const openAgentPane = (id?: string) => { setFocusedAgent(id ?? ""); setPanel("agents"); };
  useEffect(() => { setFocusedAgent(""); }, [selected, session?.activation]);
  const settingsForms = (ui?.interactions ?? []).filter(interaction => interaction.settings);
  // Those Desk keeps while the conversation sleeps included: answering one reopens it.
  const questions = session ? openQuestions(session) : [];
  // An extension can ask a follow-up question in a conversation other than the one in the transcript.
  const owner = state.host?.sessions.find(item => item.key === settingsOwner);
  const formSession = owner?.ui?.interactions.some(item => item.settings) ? owner : session;
  const settingsForm = formSession?.ui?.interactions.find(item => item.settings);
  const question = questions.find(question => question.id === activeQuestion) ?? questions[0];
  // A question asked without waiting leaves the agent working and the composer free (ask_user wait: false).
  const blockingQuestion = questions.find(item => !asksInBackground(item.form));
  const compactQuestion = useMedia("(max-width:760px), (max-height:600px)");
  const inlineQuestion = !settings && !compactQuestion && (question?.form.kind === "question" || question?.form.kind === "confirm");
  useEffect(() => {
    if (!questions.some(question => question.id === activeQuestion)) setActiveQuestion(questions[0]?.id ?? "");
  }, [questions, activeQuestion]);
  useEffect(() => {
    const pending = new Set(state.host?.sessions.flatMap(session =>
      [...session.ui?.interactions ?? [], ...openQuestions(session)].map(question => `${session.key}/${questionKey(question)}`)));
    for (const id of questionDrafts.current.keys()) if (!pending.has(id)) questionDrafts.current.delete(id);
  }, [state.host?.sessions]);
  // Files attached to a question of this computer's that is no longer open are deleted from this device.
  const pendingQuestions = (state.host?.sessions ?? []).flatMap(session =>
    [...session.ui?.interactions ?? [], ...openQuestions(session)].map(question => `${session.key}/${questionKey(question)}`)).sort().join("\n");
  const hostSessions = (state.host?.sessions ?? []).map(session => session.key).sort().join("\n");
  useEffect(() => {
    if (!hostSessions) return;
    const pending = new Set(pendingQuestions.split("\n")), sessions = new Set(hostSessions.split("\n"));
    void forgetQuestionFiles(key => pending.has(key) || !sessions.has(key.slice(0, key.indexOf("/")))).catch(() => {});
  }, [pendingQuestions, hostSessions]);
  useEffect(askForNotificationsOnFirstClick, []);
  useEffect(trackUse, []);
  useSeen(session);
  const typed = useTyping(session);
  // The group whose conversations the sidebar and the inbox list, by its key; all of them when empty.
  const [group, setGroup] = useState(() => localStorage.getItem("pi-desk-group") ?? "");
  const inbox = useInbox(state.host, group, transportConnected), waitingAgents = waitingItems(inbox, fromInbox, session);
  useWaitingBadge(inbox.total);
  const showInbox = () => { setSelected(phone ? "inbox" : "home"); setSidebar(false); setPanel(undefined); };
  const showAgent = (item: InboxItem) => { setOpened(item); setSelected(item.session.key); setPanel(undefined); };
  const otherAgents = waitingAgents.filter(item => item.session.key !== selected);
  /** Opens the waiting agent after (1) or before (-1) the open one, round from the last to the first; the first when none is open. */
  const turnTo = (by: 1 | -1) => {
    const at = waitingAgents.findIndex(item => item.session.key === selected), next = otherAgents.at(at < 0 ? 0 : by > 0 ? at % otherAgents.length : at - 1);
    if (next) showAgent(next);
  };
  useBack(!!fromInbox, showInbox);
  useKeys({ i: () => homeShown ? turnTo(1) : showInbox() }, true);
  /** What takes back the closing of the open agent, if it is among these. */
  const reopens = (items: readonly InboxItem[]) => { const open = fromInbox && items.find(item => item.session.key === selected); return open && (() => showAgent(open)); };
  const tickOff = (items: readonly InboxItem[]) => { const undone = reopens(items); inbox.done(items, undone); if (undone) showInbox(); };
  const inboxList = state.host && { host: state.host, inbox, group, waiting: waitingAgents, show: showAgent, tick: tickOff, report: setError };
  useQuestionAlerts(state.host?.sessions, selected, conversationTitle);
  /** When a notification from Home was last pressed: a phone opens Home's conversation for it. */
  const [homeNotified, setHomeNotified] = useState(0);
  useNoticeLinks(state.host?.sessions, (key, notified) => { if (key === "home" && notified) setHomeNotified(Date.now()); setSelected(key); setSidebar(false); setPanel(undefined); },
    (computer, provider) => openSettings("accounts", undefined, provider, computer));
  useSharedTask(state.host, workspaceServer, key => { setSelected(key); setSidebar(false); setPanel(undefined); });
  const openSettings = (section: string, key = session?.key, provider?: string, computer?: string) => {
    setSettingsRequest(previous => ({ section, session: key, provider, computer, serial: previous.serial + 1 }));
    setPanel("settings"); setSidebar(false);
  };
  // A worker may publish and open its settings in the same batch. Once open, navigation must outlive that view.
  useLayoutEffect(() => {
    if (settingsView) openSettings(settingsView, selected);
  }, [settingsView, selected]);
  const accountPanel = (args: string) => openSettings("accounts", session?.key, args || undefined);
  const commandHandlers = deskCommandHandlers({ session, key: selected, command, delivery: deliveryMode,
    openSettings,
    // /new from a conversation starts the next one with its model and reasoning.
    newConversation: folder => newConversation.open(undefined, folder, session?.snapshot?.model
      ? { model: `${session.snapshot.model.provider}/${session.snapshot.model.id}`, reasoning: session.snapshot.thinking ?? "" } : undefined), resume: setResumeOpen,
    editTitle: () => titleControl.current?.edit(), accounts: accountPanel,
    show: (title, text) => setCommandOutput({ title, text }) });
  const completion = useCommandCompletion(draft, deskCommandCatalog(session?.snapshot?.commands ?? [], commandHandlers), text => {
    setDraft(text); localStorage.setItem(draftKey(selected), text);
  });
  const messages = state.messages[selected] ?? emptyMessages;
  const { send, sendText, sending, outgoing, outgoingReceipts, inFlight } = useMessageSending({ selected, selectedRef, session, messages, connected, epoch, attachments, comments, draft, setDraft, deliveryMode,
    controlBusy, extensionErrors, commandHandlers, command, confirmation, confirmationContext,
    show: (title, text) => setCommandOutput({ title, text }), delivered: () => setLatestRequest(value => value + 1), report: setError });
  // Reply buttons on shown work and changes quote them into the composer.
  useEffect(() => {
    const quoted = (event: Event) => {
      const text = (event as CustomEvent<string>).detail;
      if (typeof text !== "string" || !selected) return;
      setDraft(current => {
        const next = current.trim() ? `${current.replace(/\s+$/, "")}\n\n${text}` : text;
        localStorage.setItem(draftKey(selected), next); return next;
      });
      requestAnimationFrame(() => { const input = composerInput.current; if (input) { input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length); } });
    };
    window.addEventListener("pi-desk:quote", quoted);
    return () => window.removeEventListener("pi-desk:quote", quoted);
  }, [selected]);
  // A link to another agent in a reply (message-view.tsx).
  const openNamed = useRef<(name: string) => void>(undefined);
  openNamed.current = name => {
    const found = state.host && sessionNamed(state.host, name, session?.computer);
    if (!found) { setResumeOpen({ computer: session?.computer, ...agentParts(name, state.host?.computers) }); return; }
    setDashboardChosen(false); setOpened(undefined); setSelected(found.home ? "home" : found.key); setSidebar(false); setPanel(undefined);
  };
  useEffect(() => {
    const open = (event: Event) => openNamed.current?.((event as CustomEvent<string>).detail);
    window.addEventListener("pi-desk:open-agent", open);
    return () => window.removeEventListener("pi-desk:open-agent", open);
  }, []);
  // The message box's recall of earlier messages (composer.tsx), kept across conversations.
  const recall = useRef<Recall | undefined>(undefined);
  const loadedWork = useMemo(() => workItems(messages), [messages]);
  const loadedLinks = useMemo(() => messageLinks(messages), [messages]);
  // The reply "What do I need to know?" covers: the latest one with something written in it.
  // The reply that ends the turn: the last message, when it is Pi's and has text (not a stopped turn's tool call).
  const latestReply = useMemo(() => {
    const last = [...messages].reverse().find(message => !message.feedback && ["assistant", "tool", "user"].includes(message.role));
    return last?.role === "assistant" && last.blocks.some(block => block?.type === "text" && !!block.text.trim()) ? last.id : undefined;
  }, [messages]);
  // "What do I need to know?": written in the background, so the conversation stays usable; it opens beside the
  // conversation when it is ready, and stays there for its reply. Kept by conversation and reply.
  const [briefs, setBriefs] = useState<Record<string, BriefState>>({});
  // "Move to another computer" (teleport): the conversation being moved, while its window is open, and the moves
  // under way, each shown under the computer it is going to until it arrives.
  const [moving, setMoving] = useState<MoveRequest>();
  const [moves, setMoves] = useState<{ id: string; title: string; computer: string; recovery: boolean }[]>([]);
  const startMove = (request: MoveRequest, target: string, folder: string) => {
    const id = crypto.randomUUID(), from = selectedRef.current;
    setMoving(undefined); setMoves(list => [...list, { id, title: request.title, computer: target, recovery: !!request.copy }]);
    void api<{ key: string }>(request.copy ? "/teleport/recover" : "/teleport/transfer",
      { computer: request.source.id, session: request.session, cwd: folder, holder: request.copy?.holder }, target).then(result => {
      // The moved conversation is shown if the one it moved from still is, or was until it stopped there (which leaves
      // nothing selected); not if Jordan went elsewhere meanwhile.
      if (selectedRef.current === from || !selectedRef.current) { setSelected(sessionKey(target, result.key)); setPanel(undefined); setSidebar(false); }
    }, failure => setMoving({ ...request, target, folder, error: failure instanceof ApiError && failure.status === 404
      ? "Update Desk on that computer first: its version cannot do this."
      : `${request.copy ? "It was not recovered" : "It did not move"}: ${errorText(failure)}` }))
      .finally(() => setMoves(list => list.filter(item => item.id !== id)));
  };
  const briefSlot = (reply: string) => `${selected}\n${reply}`;
  const briefWork = (state: BriefState): WorkItem | undefined => state.brief ? { id: `brief:${state.reply}`, at: state.brief.created, message: state.reply,
    block: { type: "brief", brief: state.brief, working: state.working, rewrite: () => writeBrief(state.reply, true) } } : undefined;
  // Every brief written here for this conversation's replies is listed beside it, not only the latest reply's.
  const briefItems = Object.entries(briefs).flatMap(([slot, state]) => slot.startsWith(`${selected}\n`) ? briefWork(state) ?? [] : []);
  // Each reply that ends a turn (before the next message from the user or an event, or last), with whether the turn,
  // from the user's message before it, changed files. These offer "What do I need to know?" and "Review the changes".
  const turns = useMemo(() => {
    const changing = new Set(loadedWork.filter(item => item.block.type === "diff" || item.block.type === "document").map(item => item.message));
    const ends = new Map<string, { changed: boolean; opening?: ChatMessage }>();
    const list = messages.filter(message => !message.feedback);
    let opening: ChatMessage | undefined, changed = false;
    list.forEach((message, index) => {
      if (message.role === "user") { opening = message; changed = false; return; }
      if (changing.has(message.id)) changed = true;
      const next = list[index + 1];
      // An earlier reply is named to the worker by its session entry; without one the worker would brief the latest.
      if (message.role === "assistant" && (!next || (next.role === "user" || next.role === "note") && !!message.entryId) && message.blocks.some(block => block?.type === "text" && !!block.text.trim()))
        ends.set(message.id, { changed, opening });
    });
    return ends;
  }, [messages, loadedWork]);
  function writeBrief(reply: string, refresh = false) {
    const key = selected, slot = briefSlot(reply), entry = messages.find(message => message.id === reply)?.entryId;
    if (briefs[slot]?.working) return;
    setBriefs(all => ({ ...all, [slot]: { ...all[slot], reply, working: true, error: undefined } }));
    command<{ result?: Brief }>({ kind: "brief", ...(entry && session?.workerRuntime?.briefReply ? { reply: entry } : {}), ...(refresh ? { refresh: true } : {}) }).then(({ result }) => {
      if (!result?.markdown) throw new Error("No brief came back.");
      setBriefs(all => ({ ...all, [slot]: { reply, working: false, brief: result } }));
      if (selectedRef.current === key) openWork({ id: `brief:${reply}`, at: result.created, message: reply, block: { type: "brief", brief: result } });
    }).catch(failure => {
      setBriefs(all => ({ ...all, [slot]: { ...all[slot], reply, working: false, error: errorText(failure) } }));
      if (selectedRef.current === key) setError(`The brief could not be written: ${errorText(failure)}`);
    });
  }
  /** Opens a reply's brief, written here before, or writes it; a brief kept in the conversation comes back without a new one being written. */
  function openBrief(reply: string) {
    const state = briefs[briefSlot(reply)], item = state && !state.working ? briefWork(state) : undefined;
    if (item) openWork(item); else writeBrief(reply);
  }
  // "Review the changes": offered when the turn changed files; the request goes in as a message of its own. An
  // earlier turn is named by its first and last messages, since "your last turn" would be another one.
  async function requestReview(reply: string) {
    if (!session?.activation) return;
    const excerpt = (message?: ChatMessage) => {
      const text = (message?.blocks ?? []).flatMap(block => block?.type === "text" ? [block.text] : []).join(" ").replace(/\s+/g, " ").trim();
      return text.length > 120 ? `${text.slice(0, 119)}…` : text;
    };
    const turn = turns.get(reply), last = messages.find(message => message.id === reply);
    const text = reply === latestReply ? REVIEW_REQUEST : `Use the code-review skill to review the changes you made in the turn that ${turn?.opening ? `began with my message "${excerpt(turn.opening)}" and ` : ""}ended with your reply "${excerpt(last)}". Review the code as it is now. Check each finding against the code before you report it, and don't change anything yet.`;
    try {
      await api(`/sessions/${selected}/inputs`, { id: crypto.randomUUID(), activation: session.activation, generation: session.ui?.generation,
        command: { kind: "prompt", text } });
    } catch (error) { setError(errorText(error)); }
  }
  const paneItems = [...workExtra && !loadedWork.some(item => item.id === workExtra.id) ? [workExtra, ...loadedWork] : loadedWork, ...briefItems];
  const workSeen = useRef<{ session: string; opened: number; ids: Set<string> }>({ session: "", opened: 0, ids: new Set() });
  const hideWork = (hidden: boolean) => { setWorkHidden(hidden); rememberWorkHidden(selected, hidden); };
  useEffect(() => {
    // Updating or rearranging an existing part does not reopen Work or steal selection.
    const seen = workSeen.current;
    if (seen.session !== selected) {
      workSeen.current = { session: selected, opened: Date.now(), ids: new Set(loadedWork.map(item => item.id)) };
      setWorkSelected(undefined); setWorkExtra(undefined); setMobileWorkOpen(false); setWorkHidden(workHiddenFor(selected)); return;
    }
    const added = loadedWork.filter(item => !seen.ids.has(item.id));
    for (const item of loadedWork) seen.ids.add(item.id);
    const newest = added.at(-1);
    if (newest) {
      setWorkSelected(newest.id);
      // Only a result shown since the conversation was opened here reopens Work; its earlier ones load in after opening
      // it. Times come from the conversation's computer, so a few seconds of clock difference are allowed.
      if (newest.block.type === "shown" && newest.at > seen.opened - 5000) hideWork(false);
    }
  }, [selected, loadedWork]);
  const showWorkPane = !homeShown && (wideWorkspace || mobileWorkOpen) && !!session && !workHidden && paneItems.length + loadedLinks.length > 0 && !panel;
  useEffect(() => {
    if (panel === "view" && focusedView === "subagents") openAgentPane();
    if (panel === "view" && agentViews.some(view => view.id === focusedView)) { chooseAgent(focusedView); setPanel("agents"); }
    const activation = `${selected}:${session?.activation}`;
    if (activeAgents && autoAgents.current !== activation) {
      autoAgents.current = activation;
      // Working agents open beside the conversation wherever the panel fits beside it (not as a dialog) and that
      // side is free: no other panel, and no changes shown there.
      if (!panel && !showWorkPane && !overHome && !document.activeElement?.matches("input,textarea,[contenteditable=true]")
        && matchMedia("(min-width:1181px)").matches) openAgentPane();
    }
  }, [panel, focusedView, activeAgents, selected, session?.activation, ui, showWorkPane]);
  useEffect(() => {
    if (workModal?.id.startsWith("part:") && !loadedWork.some(item => item.id === workModal.id)) setWorkModal(undefined);
  }, [loadedWork, workModal]);
  const openWork = (item: WorkItem) => {
    if (item.id.startsWith("part:") && !loadedWork.some(known => known.id === item.id)) { setWorkModal({ ...item, id: `history:${item.message}` }); return; }
    if (wideWorkspace && !homeShown) {
      // A brief is listed from its own state, which a copy here would leave behind.
      if (item.block.type !== "brief" && !loadedWork.some(known => known.id === item.id)) setWorkExtra(item);
      setWorkSelected(item.id); hideWork(false);
      if (panel) setPanel(undefined);
    } else setWorkModal(item);
  };
  const storeHistory = useCallback((source: string | undefined, page: HistoryPage, target = selected) => {
    setState(previous => {
      if (previous.host?.sessions.find(session => session.key === target)?.ui?.generation !== page.generation) return previous;
      const messages = { ...previous.messages }, key = transcriptKey(target, source);
      cacheTranscript(messages, key, reconcileHistory(messages[key] ?? [], page));
      const focused = source ? [selected, key] : previous.focused ?? [selected];
      trimCaches(messages, focused);
      return { ...previous, messages, focused };
    });
  }, [selected]);
  useEffect(() => {
    if (panel !== "view" || !focusedView) return;
    const card = [...document.querySelectorAll<HTMLElement>("[data-view]")].find(element => element.dataset.view === focusedView);
    card?.scrollIntoView({ block: "start" });
  }, [panel, focusedView, selected]);
  const settingBusy = controlBusy || sending || closing || !!blockingQuestion || !!settingsForms.length || session?.snapshot?.activity === "waiting"
    || !!session?.inputs?.some(input => input.state === "sending") || views.some(view => !view.scope && view.working);
  const contextFrom = session?.snapshot?.contextFrom, compactControl = controls.find(control => control.kind === "compact" && control.state === "running");
  // Workers before 0.5.42 report only manual compaction, as a running control.
  const compacting = session?.snapshot?.compacting ?? (compactControl ? { reason: "manual" as const, started: compactControl.started } : undefined);
  const [stoppingCompaction, setStoppingCompaction] = useState(false);
  const busy =
    controlBusy ||
    session?.snapshot?.activity === "running" ||
    session?.snapshot?.activity === "waiting" ||
    !!session?.inputs?.some(input => input.state === "sending") ||
    !!blockingQuestion;
  useEffect(() => {
    const notice = liveNotices.current.latest(selected, ui);
    if (notice) reportDeskError(notice.text);
  }, [selected, ui]);
  useEffect(() => {
    if (session?.error) reportDeskError(session.error);
  }, [session?.error, session?.activation]);

  const refresh = async () => {
    try {
      const host = await api<HostState>("/state");
      setState((previous) => reduceEvents(previous, [{ type: "state", state: host }]));
      setAuthorized(true);
      setError("");
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) setAuthorized(false);
      else setError(errorText(error));
    }
  };
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    if (!authorized || upgrade) return;
    return subscribe(
      (batch) => {
        setState((previous) => reduceEvents(previous, batch));
        for (const event of batch) {
          if (event.type === "worker" && event.key === selectedRef.current && event.message.type === "open_view") {
            const destination = openView(event.message.view, event.message.section), id = destination.focused ?? "";
            // An agent's view opens in the Agents pane; one opened there already is the user's choice, kept as it is.
            if (id === "subagents" || id.startsWith("agent:")) {
              if (panelRef.current !== "agents") { setFocusedAgent(id === "subagents" ? "" : id); setPanel("agents"); }
            } else { setPanel(destination.panel); setFocusedView(id); }
          }
        }
      },
      (online) => {
        setConnected(online);
        if (online) setEpoch((value) => value + 1);
        else
          void api("/state").catch((error) => {
            if (error instanceof ApiError && error.status === 401)
              setAuthorized(false);
          });
      },
    );
  }, [authorized, upgrade]);
  useEffect(() => {
    setCommandOutput(undefined);
    const stored = localStorage.getItem(draftKey(selected)) ?? "";
    setDraft(inFlight(selected, stored) ? "" : stored);
    setState(previous => ({ ...previous, focused: [selected] }));
  }, [selected]);
  useEffect(() => { localStorage.setItem("pi-desk:selected", overHome ? "home" : selected); }, [selected, overHome]);

  async function command<T = unknown>(command: WorkerCommand, id: string = crypto.randomUUID()) {
    if (!session?.ui) throw new Error("Session is still starting.");
    return api<T>(`/sessions/${selected}/command`, {
      id,
      generation: session.ui.generation,
      command,
    });
  }
  /** Answers a question the conversation's process asks, or one Desk keeps while it has none, which needs no generation. */
  function answerQuestion(id: string, answer: UiAnswer | null) {
    return api(`/sessions/${selected}/command`, { id: crypto.randomUUID(), generation: session?.ui?.generation, command: { kind: "answer", id, answer } });
  }
  // Files go to the running conversation; a question Desk keeps while it is closed takes none.
  const answerUploads: AnswerUploads | undefined = session?.ui && session.activation && session.state === "ready" && session.workerRuntime?.answerFiles
    ? { session: session.key, send: command => api(`/sessions/${selected}/uploads`, { activation: session.activation, command }) } : undefined;
  function answerSettings(answer: UiAnswer | null) {
    if (!formSession?.ui || !settingsForm) throw Error("This settings prompt has closed.");
    return api(`/sessions/${formSession.key}/command`, { id: crypto.randomUUID(), generation: formSession.ui.generation,
      command: { kind: "answer", id: settingsForm.id, answer } });
  }
  const run = (command: WorkerCommand) => {
    void commandPromise(command);
  };
  /** A waiting message taken out of Pi's queue comes back to the message box, whole, unless something is being written there. */
  async function cancelWaiting(queue: "steering" | "followUp", id: string) {
    try {
      const reply = await command<{ result?: { text?: string } | null }>({ kind: "queue_cancel", queue, id });
      const text = reply?.result?.text;
      if (text === undefined) return;
      if (!draft.trim()) { setDraft(text); localStorage.setItem(draftKey(selected), text); }
    } catch (error) { setError(errorText(error)); }
  }
  async function commandPromise(value: WorkerCommand) {
    try {
      await command(value);
    } catch (error) {
      setError(`${errorText(error)}${isControl(value) ? " Check Recent operations in Conversation settings → Activity before trying again." : ""}`);
    }
  }
  const sessionsRef = useRef(state.host?.sessions); sessionsRef.current = state.host?.sessions;
  /** The open conversation once its process is ready, opening it first when it is closed. */
  async function openedSession(): Promise<SessionView> {
    const key = session!.key, before = session!.activation, starts = !canCompose;
    if (starts) await api(`/sessions/${key}/restart`, { takeover: true });
    for (const until = Date.now() + 120_000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 100))) {
      const now = sessionsRef.current?.find(item => item.key === key);
      if (starts && now?.activation === before) continue; // This window hasn't heard of the new process yet.
      if (now?.state === "ready" && now.ui) return now;
      if (now?.state === "failed" || now?.state === "closed") throw new Error(now.error || "The conversation didn't open.");
    }
    throw new Error("The conversation is taking long to open. Try again once it is open.");
  }
  /** Rewind to a message in place: before your message (back in the composer to edit), or to a reply. History is kept as a branch. */
  async function rewind(message: ChatMessage) {
    if (!message.entryId) return;
    const user = message.role === "user";
    const text = user && !message.blocks.some(block => block?.type === "text" && block.truncated)
      ? splitDictationNote(message.blocks.flatMap(block => block?.type === "text" ? [block.text] : []).join("\n\n")).text.trim() : undefined;
    if (!await confirmation.request({
      title: user ? "Rewind to before this message?" : "Rewind to this reply?", context: confirmationContext, accept: "Rewind", cancel: "Cancel",
      body: <><p>{user ? "The conversation goes back to just before this message, and the message returns to the composer to edit or send again."
        : "The conversation continues from this reply."} Desk keeps the old branch for recovery but leaves its later messages out of conversation search.</p>
        {!canCompose && <p>Desk opens the conversation first.</p>}
        {user && draft.trim() && <p>Your unsent draft is replaced.</p>}</>,
    })) return;
    try {
      const opened = canCompose && session?.ui ? session : await openedSession();
      await api(`/sessions/${selected}/command`, { id: crypto.randomUUID(), generation: opened.ui!.generation, command: { kind: "navigate", entry: message.entryId, summarize: false } });
      if (text === undefined) return;
      localStorage.setItem(draftKey(selected), text);
      if (selectedRef.current === selected) { setDraft(text); composerInput.current?.focus({ preventScroll: true }); }
    } catch (error) { setError(errorText(error)); }
  }
  /** Stops the process that holds this conversation without answering, once the user agrees, and opens it. */
  async function stopAndOpen() {
    if (!session || !connected) return;
    const key = session.key;
    if (!await confirmation.request({ title: unanswered === undefined ? "Stop the earlier process?" : "Stop this conversation's process?", context: confirmationContext, accept: "Stop and open",
      body: <p>Desk stops the process that {unanswered === undefined ? "still holds" : "runs"} this conversation, then opens it again. Whatever it was in the middle of is lost,
        such as a reply being written. Its saved messages stay.</p> })) return;
    setStoppingOld(key);
    try { await api(`/sessions/${key}/restart`, { takeover: true, stop: true }); }
    catch (error) { setError(errorText(error)); }
    finally { setStoppingOld(current => current === key ? undefined : current); }
  }
  async function restartSession() {
    if (!session || !connected) return;
    try {
      await api(`/sessions/${session.key}/restart`, { takeover: true });
    } catch (error) { setError(errorText(error)); }
  }

  if (upgrade) return <main className="pair-page">
    <div className="brand-mark">π</div><h1>Update Pi Desk</h1><p role="alert">{upgrade}</p>
    <button onClick={() => location.reload()}>Reload app</button>
  </main>;
  if (authorized === false)
    return (
      <main className="pair-page">
        <div className="brand-mark">π</div>
        <h1>Access unavailable</h1>
        <p>{account ? "Sign in again to open your account workspace." : "Run pi-desk open --local on this computer to authorize local recovery."}</p>
        <button onClick={() => location.reload()}>Reload app</button>
        <DeskStatusBar />
      </main>
    );
  if (!state.host)
    return (
      <main className="pair-page">
        <div className="brand-mark">π</div>
        <p>Connecting to your workspace…</p>
        <DeskStatusBar />
      </main>
    );

  const host = state.host;
  return (
    <WorkFocus.Provider value={openWork}><RewindContext.Provider value={{ rewind: session && connected && !busy && !closing ? message => void rewind(message) : undefined }}><BriefContext.Provider value={{
      // Offered while Pi is idle: a brief is saved in the conversation, and a review is a message of its own.
      ...(!busy && session?.snapshot?.activity === "idle" && connected && !closing ? {
        latest: latestReply, turns,
        // Older workers brief only the latest reply.
        open: session?.ui && session.workerRuntime?.brief ? (reply: string) => { if (reply === latestReply || session.workerRuntime?.briefReply) openBrief(reply); } : undefined,
        earlier: !!session?.workerRuntime?.briefReply,
        review: session?.activation ? (reply: string) => void requestReview(reply) : undefined,
      } : {}),
      // The snapshot names the latest reply's brief by its session entry; transcript messages carry that as "entry:<id>".
      state: (reply: string) => {
        const state = briefs[briefSlot(reply)];
        return state?.working ? "writing" : state?.brief || reply === latestReply && session?.snapshot?.brief && latestReply === `entry:${session.snapshot.brief}` ? "ready" : undefined;
      } }}><div className={`app ${sidebar ? "sidebar-open" : ""}`}>
      <DeskStatusBar />
      <Sidebar open={sidebar} close={() => setSidebar(false)} host={host} connected={connected} transportConnected={transportConnected}
        selected={selected} home={homeShown} sending={sending} select={key => { setDashboardChosen(false); setOpened(undefined); setSelected(key); setSidebar(false); setPanel(undefined); }}
        group={group} setGroup={setGroup} waiting={inbox.count} openInbox={phone ? showInbox : undefined}
        newConversation={newConversation.open} resume={() => { setResumeOpen(true); setSidebar(false); }}
        openSettings={openSettings}
        move={setMoving} moves={moves} report={setError} closed={key => { if (selectedRef.current === key) setPanel(undefined); }} />
      <main className="main" data-primary-focus tabIndex={-1} onInput={typed}>
        {phone && <CallStrip />}
        {(homeSelected || homeOpen) && <Home shown={homeShown} covered={overHome} notified={homeNotified} host={host} connected={connected} openNavigation={() => setSidebar(true)} startConversation={text => new Promise(resolve => newConversation.open(undefined, undefined, undefined, "", text, resolve))}
          openConversation={(key, view) => { setSelected(key); setSidebar(false); setPanel(view ? "view" : undefined); if (view) setFocusedView(view); }}
          agents={!phone && inboxList && <HomeAgents {...inboxList} opened={overHome ? selected : undefined} active={homeShown} next={turnTo} />} needs={inbox.places.needs.length} openInbox={showInbox}
          openDashboards={chosen => { setDashboardChosen(chosen); setSelected("dashboards"); setPanel(undefined); }} />}
        {homeSelected ? null : selected === "inbox" ? inboxList && <InboxPage {...inboxList} openNavigation={() => setSidebar(true)} />
          : selected === "dashboards" ? <Dashboards host={host} connected={connected} start={dashboardChosen} openNavigation={() => setSidebar(true)}
          openConversation={key => { setSelected(key); setPanel(undefined); }} /> : <div className={overHome ? "over-home" : "whole-page"}>
        <header className="topbar">
          <Banner session={session} className="topbar-picture" />
          {phone && fromInbox ? <button type="button" className="icon-button mobile-nav" aria-label="Back to the inbox" onClick={showInbox}><Icon name="back" /></button>
            : <button
            className="icon-button mobile-nav"
            aria-label="Open navigation"
            onClick={() => setSidebar(true)}
          >
            ☰
          </button>}
          {(() => {
            const name = session ? <ConversationTitle key={`${session.key}:${session.activation}`} title={conversationTitle(session)}
              disabled={!connected || session.state !== "ready" || closing}
              control={titleControl} rename={name => command({ kind: "name", name })} /> : <strong>{waiting ? "" : "Welcome"}</strong>;
            return headerPlan && !overHome ? <PlanHeader view={headerPlan} title={name} disabled={!connected || closing}
              invoke={action => run({ kind: "action", view: headerPlan.id, revision: headerPlan.revision, action: action.id })} />
              : <div className="conversation-heading">
                {phone && <span>{session ? `${currentComputer ? `${currentComputer.name} · ` : ""}${folderName(session.cwd)}` : "Pi Desk"}</span>}
                {name}
              </div>;
          })()}
          <div className="top-actions">
            {session && <span className="conversation-activity" title={activityLabel(sessionActivity(session))}>
              <span className={`status-dot ${sessionActivity(session)}`} /><span>{activityLabel(sessionActivity(session))}</span>
            </span>}
            {(() => {
              if (!session || !fromInbox) return;
              const item = waitingAgents.find(item => item.session.key === selected);
              return <InboxActions key={selected} item={item} phone={phone} next={otherAgents.length ? () => turnTo(1) : undefined} tick={() => tickOff([item!])}
                snooze={until => { inbox.snooze(item!, until, reopens([item!])); showInbox(); }} reply={() => composerInput.current?.focus()} whole={() => setOpened(undefined)} leave={showInbox} />;
            })()}
            {!phone && !overHome && session?.workerRuntime?.learn && <button type="button" className={`header-chip${session.snapshot?.learn?.enabled ? " selected" : ""}`}
              aria-pressed={!!session.snapshot?.learn?.enabled} aria-label="Learn mode" disabled={!connected || session.state !== "ready" || controlBusy}
              title={`Learn mode${session.snapshot?.learn?.writing ? ": writing an explanation…" : session.snapshot?.learn?.enabled ? ": on" : ""}. Explains the theory behind recent work outside the agent’s context. Uses extra model calls.`}
              onClick={() => run({ kind: "learn", enabled: !session.snapshot?.learn?.enabled })}>
              <Icon name="learn" /></button>}
            {!phone && !overHome && (totalAgents > 0 || agentHistory) && <button type="button" className={`header-chip${panel === "agents" ? " selected" : ""}`} aria-pressed={panel === "agents"}
              title={`${activeAgents} working · ${totalAgents} in all`} onClick={() => panel === "agents" ? setPanel(undefined) : openAgentPane()}>
              <span className={`status-dot ${activeAgents ? "running" : "idle"}`} />Helpers{activeAgents ? <b>{activeAgents}</b> : null}</button>}
            {messagesView && !overHome && <button type="button" className={`header-chip${panel === "view" && focusedView === "messages" ? " selected" : ""}`}
              aria-label={`Messages: ${(messagesView.data as UiDetails).items!.length}`}
              title={(messagesView.data as UiDetails).summary ?? "Agent messages"} onClick={() => { setFocusedView("messages"); setPanel(panel === "view" && focusedView === "messages" ? undefined : "view"); }}>
              <Icon name="party" />{!phone && "Messages "}<b>{(messagesView.data as UiDetails).items!.length}</b></button>}
            {paneItems.length + loadedLinks.length > 0 && !overHome && <button type="button" className="icon-button"
              title={showWorkPane ? "Hide Work" : "Show Work"} aria-label="Work" aria-pressed={showWorkPane}
              onClick={() => { const hidden = showWorkPane; setMobileWorkOpen(!hidden); hideWork(hidden); if (!hidden && panel) setPanel(undefined); }}>
              <Icon name="panel-right" /></button>}
            {!overHome && <button type="button" className="icon-button" title={session ? "Conversation settings" : "Settings"}
              aria-label={session ? "Conversation settings" : "Settings"} aria-pressed={settings}
              onClick={() => settings ? setPanel(undefined) : openSettings(session ? "conversation" : "index")}><Icon name="settings" /></button>}
            {phone && !fromInbox && session?.activation && <CloseConversationButton icon session={session} name={conversationTitle(session)}
              computer={currentComputer?.name ?? host.name} connected={connected} disabled={sending} report={setError}
              confirmed={() => setPanel(undefined)} />}
          </div>
        </header>
        {!connected && (
          <div className="connection-banner">
            {host.computers?.length === 0 ? "No computers yet. Add one in Settings."
              : currentComputer ? `${currentComputer.name}: ${connectionLabel(currentComputer)}. ${currentComputer.error ?? ""}`
              : !host.computers ? "Reconnecting to this computer…"
              : host.computers.every(computer => computer.connection === "paused") ? "This app is paused. Pi sessions stay on their computers."
              : host.computers.every(computer => computer.connection === "network-offline") ? "This device is offline."
              : "Connecting to your computers…"}
          </div>
        )}
        {connected && currentComputer && currentComputer.connection !== "connected" && <div className="connection-banner" role="status">
          {currentComputer.name}: {connectionLabel(currentComputer)}. What you do now waits for the connection, for up to two minutes.</div>}
        <ViewPreviews views={views.filter(view => !view.scope && (phone || view.id !== "plan"))} open={id => { setFocusedView(id); setPanel("view"); }} />
        {phone && (totalAgents > 0 || agentHistory) && <button type="button" className={`agent-activity-bar${panel === "agents" ? " selected" : ""}`}
          aria-expanded={panel === "agents"} onClick={() => panel === "agents" ? setPanel(undefined) : openAgentPane()}>
          <strong>Helpers</strong><span>{activeAgents ? `${activeAgents} working` : "None working"}</span><span>View →</span>
        </button>}
        {session && <VersionBanner key={`${selected}:version`} session={session} computer={currentComputer ?? { name: host.name, release: host.release, updates: host.updates }} busy={busy || !connected} report={setError} />}
        {session && <ControlActivity key={`${selected}:controls`} session={selected} controls={controls.filter(control => control !== compactControl)} />}
        {session?.state === "ready" && extensionErrors.length > 0 && <div className="connection-banner" role="alert">
          <span>Pi could not load {extensionErrors.length === 1 ? "an extension" : "some extensions"}. Retry loading before sending messages. Your conversation is retained; this does not resend your last message.</span>
          <button disabled={!connected || controlBusy || !["idle", "error"].includes(session.snapshot?.activity ?? "")}
            onClick={() => run({ kind: "reload" })}>{controlBusy ? "Loading…" : "Retry loading"}</button>
        </div>}
        {session && unanswered !== undefined && <div className="connection-banner" role="alert">
          <span>This conversation's process has not answered since {localTime(unanswered, HOUR_MINUTE)}: it is busy with something long, or stuck.
            These are its saved messages; anything you send waits until it answers.</span>
          <div className="banner-actions"><button disabled={!connected || stoppingOld === session.key} onClick={() => void stopAndOpen()}>
            {stoppingOld === session.key ? "Stopping…" : "Stop it and open again"}</button></div>
        </div>}
        {session && !canCompose && <PendingInputs key={`${selected}:inputs`} session={session} connected={connected} report={setError} />}
        {session && !canCompose && (
          <div className="connection-banner">
            {/* Asleep: closed and kept with something to wake it; Desk reopens it then. */}
            <span>{session.state === "closed" && session.kept && (session.wakes || session.watching)
              ? `Asleep: Desk reopens it when it wakes${questions.length ? " or you answer its question" : ""}. Open it to read or carry on.`
              : session.unresponsive ? "Its earlier process is still running but doesn't answer, so Desk won't open a second one beside it."
              : "Pi is not running. Resume to continue."}
              {session.state === "closed" && session.kept && waitsToWake(session) && <WakeNotice session={session} watches={(currentComputer ?? host).watches} />}</span>
            <div className="banner-actions">
              {session.state === "closed" && session.kept && <ResumeModel sessions={host.sessions} session={session} disabled={!connected}
                change={choice => void api(`/sessions/${session.key}/restart`, { takeover: true, setup: choice, sleep: true }).catch(error => setError(errorText(error)))} />}
              {session.unresponsive && <button disabled={!connected || stoppingOld === session.key} onClick={() => void stopAndOpen()}>
                {stoppingOld === session.key ? "Stopping…" : "Stop it and open"}</button>}
              <button disabled={!connected || stoppingOld === session.key} onClick={() => void restartSession()}>
                {session.state === "closed" && session.kept ? "Open" : session.unresponsive ? "Try again" : session.file ? "Resume" : "Retry"}</button>
            </div>
          </div>
        )}
        {host.directoryError && <div className="connection-banner" role="status">{host.directoryError}</div>}
        <TranscriptView key={`${selected}/${session?.ui?.generation ?? ""}`}
          session={selected} generation={session?.ui?.generation ?? ""}
          connected={connected && (session?.state === "ready" || session?.state === "starting" && !!session.historyReady
            // Not running, its saved messages are read from its file.
            || (session?.state === "closed" || session?.state === "failed") && !!session.file && readsStopped(currentComputer ?? host))} epoch={epoch + recoveries}
          messages={messages} onLatest={storeHistory} latestRequest={latestRequest} contextFrom={contextFrom}
          overlay={session && compacting && <CompactionOverlay key={`${selected}:${compacting.started}`} compacting={compacting} context={session.snapshot?.context}
            stopping={stoppingCompaction || !connected} stop={() => { setStoppingCompaction(true); void commandPromise({ kind: "abort" }).finally(() => setStoppingCompaction(false)); }} />}
          renderMessage={row => <Message {...rowProps(row)} sessionKey={selected}
            summarised={contextFrom !== undefined && row.message.order < contextFrom} contextStart={row.message.order === contextFrom && !(row.run?.[0] ?? row).part?.[0]} />}
          empty={waiting ??
              <div className="welcome">
                <div className="welcome-mark">π</div>
                {session && <div className="eyebrow">{folderName(session.cwd)}</div>}
                <h1>
                  {session && !canCompose ? "Pi is not running"
                    : session?.reconnecting ? "Reconnecting to Pi…"
                    : session?.state === "starting" ? closing ? "Closing this conversation…" : controlBusy ? "Updating this conversation…" : "Opening this conversation…"
                    : session ? "New conversation" : "No conversation open"}
                </h1>
                {session && !canCompose && <p>{session.error || (session.file ? "Resume to carry on. Nothing has been resent." : "Resume Pi to load this conversation. Nothing has been resent.")}</p>}
                {!session && (
                  <button className="primary" onClick={() => newConversation.open()}>
                    Start a conversation <span>↗</span>
                  </button>
                )}
                {session && !canCompose && !!draft.trim() && <p className="muted">Your unsent draft is kept on this device.</p>}
                {session?.state === "starting" && !controlBusy && (
                  <p className="muted">{session.reconnecting ? "Reconnecting to the existing worker. Queued messages stay on this computer."
                    : "Loading your Pi setup. You can send now; messages will wait on this computer."}</p>
                )}
              </div>
          }
          footer={<>
            {outgoing.map(item => <div key={item.id} className="message-outgoing"><Message message={item.message} sessionKey={selected} /></div>)}
            {busy && (
              <div className="activity-line">
                <span className="pulse-dot" />
                {blockingQuestion ? "Waiting for your answer" : session?.reconnecting ? "Reconnecting to Pi…" : session?.state === "starting" ? "Loading Pi…" : "Pi is working…"}
              </div>
            )}</>}
        />
        {question && inlineQuestion && <InteractionForm inline key={`${selected}/${question.id}`} draftKey={`${selected}/${questionKey(question)}`}
          interaction={question} questions={questions} choose={id => { setActiveQuestion(id); setDismissedQuestion(""); }} drafts={questionDrafts.current}
          uploads={answerUploads} close={() => setDismissedQuestion(`${selected}/${question.id}`)} answer={answer => answerQuestion(question.id, answer)} />}
        {session && canCompose && (
          <div className="composer-dock">
            <PendingInputs key={`${selected}:inputs`} session={session} connected={connected} report={setError} shown={outgoingReceipts} />
            {ui && <EditorSuggestion key={selected} session={selected} id={ui.editorId} text={ui.editorText}
              draft={draft} context={confirmationContext} edit={text => { setDraft(text); localStorage.setItem(draftKey(selected), text); }} />}
            {question && (
              <button
                className="question-banner"
                onClick={() => { setDismissedQuestion(""); if (inlineQuestion) setLatestRequest(value => value + 1); }}
              >
                <span>✦</span>
                <strong>{question.scope ? `${question.scope.label}: ` : ""}{question.form.title}</strong>
                <span>{questions.length > 1 ? `${questions.length} questions →` : "Answer →"}</span>
              </button>
            )}
            {waitsToWake(session) && !blockingQuestion && <WakeNotice key={`${selected}:wakes`} session={session} watches={(currentComputer ?? host).watches}
              open={views.some(view => view.id === "pi-watch") ? () => { setFocusedView("pi-watch"); setPanel("view"); } : undefined} />}
            {session.snapshot && <NativeQueue key={selected} session={session.key} queue={session.snapshot.queue}
              edit={connected && session.state === "ready" && session.workerRuntime?.queueEdit
                ? async (queue, id, change) => {
                  const reply = await command<{ result: { text: string } }>(change
                    ? { kind: "queue_edit", queue, id, ...change } : { kind: "queue_read", queue, id });
                  return reply.result.text;
                } : undefined}
              keep={text => { const next = draft.trim() ? `${draft}\n\n${text}` : text; setDraft(next); localStorage.setItem(draftKey(selected), next); }}
              sendNow={connected && session.state === "ready" && session.workerRuntime?.queueTargets
                ? (queue, id) => { setLatestRequest(value => value + 1); run({ kind: "queue_now", queue, id }); } : undefined}
              cancel={connected && session.state === "ready" && session.workerRuntime?.queueTargets
                ? (queue, id) => void cancelWaiting(queue, id) : undefined} />}
            <CommentTool scope=".whole-page, .over-home" comments={comments} phone={phone} added={() => { if (!phone) composerInput.current?.focus({ preventScroll: true }); }} />
            <Composer session={session} selected={selected} selectedRef={selectedRef} composerInput={composerInput} recall={recall} messages={messages}
              draft={draft} setDraft={setDraft} attachments={attachments} comments={comments} completion={completion} deliveryMode={deliveryMode} setDeliveryMode={setDeliveryMode}
              send={send} command={command} run={run} commandPromise={commandPromise} busy={busy} controlBusy={controlBusy} settingBusy={settingBusy}
              connected={connected} closing={closing} sending={sending} controls={controls} extensionErrors={extensionErrors}
              computer={currentComputer?.name ?? state.host.name} dictation={dictationComputer(state.host?.computers, session?.computer, state.host?.dictation)}
              accounts={accountPanel} history={() => openSettings("activity")}
              openView={view => {
                if (view.surface === "settings") openSettings(view.id === "context-window" ? "context" : view.id);
                else { setPanel("view"); setFocusedView(view.id); }
              }} report={setError} />

          </div>
        )}
        </div>}
      </main>

      {showWorkPane && <SendText value={sendText}><WorkPane items={paneItems} links={loadedLinks} selected={workSelected} select={setWorkSelected} expand={setWorkModal} session={selected}
        close={() => { setMobileWorkOpen(false); hideWork(true); }} /></SendText>}
      {settings ? <Suspense fallback={null}><Settings key={settingsRequest.serial} request={settingsRequest}
        host={host} account={account} online={transportConnected} sending={sending ? selected : undefined}
        close={() => setPanel(undefined)} move={setMoving}
        invoke={(target, value) => {
          if (!target.ui) return Promise.reject(Error("This conversation is still starting."));
          setSettingsOwner(target.key);
          return api(`/sessions/${target.key}/command`, { id: crypto.randomUUID(), generation: target.ui.generation, command: value });
        }}
        restore={(target, text) => { if (selectedRef.current === target) setDraft(text); }}
        renderView={(view, target, online, execute) => <ViewCard view={view} session={target.key} generation={target.ui!.generation}
          connected={online} closing={!online} epoch={host.computers?.find(item => item.id === target.computer)?.epoch ?? localEpoch}
          messages={state.messages} onLatest={(source, page) => storeHistory(source, page, target.key)} run={execute}
          openAgents={() => { setSelected(target.key); openAgentPane(); }} />} /></Suspense>
        : panel && !settingsView && (
        <Inspector over={overHome} className={panel === "agents" ? "agents-panel" : focusedView === "plan" ? "plan-panel" : ""}
          title={panel === "agents" ? "Helpers" : visibleViews[0]?.title ?? "Details"}
          close={() => setPanel(undefined)} back={panel === "agents" && focusedAgent ? () => setFocusedAgent("") : undefined}>
          <div className="panel-title">
            <h2 data-surface-heading tabIndex={-1}>{panel === "agents" ? "Helpers" : visibleViews[0]?.title ?? "Details"}</h2>
            <button className="icon-button" aria-label="Close panel" onClick={() => setPanel(undefined)}>×</button>
          </div>
          {panel === "agents" && session && <AgentPane key={`${selected}:agents`} session={session} views={agentViews}
            history={agentHistory}
            context={`${currentComputer?.name ?? host.name} · ${conversationTitle(session)}`}
            focused={focusedAgent} choose={chooseAgent} connected={connected && !closing} epoch={epoch} messages={state.messages}
            onLatest={storeHistory} renderMessage={(row, source) => <Message {...rowProps(row)} sessionKey={selected} source={source} />}
            answer={id => { setActiveQuestion(id); setDismissedQuestion(""); }}
            openView={id => { setFocusedView(id); setPanel("view"); }} />}
          {panel === "view" &&
            (visibleViews.length ? (
              visibleViews.map(view => <ViewCard key={view.id} view={view} session={selected} generation={ui!.generation} connected={connected}
                closing={closing} epoch={epoch} messages={state.messages} onLatest={storeHistory} run={run} openAgents={() => openAgentPane()} />)
            ) : (
              <p className="muted">This view is unavailable. Reopen it from this session's controls.</p>
            ))}
        </Inspector>
      )}
      {resumeOpen && <ResumeConversation find={typeof resumeOpen === "object" ? resumeOpen : undefined} computers={host.computers} sessions={host.sessions} connected={transportConnected} cwd={host.cwd}
        current={session} close={() => setResumeOpen(false)} selected={key => {
          setSelected(key); setResumeOpen(false); setPanel(undefined); setSidebar(false);
        }} switchTo={resumeOpen === "switch" ? async file => { await command({ kind: "switch", file }); setResumeOpen(false); } : undefined} />}
      {/* A settings control's follow-up form (an extension's menu or prompt). Pi waits for it, so closing the dialog cancels it. */}
      {settingsForm && formSession?.ui && <InteractionForm key={`${formSession.key}/${settingsForm.id}`} interaction={settingsForm} draftKey={`${formSession.key}/${settingsForm.id}`}
        drafts={questionDrafts.current} owner={`${host.computers?.find(item => item.id === formSession.computer)?.name ?? host.name} · ${conversationTitle(formSession)}`}
        disabled={formSession.controls?.some(control => control.kind === "close" && control.state === "running")
          || (host.computers ? !host.computers.find(item => item.id === formSession.computer)?.connected : !transportConnected)}
        close={() => { void answerSettings(null).catch(error => setError(errorText(error))); }} answer={answerSettings} />}
      {moving && <MoveConversation request={moving} computers={state.host?.computers ?? []} close={() => setMoving(undefined)}
        start={(target, folder) => startMove(moving, target, folder)} />}
      {commandOutput && <Modal title={commandOutput.title} close={() => setCommandOutput(undefined)}>
        <pre className="command-output">{commandOutput.text}</pre>
      </Modal>}
      {newConversation.dialog}
      {confirmation.dialog}
      {workModal && <SendText value={sendText}><WorkModal item={paneItems.find(item => item.id === workModal.id) ?? workModal} session={selected} close={() => setWorkModal(undefined)} /></SendText>}
      {question && !inlineQuestion && `${selected}/${question.id}` !== dismissedQuestion && (
        <InteractionForm
          key={`${selected}/${question.id}`}
          draftKey={`${selected}/${questionKey(question)}`}
          owner={`${currentComputer ? `${currentComputer.name} · ` : ""}${session ? conversationTitle(session) : ""}`}
          interaction={question}
          questions={questions}
          choose={id => { setActiveQuestion(id); setDismissedQuestion(""); }}
          drafts={questionDrafts.current}
          uploads={answerUploads}
          close={() => setDismissedQuestion(`${selected}/${question.id}`)}
          answer={answer => answerQuestion(question.id, answer)}
        />
      )}
    </div></BriefContext.Provider></RewindContext.Provider></WorkFocus.Provider>
  );
}

document.documentElement.dataset.theme =
  localStorage.getItem("pi-desk:theme") ?? "light";
applyTextFont(textFont());
