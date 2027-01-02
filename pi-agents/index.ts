import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ensureWorkUi, safeWorkText, type WorkUiSource } from "../pi-work-ui/index.ts";
import { isManagedChild } from "../pi-work-coordination/index.ts";
import { nativePromptPreparing } from "../pi-work-coordination/native-queue.ts";
import { FOR_WATCH, INLINE_FILE_BYTES, LEASE_MS, REGISTRATION_HELD, MAX_MESSAGE_FILE_BYTES, MAX_MESSAGE_FILES, MESSAGE_PARTS, PartyStore, sendNames, type Member, type MessageFile, type PartyMessage } from "./store.ts";
import { PartyChat } from "./chat.ts";
import { renderPartyNotice } from "./render.ts";
import { getPresentation } from "../pi-ui/index.ts";
import { PartyPresentation } from "./presentation.ts";
import { PartyOperations } from "./operations.ts";
import { agentId, nativeId } from "./network.ts";
import { partyForkPoint } from "./fork.ts";
import { partyDelivery } from "./availability.ts";
import { providePrimaryAgents, rememberAgentLabels, type PrimaryAgents } from "./primary.ts";
import { readHandbookFile } from "../pi-handbook/src/file.ts";
import { createGroup, findGroup, groupHandbookFile, groupNames, readGroupHandbook } from "../pi-handbook/src/group.ts";
import { provideHandbookPeers } from "../pi-handbook/src/peers.ts";
import { groupName } from "./groups.ts";
import { EMAIL, gmailServer } from "./email.ts";
import { PROGRAM_AGENT, type ProgramAgent } from "../pi-tools/saved.ts";

export const PARTY_MESSAGE = "pi-party/message";
/** agent_start's result when Jordan answers no. Programs get only this data, so it says who refused. */
const DECLINED = { declined: true, note: "Jordan declined to start this agent. Nothing was started." } as const;
export function deliveredPartyIds(entries: readonly unknown[]): string[] {
	const ids: string[] = [];
	for (const entry of entries) {
		const value = entry as { type?: string; customType?: string; details?: { messageId?: string }; message?: {
			role?: string; toolName?: string; customType?: string; details?: { messageId?: string; partyMessageIds?: string[] };
		} };
		const message = value?.type === "custom_message" ? value : value?.message;
		if (message?.customType === PARTY_MESSAGE && typeof message.details?.messageId === "string") ids.push(message.details.messageId);
		// party_read is the tool's former name in saved histories.
		if (value?.message?.role === "toolResult" && ["agent_inbox", "party_read"].includes(value.message.toolName ?? "") && Array.isArray(value.message.details?.partyMessageIds)) {
			ids.push(...value.message.details.partyMessageIds.filter(id => typeof id === "string"));
		}
	}
	return ids;
}

export default function party(pi: ExtensionAPI): void {
	const child = !!process.env.PI_SUBAGENT_TASK_PATH || isManagedChild(pi);
	const ui = ensureWorkUi(pi);
	const owner = randomUUID();
	const directory = join(getAgentDir(), "party");
	let store: PartyStore | undefined;
	let lifecycle: PartyOperations | undefined;
	let ctx: ExtensionContext | undefined;
	let source: WorkUiSource | undefined;
	let session = "";
	let watcher: FSWatcher | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let joining: ReturnType<typeof setTimeout> | undefined;
	let inFlight = new Set<string>();
	const revoked = new Set<string>();
	let signature = "";
	let pumping = false;
	let stopped = false;
	let armed = false;
	let preparingPrompt = false;
	let chat: PartyChat | undefined;
	let remote: PartyPresentation | undefined;
	// Desk runs watches' programs in a background process of its own (pi-desk program-runner.ts), which is not an agent.
	// It names the conversation each program runs for (PROGRAM_AGENT): there, agent operations act as that conversation.
	const background = !!process.env.PI_DESK_BACKGROUND;
	let watchAgent: string | undefined;
	if (background) pi.events.on(PROGRAM_AGENT, value => { watchAgent = (value as ProgramAgent).agent; });
	/**
	 * Who an agent operation acts as: this conversation, or in a watch's program the watch's conversation. `refused` names
	 * an operation a program may not do for it: one that starts, stops or moves agents.
	 */
	const actor = (refused?: string): [string, string | typeof FOR_WATCH] => {
		if (!background) return [session, owner];
		if (refused) throw Error(`A watch's program can send agent messages, list agents and reopen them, but not ${refused}; do that in the conversation.`);
		if (!watchAgent) throw Error("This watch's conversation is not an agent on this computer, so its program can't act for it.");
		return [watchAgent, FOR_WATCH];
	};

	const label = () => pi.getSessionName() || "Untitled conversation";
	const database = () => store ??= new PartyStore(directory);
	const signal = () => { writeFileSync(join(directory, "changed"), randomUUID(), { mode: 0o600 }); };
	const operations = () => { database(); return lifecycle ??= new PartyOperations(directory); };
	const member = () => store?.member(session);
	const syncFlight = () => {
		if (!store || member()?.owner !== owner) return;
		for (const id of inFlight) if (!store.isDelivered(session, owner, id)) {
			revoked.add(id); inFlight.delete(id);
		}
	};
	/** Why Desk cannot reopen a closed conversation for a sender, or undefined when it can. */
	const resumeBlocker = (peer: Member): string | undefined => {
		if (peer.kind !== "session" || peer.cwd === "ChatGPT") return "Only conversations can be reopened.";
		const computer = peer.computer ?? "local";
		if (computer === "local") return operations().hostOnline() ? undefined : "Desk is not running on this computer.";
		if (!database().computerOnline(computer)) return "Its computer is offline.";
		return database().computerSupports(computer, "resume") ? undefined : "Its computer runs an older Desk that cannot reopen conversations.";
	};
	/** An agent as the agent tools show it; handles are worked out among every agent known (PartyStore.handles). */
	const publicAgent = (peer: Member, handles = database().handles()) => {
		const state = peer.heartbeat <= Date.now() - LEASE_MS ? "offline" : peer.state;
		const resumable = state === "offline" && !resumeBlocker(peer);
		// A managed child's parent owns its turns; messages arrive during the next one and never start it.
		const delivery = peer.kind === "child" ? { ...partyDelivery(peer, false, state), deliveryReason: "Another agent's helper: messages arrive during its next turn." }
			: resumable ? { delivery: "reopen on wake", wakeable: true, deliveryReason: "Closed. agent_send with wake reopens it and it starts on your message; with wake=false the message waits until it is next opened. agent_resume reopens it without a message." }
			: partyDelivery(peer, !!peer.delivery && state !== "offline", state);
		return {
			id: peer.session, handle: handles.get(peer.session) ?? peer.label, computer: peer.computer ?? null, label: peer.label, description: peer.description, cwd: peer.cwd,
			...(peer.group_name ? { group: peer.group_name } : {}),
			kind: peer.kind, self: peer.session === session, state, ...delivery, ...(state === "offline" ? { resumable } : {}),
		};
	};
	/** Reopen a closed conversation that a message woke, through Desk on its computer, waiting up to 45 seconds. */
	const reopen = async (peer: Member, signal?: AbortSignal): Promise<{ reopened: "yes" | "starting" } | { reopened: "no"; reason: string }> => {
		const blocker = resumeBlocker(peer);
		if (blocker) return { reopened: "no", reason: blocker };
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const request = operations().queue(database(), ...actor(), { kind: "resume", computer: peer.computer ?? "local", session: nativeId(peer.session) });
			const outcome = await Promise.race([operations().wait(request.id, signal).then(() => "yes" as const),
				new Promise<"starting">(resolve => { timer = setTimeout(() => resolve("starting"), 45_000); })]);
			return { reopened: outcome };
		} catch (error) { return { reopened: "no", reason: (error instanceof Error ? error.message : String(error)).replace(/ Receipt: \S+$/, "") }; }
		finally { clearTimeout(timer); }
	};
	/** Another agent's handbook: read from its history when it is on this computer, else asked of its computer's Desk. */
	const readHandbook = async (target: string, signal?: AbortSignal): Promise<string> => {
		const store = database(), peer = store.peer(session, target), name = store.handles().get(peer.session) ?? peer.label;
		const computer = peer.computer ?? "local";
		if (computer === "local") {
			const file = store.sessionFile(nativeId(peer.session));
			if (!file) throw Error(`${name}'s history is not on this computer.`);
			return await readHandbookFile(file) ?? `${name} has no handbook.`;
		}
		if (!store.computerOnline(computer)) throw Error(`${name}'s computer is offline.`);
		if (!store.computerSupports(computer, "handbook")) throw Error(`${name}'s computer runs an older Desk that cannot share handbooks.`);
		const request = operations().queue(store, ...actor(), { kind: "handbook", computer, session: nativeId(peer.session) });
		try { return (await operations().wait(request.id, signal)).result?.text ?? `${name} has no handbook.`; }
		catch (error) { throw Error((error instanceof Error ? error.message : String(error)).replace(/ Receipt: \S+$/, "")); }
	};
	/** What the handbook says this conversation is for, given to the directory once the conversation is registered. */
	let purpose: { text: string; earlier: readonly string[] } | undefined;
	const describe = () => {
		const self = purpose && member(), text = purpose?.text.slice(0, 1600);
		if (!self || self.owner !== owner || !text || self.description === text) return;
		if (self.description && !purpose!.earlier.some(item => item.slice(0, 1600) === self.description)) return;
		store!.profile(session, owner, text); signal();
	};
	// A managed child shares its conversation's process, and what it provided would stop working when it ends.
	if (!isManagedChild(pi)) provideHandbookPeers({ read: readHandbook, group: () => member()?.group_name ?? "",
		describe: (text, earlier) => { purpose = { text, earlier }; safely(describe); } });
	const publish = () => {
		const self = member();
		if (!self || self.owner !== owner || !store) { chat?.close(); remote?.close(); remote = undefined; source?.set(undefined); return; }
		syncFlight();
		chat?.refresh();
		remote?.refresh();
		const pending = store.pending(session, owner).length;
		if (!pending) { source?.set(undefined); signature = ""; return; }
		const status = `${pending} unread`;
		const detail = [...(!armed ? ["Messages wait for this conversation's next turn.", ""] : []),
			"/inbox opens message history."].join("\n");
		const next = JSON.stringify([status, detail]);
		if (next === signature) return;
		signature = next;
		source?.set({ label: "Messages", status, detail, tone: "warning", manage: { label: "Inbox", run: context => handleInbox("", context) } });
	};
	const pump = (starting = preparingPrompt) => {
		const self = member();
		if (stopped || pumping || !ctx || !store || self?.owner !== owner || getPresentation(pi)?.suspended) return;
		// Filesystem notifications can be lost. The periodic pump must reconcile
		// the same persisted delivery state used by the roster and host controls.
		if (!child) armed = !!self.delivery;
		if (!armed) return;
		// A managed child's driver owns its turns and usage accounting.
		if (child && ctx.isIdle() && !starting) return;
		// Do not start a competing turn during native auth/input preflight.
		// before_agent_start attaches these messages to the human turn instead.
		if (!starting && ctx.isIdle() && nativePromptPreparing(ctx.sessionManager)) return;
		pumping = true;
		try {
			syncFlight();
			// Messages that asked to wake it while it was closed start a turn now, as they would have had it been idle.
			const queued = store.pending(session, owner).filter(message => !inFlight.has(message.id));
			const pending = queued.slice(0, 8), handles = pending.length ? store.handles() : undefined;
			// Managed child starts are accounted by their owning driver.
			const wake = !starting && !child && ctx.isIdle() && pending.some(message => message.wake === 1);
			for (let index = 0; index < pending.length; index++) {
				const message = pending[index];
				inFlight.add(message.id);
				try {
					pi.sendMessage({
						customType: PARTY_MESSAGE, display: true,
						// The sender's handle is what agent_send takes to reply.
						content: `Message from ${safeWorkText(handles?.get(message.sender) ?? message.sender_label)}\n\n${message.text}${receivedFiles(message)}`,
						details: { messageId: message.id, sender: message.sender, kind: message.kind },
					}, {
						// Pi has not claimed the low-level run in before_agent_start.
						// Attach to that prompt instead of starting a competing run.
						deliverAs: "steer",
						triggerTurn: wake && index === pending.length - 1,
					});
				} catch (error) { inFlight.delete(message.id); throw error; }
			}
			publish();
		} finally { pumping = false; }
	};
	const safely = (run: () => void) => {
		try { run(); }
		catch (error) {
			if (stopped) return;
			source?.set({ label: "Messages", status: "! unavailable", detail: String(error), tone: "error" });
		}
	};
	const stopTransport = () => {
		watcher?.close(); watcher = undefined;
		if (timer) clearInterval(timer);
		timer = undefined;
	};
	const startTransport = () => {
		stopTransport();
		watcher = watch(directory, (_event, filename) => {
			if (["changed", "network-changed", "operations-changed"].includes(String(filename))) safely(() => {
				pump(); publish();
			});
		});
		watcher.on("error", () => { watcher?.close(); watcher = undefined; });
		watcher.unref();
		timer = setInterval(() => safely(() => {
			if (!store || !ctx) return;
			store.touch(session, owner, ctx.isIdle() ? "idle" : "working", label());
			pump(); publish();
		}), 10_000);
		timer.unref();
	};
	pi.on("session_start", (_event, context) => {
		// Received files are kept for 30 days.
		try {
			for (const entry of readdirSync(join(directory, "files"))) {
				const folder = join(directory, "files", entry);
				if (Date.now() - statSync(folder).mtimeMs > 30 * 86_400_000) rmSync(folder, { recursive: true, force: true });
			}
		} catch { /* No received files yet. */ }
		chat?.close();
		ctx = context; session = ctx.sessionManager.getSessionId();
		providePrimaryAgents(session, primary); stopped = false; armed = false; preparingPrompt = false; signature = "";
		source = ui.source("messages");
		// Desk's background processes (watch programs) are not agents: nothing may message them or start their turns.
		if (process.env.PI_DESK_BACKGROUND) return;
		registerAgent();
	});
	/**
	 * Registers this process as the conversation's agent. A process that was killed, as when the computer ran out of
	 * memory, keeps its registration until its lease lapses, and Desk restarts the conversation sooner than that; so
	 * while the registration is held, or the database busy, it is tried again every 10 seconds.
	 */
	const registerAgent = () => {
		clearTimeout(joining); joining = undefined;
		if (stopped || !ctx) return;
		safely(() => {
			try { database().register(session, owner, label(), ctx!.cwd, child ? "child" : "session", ctx!.sessionManager.getSessionFile()); }
			catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (message === REGISTRATION_HELD || /database is locked/i.test(message)) { joining = setTimeout(registerAgent, 10_000); joining.unref(); }
				throw error;
			}
			if (!child) { armed = true; database().setDelivery(session, owner, armed); }
			database().admit(session, owner, deliveredPartyIds(ctx!.sessionManager.getBranch()));
			describe();
			bindRemote();
			startTransport(); publish();
		});
	};
	pi.on("session_tree", (_event, context) => {
		chat?.close();
		// Pi navigates only while idle, so a message sent and not yet read was added to the branch left behind. It goes again
		// into this branch under the same id, so that id is not hidden from context as a withdrawn message's is. One this
		// branch already holds counts as delivered.
		inFlight.clear(); armed = false; preparingPrompt = false;
		if (store && member()?.owner === owner) {
			store.setDelivery(session, owner, false);
			store.admit(session, owner, deliveredPartyIds(context.sessionManager.getBranch()));
		}
		ctx = context; source = ui.source("messages"); signature = ""; publish();
		bindRemote(); publish();
	});
	pi.on("session_shutdown", () => {
		chat?.close();
		remote?.close(); remote = undefined;
		providePrimaryAgents(session, undefined);
		stopped = true; armed = false; preparingPrompt = false; stopTransport();
		clearTimeout(joining); joining = undefined;
		try { store?.release(session, owner); }
		finally { lifecycle?.close(); lifecycle = undefined; store?.close(); store = undefined; source?.dispose(); source = undefined; ctx = undefined; inFlight.clear(); }
	});
	pi.on("input", event => {
		if (event.source !== "extension" && store && member()?.owner === owner) {
			armed = true; store.setDelivery(session, owner, armed);
		}
	});
	pi.on("before_agent_start", () => {
		const self = member();
		if (self?.owner !== owner) return;
		preparingPrompt = true;
		armed = true; store!.setDelivery(session, owner, armed);
		pump(true);
	});
	pi.on("context", event => {
		syncFlight();
		const messages = event.messages.filter(message => message.role !== "custom" || !deliveredPartyIds([{ message }]).some(id => revoked.has(id)));
		if (!store || member()?.owner !== owner) return { messages };
		const ids = deliveredPartyIds(messages.map(message => ({ message })));
		store.admit(session, owner, ids);
		for (const id of ids) inFlight.delete(id);
		publish();
		return { messages };
	});
	const refresh = () => safely(() => {
			if (!store || !ctx || member()?.owner !== owner) return;
			if (ctx.isIdle()) {
				const delivered = deliveredPartyIds(ctx.sessionManager.getBranch());
				store.admit(session, owner, delivered);
				// A native asynchronous send failure has no synchronous rejection callback.
				// Retry only IDs absent from the settled branch, within the same delivery budget.
				inFlight.clear();
			}
			store.touch(session, owner, ctx.isIdle() ? "idle" : "working", label());
			publish();
	});
	pi.on("agent_start", () => { preparingPrompt = false; refresh(); });
	pi.on("agent_settled", () => { preparingPrompt = false; refresh(); });
	pi.on("session_info_changed", refresh);
	const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {}, structuredContent: JSON.parse(JSON.stringify(value)) });

	const sendMessage = (to: string, text: string, wake: boolean, files: MessageFile[] = []) => {
		const sent = database().send(...actor(), to, text, wake, files);
		signal(); publish();
		return sent;
	};
	/** Read files to send, relative to this conversation's folder. The recipient gets copies on its own computer. */
	const readFiles = (paths: string[], cwd: string, limit = MAX_MESSAGE_FILE_BYTES): MessageFile[] => {
		const full = [...new Set(paths.map(path => isAbsolute(path) ? path : resolve(cwd, path)))];
		if (full.length > MAX_MESSAGE_FILES) throw Error(`Send at most ${MAX_MESSAGE_FILES} files with one message.`);
		const names = sendNames(full);
		let total = 0;
		return full.map((path, index) => {
			let size: number;
			try { const info = statSync(path); if (!info.isFile()) throw Error(); size = info.size; }
			catch { throw Error(`${path} is not a file that can be read.`); }
			if ((total += size) > limit) throw Error(limit < MAX_MESSAGE_FILE_BYTES
				? `The recipient's computer runs an older Desk that takes at most ${limit / 1024 / 1024} MB of files per message. It updates itself; send fewer files until then.`
				: `Files are limited to ${limit / 1024 / 1024} MB per message; share larger ones another way, such as a shared drive.`);
			const data = readFileSync(path);
			return { name: names[index]!, size: data.length, sha256: createHash("sha256").update(data).digest("hex"), data: data.toString("base64") };
		});
	};
	/**
	 * Save a delivered message's files under the party folder on this computer and say where they are. They are
	 * written before the message is shown, so the paths it lists exist.
	 */
	const receivedFiles = (message: PartyMessage): string => {
		const files = database().messageFiles(message.id);
		if (!files.length) return "";
		const folder = join(directory, "files", message.id);
		try {
			mkdirSync(folder, { recursive: true });
			for (const file of files) writeFileSync(join(folder, file.name), Buffer.from(file.data, "base64"));
		} catch (error) { return `\n\nFiles were sent with this message but could not be saved: ${error instanceof Error ? error.message : String(error)}`; }
		const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
		return `\n\nFiles sent with this message, saved on this computer:\n${files.map(file => `- ${join(folder, file.name)} (${size(file.size)})`).join("\n")}`;
	};
	function bindRemote(): void {
		remote?.close(); remote = undefined;
		const presentation = getPresentation(pi);
		if (!presentation?.capabilities.includes("details")) return;
		remote = new PartyPresentation(presentation, {
			state: () => {
				const self = member();
				if (!self || self.owner !== owner) throw Error("Agent registration is unavailable.");
				return { self: publicAgent(self), pending: database().pending(session, owner).length, armed };
			},
			discover: (query, offline, offset) => {
				const found = database().discover(query, offline, offset), handles = database().handles();
				return { agents: found.agents.map(agent => publicAgent(agent, handles)), nextOffset: found.nextOffset };
			},
			history: query => database().history(session, owner, query),
			profile: description => { database().profile(session, owner, description); signal(); publish(); },
			send: sendMessage,
		});
	}
	const handleInbox = async (args: string, context: ExtensionContext) => {
		ctx = context;
		const value = args.trim();
		try {
			if (value) { context.ui.notify("Use /inbox on its own.", "warning"); return; }
			if (remote) { remote.open(); return; }
			if (context.mode !== "tui") { context.ui.notify("The inbox requires interactive TUI mode.", "warning"); return; }
			const self = member();
			if (!self || self.owner !== owner) throw Error("Agent registration is unavailable.");
			chat?.close();
			const history = database(), chatSession = session;
			let opened: PartyChat | undefined;
			try {
				await context.ui.custom<void>((tui, theme, _keys, done) => {
					opened = new PartyChat({ session: chatSession, theme,
						load: query => history.history(chatSession, owner, query),
						height: () => Math.max(1, Math.floor(tui.terminal.rows * 0.85)),
						requestRender: () => tui.requestRender(), done: () => done(),
					});
					chat = opened;
					return opened;
				}, { overlay: true, overlayOptions: { width: "92%", maxHeight: "85%", anchor: "center" } });
			} finally { opened?.dispose(); if (chat === opened) chat = undefined; }
		} catch (error) { context.ui.notify(String(error), "error"); }
	};
	pi.registerCommand("inbox", {
		description: "Open this conversation's agent messages",
		handler: handleInbox,
	});
	const receipt = (message: { id: string; recipient: string; wake: number }) => {
		const recipient = database().member(message.recipient)!;
		return { id: message.id, to: message.recipient, wakeRequested: message.wake === 1, recipient: publicAgent(recipient),
			...(recipient.state === "restarting" ? { note: "This agent is restarting onto a new Desk version. The message is kept and delivered when it is back, usually within a minute." }
				: recipient.state === "offline" ? { note: "This agent is not running. The message is kept and delivered when its conversation is next opened." } : {}) };
	};
	/** Desk conversations for the agent tools, which the subagent runtime defines (primary.ts). */
	const primary: PrimaryAgents = {
		async start(request, toolCallId, abort, context) {
			actor("start agents");
			if (!request.asked && !context.hasUI) throw Error("Starting an agent needs Jordan's approval in Pi's interface.");
			const approve = async (detail: string) => {
				if (request.asked) return true;
				const approved = await context.ui.confirm("Start agent", detail, { signal: abort });
				// confirm() reports a stopped turn and Jordan's refusal alike; the agent must not tell him he refused.
				if (abort?.aborted) throw Error("Starting the agent was cancelled: the turn stopped before Jordan answered.");
				return approved;
			};
			if (request.copy) {
				if (request.computer !== undefined || request.cwd !== undefined || request.model !== undefined || request.reasoning !== undefined)
					throw Error("A copy of this conversation starts here, in its folder, with its model; start a fresh one to choose those.");
				if (!context.sessionManager.getSessionFile()) throw Error("Save this native session before copying it.");
				partyForkPoint(context.sessionManager.getBranch(), toolCallId);
				if (!(await approve(`${request.name}\nDirectory: ${context.cwd}\nContext: a copy of this conversation, with its model and reasoning\n\n${request.task}`))) return DECLINED;
				const queued = operations().queue(database(), session, owner, { kind: "fork", label: request.name.slice(0, 120), task: request.task, cwd: context.cwd, call: toolCallId });
				const response = await operations().wait(queued.id, abort);
				return { ...response, agent: response.result!.session, parent: session };
			}
			const computer = request.computer === undefined ? undefined : database().resolveComputer(request.computer, hostname());
			if (computer && computer !== "local" && request.cwd === undefined) throw Error("Give cwd: the folder to work in on that computer.");
			const cwd = request.cwd ?? context.cwd;
			const setup = [request.model && `Model: ${request.model}`, request.reasoning && `Reasoning: ${request.reasoning}`].filter(Boolean).join(" · ");
			if (!(await approve(`${request.name}\nComputer: ${request.computer ?? "this one"}\nDirectory: ${cwd}${setup ? `\n${setup}` : ""}\n\n${request.task}`))) return DECLINED;
			const queued = operations().queue(database(), session, owner, { kind: "create", computer, cwd, label: request.name.slice(0, 120), task: request.task,
				...(request.model ? { model: request.model } : {}), ...(request.reasoning ? { reasoning: request.reasoning } : {}) });
			const response = await operations().wait(queued.id, abort), created = response.result!.session;
			const ignored = (request.model || request.reasoning) && !response.result!.model && !response.result!.reasoning;
			const agent = computer && computer !== "local" ? agentId(computer, created) : created;
			// It may not have registered yet; until it does, its name is the one asked for.
			return { ...response, agent, handle: database().handles().get(agent) ?? request.name.slice(0, 120),
				...(ignored ? { warning: "That computer's Desk is too old to choose a model or reasoning level. The agent started on its defaults; update Desk there to choose them." } : {}) };
		},
		async send(request, signal, context) {
			// Files reach another computer in parts; one whose Desk predates that takes them in the message, up to 8 MB.
			const remote = request.files?.length ? database().member(request.to)?.computer : undefined;
			const files = request.files?.length ? readFiles(request.files, context.cwd,
				remote && !database().computerSupports(remote, MESSAGE_PARTS) ? INLINE_FILE_BYTES : MAX_MESSAGE_FILE_BYTES) : [];
			const sent = sendMessage(request.to, request.message, request.wake, files);
			const recipient = database().member(sent.recipient)!;
			const closed = request.wake && recipient.heartbeat <= Date.now() - LEASE_MS && recipient.state !== "restarting";
			const reopened = closed ? await reopen(recipient, signal) : undefined;
			const note = !reopened ? {} : reopened.reopened === "yes" ? { note: "Its conversation was closed; Desk reopened it and it is starting on your message." }
				: reopened.reopened === "starting" ? { note: "Its conversation was closed; Desk is reopening it, which is taking longer than usual. It starts on your message once open." }
				: { note: `Its conversation is closed and could not be reopened: ${"reason" in reopened ? reopened.reason : ""} The message waits until it is next opened.` };
			return { queued: [{ ...receipt(sent), ...(reopened ? { reopened: reopened.reopened } : {}), ...note,
				...(files.length ? { files: files.map(file => ({ name: file.name, bytes: file.size })) } : {}) }] };
		},
		list(request) {
			const found = database().discover(request.query, request.offline, request.offset), handles = database().handles();
			rememberAgentLabels(found.agents);
			return { agents: found.agents.map(agent => publicAgent(agent, handles)), nextOffset: found.nextOffset ?? null,
				computers: [{ id: "local", name: hostname(), platform: process.platform, state: operations().hostOnline() ? "connected" : "offline" }, ...database().computers()] };
		},
		async resume(request, abort) {
			const peer = database().peer(actor()[0], request.agent), handle = database().handles().get(peer.session) ?? peer.label;
			if (peer.heartbeat > Date.now() - LEASE_MS || peer.state === "restarting") return { agent: peer.session, handle, reopened: "already open" };
			const outcome = await reopen(peer, abort);
			if (outcome.reopened === "no") throw Error(`${handle} could not be reopened: ${outcome.reason}`);
			return { agent: peer.session, handle, reopened: outcome.reopened, ...(outcome.reopened === "starting" ? { note: "Desk is still opening it." } : {}) };
		},
		async close(request, abort) {
			const acting = actor("close agents");
			// A name or handle names an agent this computer knows; an ID may name one it doesn't, such as one closed elsewhere.
			let id = request.agent;
			try { id = database().peer(session, request.agent).session; } catch (error) { if (!/^[0-9a-f-]{8,}(@[0-9a-f-]{36})?$/i.test(request.agent)) throw error; }
			const at = id.lastIndexOf("@"), computer = at > 0 ? id.slice(at + 1) : "local", target = at > 0 ? id.slice(0, at) : id;
			if (computer !== "local" && !database().computerSupports(computer, "close")) throw Error("That agent's computer is offline, or its Desk is too old to close agents; it updates itself.");
			const queued = operations().queue(database(), ...acting, { kind: "close", computer, session: target, ...(request.note ? { note: request.note } : {}),
				...(request.keep !== undefined ? { keep: request.keep } : {}) });
			const response = await operations().wait(queued.id, abort);
			return { ...response, closed: request.agent };
		},
	};
	// Rarely used tools are loaded with tool_search when needed rather than declared in every request.
	const AGENTS = { exposure: "deferred" as const, namespace: { name: "agents", description: "Move this conversation to another of Jordan's computers; put agents in groups." } };
	pi.registerTool({
		name: "agent_move", label: "Move to another computer", ...AGENTS,
		description: "When Jordan asks, move this conversation to another of his computers. Your turn ends; you continue there from note. Files stay here.",
		parameters: Type.Object({ computer: Type.String({ minLength: 1 }),
			cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Default: home folder." })),
			note: Type.String({ minLength: 1, description: "Your next turn starts from it." }) }),
		async execute(_id, params) {
			const acting = actor("move conversations");
			const computer = database().resolveComputer(params.computer, hostname());
			if (computer === "local") throw Error("You are already on this computer.");
			if (database().computerOnline(computer) && !database().computerSupports(computer, "move")) throw Error("That computer's Desk is too old to take a moving agent.");
			operations().queue(database(), ...acting, { kind: "move", computer, ...(params.cwd ? { cwd: params.cwd } : {}), task: params.note });
			// The move waits for this turn to end: stopping now lets it go at once.
			return { ...result({ moving: true, computer, cwd: params.cwd ?? "its home folder",
				next: "This conversation stops here now and continues there from your note. If the move fails, you are told here." }), terminate: true };
		},
	});
	pi.registerTool({
		name: "agent_group", label: "Group agents", ...AGENTS,
		description: "Join one of the user's groups of conversations, or with an empty group leave the one you are in, as your own work fits. A group has a button in Desk's sidebar "
			+ "that lists only its agents, whichever computers they run on; they share a handbook, and an agent that one of them starts joins it. "
			+ "Move other agents, or make a new group, only when Jordan asks.",
		parameters: Type.Object({ group: Type.String({ description: "The group's name, such as Tax, or empty for none." }),
			asked: Type.Optional(Type.Boolean({ description: "Jordan asked for this change himself: agents then leave it as he wanted it." })),
			agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 50, description: "Names or IDs from agent_list. Default: you." })) }),
		async execute(_id, params, abort) {
			const acting = actor("change groups"), store = database(), agentDir = getAgentDir(), asked = params.asked === true;
			let group = groupName(params.group);
			if (group && !asked && !findGroup(agentDir, group)) {
				const names = groupNames(agentDir);
				throw Error("There is no group " + JSON.stringify(group) + ". " + (names.length ? "The user's groups: " + names.join(", ") + "." : "The user has made none.") + " Only he makes new ones.");
			}
			const peers = params.agents?.map(name => name === session ? store.member(session)! : store.peer(session, name)) ?? [store.member(session)!];
			if (!asked && peers.some(peer => peer.session !== session)) throw Error("Other agents join and leave groups themselves. Move them only when Jordan asks, with asked: true.");
			if (group) group = createGroup(agentDir, group);
			const handles = store.handles(), done: string[] = [], failed: string[] = [];
			await Promise.all(peers.map(async peer => {
				const computer = peer.computer ?? "local", name = handles.get(peer.session) ?? peer.label;
				try {
					if (computer !== "local" && !store.computerOnline(computer)) throw Error("its computer is offline.");
					if (computer !== "local" && !store.computerSupports(computer, "group")) throw Error("its computer's Desk is too old for groups; it updates itself.");
					await operations().wait(operations().queue(store, ...acting, { kind: "group", computer, session: nativeId(peer.session), group, asked }).id, abort);
					done.push(name);
				} catch (error) { failed.push(`${name}: ${(error instanceof Error ? error.message : String(error)).replace(/ Receipt: \S+$/, "")}`); }
			}));
			if (!done.length) throw Error(failed.join(" "));
			return result({ group: group || null, agents: done, ...(failed.length ? { failed } : {}),
				...(group ? { handbook: groupHandbookFile(getAgentDir(), group), handbookText: readGroupHandbook(getAgentDir(), group) || "(empty)" } : {}) });
		},
	});
	pi.registerTool({
		name: "email", label: "Email Jordan",
		description: "Email Jordan at his own Gmail address: the results of a scheduled or repeated job that he wants by email, or what he asks you to email him. "
			+ "Write the body in Markdown (headings, lists, links, bold, code). Desk turns it into the email, says which agent sent it, and sends it from one of his computers "
			+ "that has Gmail. It goes only to him. After an error that says delivery is unconfirmed, check Gmail's Sent rather than sending again.",
		parameters: Type.Object({ subject: Type.String({ minLength: 1, maxLength: 120 }), body: Type.String({ minLength: 1, maxLength: 1_000_000, description: "Markdown." }) }),
		async execute(_id, params, abort) {
			const acting = actor(), store = database();
			// Gmail on this computer, else the first by name of the others that can send: a laptop without it sends through the server.
			const computer = gmailServer(getAgentDir()) && operations().hostOnline() ? "local" : store.computers()
				.filter(item => item.state === "connected" && store.computerSupports(item.id, EMAIL)).sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id))[0]?.id;
			if (!computer) throw Error("None of Jordan's computers that can send email is online: that needs Desk running where Pi has the Gmail connection.");
			const request = operations().queue(store, ...acting, { kind: "email", computer, subject: params.subject.replace(/\s+/g, " ").trim(), body: params.body });
			try { return result(JSON.parse((await operations().wait(request.id, abort)).result?.text ?? "{}")); }
			catch (error) { throw Error((error instanceof Error ? error.message : String(error)).replace(/ Receipt: \S+$/, "")); }
		},
	});
	pi.registerMessageRenderer(PARTY_MESSAGE, renderPartyNotice);
}
