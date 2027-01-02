import { existsSync, realpathSync, rmSync } from "node:fs";
import { groupName } from "../../../pi-agents/groups.ts";
import { isControl } from "../shared/controls.ts";
import type { InputSubmission } from "../shared/inputs.ts";
import type { WorkerCommand } from "../shared/protocol.ts";
import type { ApiRequest, ApiResponse } from "../shared/relay-protocol.ts";
import { commandFrom, string, workerCommandFrom } from "./commands.ts";
import { chooseConversation, reply, sameFile, type HostCore, type ManagedSession } from "./host-core.ts";
import type { SavedSessionIndex } from "./saved-sessions.ts";
import { interruptedControls } from "./session-files.ts";
import { REMOVED } from "./watches.ts";
import { StaleGeneration } from "./worker-errors.ts";
import { ClosedHistory } from "./closed-history.ts";
import { stopUnresponsiveWorker, workerDirectory } from "./worker-registry.ts";
import { answerAttachments } from "./attachments.ts";

/** Histories of conversations that are not running, or whose process does not answer, read from their files. */
const closedHistory = new ClosedHistory();
/** How long a conversation's process may leave a read of its messages unanswered before they are read from its file. */
const READ_WAIT_MS = 5000;

/** The user wrote in it just now, which its file tells only once the agent has the message (session-files.ts countWritten). */
const wrote = (managed: ManagedSession): void => { managed.view = { ...managed.view, written: { messages: 0, bytes: 0, ...managed.view.written, last: Date.now() } }; };

/** Closes a conversation that has no process: kept in the sidebar, or removed from it, which ends its watches. */
export function closeStopped(core: HostCore, managed: ManagedSession, keep: boolean): void {
	const { view } = managed;
	core.inputs.interrupt(view.key, "The conversation closed");
	// Removing a conversation from the sidebar cancels Desk's reopening it for a watch. Deleting its wake files tells
	// what writes them, which goes on while it sleeps, to stop (pi-ui UiView.wakeFiles).
	if (!keep) for (const file of view.asleep?.files ?? []) rmSync(file.path, { force: true });
	if (!keep) core.endWatches(view.agentId ?? view.snapshot?.id, REMOVED);
	managed.view = { ...managed.view, state: "closed", interrupted: false, error: undefined, kept: keep || undefined,
		...(keep ? {} : { wakes: undefined, watching: undefined, watchEvery: undefined, asleep: undefined, waiting: undefined, questions: undefined, signIn: undefined }),
		controls: interruptedControls(view.controls), snapshot: undefined, ui: undefined, inputs: core.inputs.pending(view.key) };
	core.emit({ type: "session", session: managed.view });
}

/**
 * The API for conversations: starting and resuming them, messages and uploads, restart, close and pin, their native
 * commands and reads (history, assets, artifacts, files), and searching saved conversations to resume.
 * Undefined when the request is for another route.
 */
export async function sessionRoute(core: HostCore, saved: () => SavedSessionIndex, url: URL, request: ApiRequest,
	data: Record<string, unknown>): Promise<ApiResponse | undefined> {
	if (url.pathname === "/api/sessions" && request.method === "POST") {
		// Validate everything first: a rejected request must not leave a conversation behind.
		const model = data.model === undefined ? undefined : string(data.model, 300), reasoning = data.reasoning === undefined ? undefined : string(data.reasoning, 20);
		const name = data.name === undefined ? undefined : string(data.name, 300).trim();
		const group = data.group === undefined ? "" : groupName(string(data.group, 200));
		const key = core.createSession(string(data.cwd, 4000) || core.options.cwd);
		const managed = core.sessions.get(key);
		if (managed && group) core.setGroup(managed, group, true);
		if (managed && (model || reasoning || name)) managed.setup = { ...(model ? { model } : {}), ...(reasoning ? { reasoning } : {}), ...(name ? { name } : {}) };
		return reply({ key }, 202);
	}
	if (url.pathname === "/api/resume" && request.method === "POST") {
		const file = realpathSync(string(data.file, 4000));
		const old = chooseConversation([...core.sessions.values()].filter(item => sameFile(item.view.snapshot?.file ?? item.view.file, file)));
		return reply({ key: core.createSession(core.options.cwd, file, old, data.takeover === true) }, 202);
	}
	// Jordan's message from elsewhere in Desk, such as stories from Home's page: a sleeping conversation opens for it.
	const messageRoute = /^\/api\/sessions\/([a-f0-9-]+)\/message$/.exec(url.pathname);
	if (messageRoute && request.method === "POST") {
		let managed = core.sessions.get(messageRoute[1]!);
		if (!managed) return reply({ error: "This conversation is no longer in Desk." }, 404);
		const id = string(data.id, 36), text = string(data.text, 32_000), key = managed.view.key;
		if (!/^[a-f0-9-]{36}$/.test(id) || !text.trim()) throw Error("Enter a message.");
		if (!managed.worker) core.createSession(managed.view.cwd, managed.view.snapshot?.file ?? managed.view.file, managed);
		managed = await core.waitForSession(key);
		core.inputs.admit(key, { id, activation: managed.view.activation!, generation: managed.worker!.generation, command: { kind: "prompt", text, behavior: "followUp" } });
		wrote(managed); core.inputEvent(managed); core.drainInputs(managed);
		return reply({ key }, 202);
	}
	const inputRoute = /^\/api\/sessions\/([a-f0-9-]+)\/(inputs|uploads|restart)(?:\/([a-f0-9-]+)(?:\/(cancel|dismiss))?)?$/.exec(url.pathname);
	if (inputRoute) {
		const key = inputRoute[1]!, managed = core.sessions.get(key);
		if (!managed) return reply({ error: "Unknown session." }, 404);
		const id = inputRoute[3];
		if (inputRoute[2] === "inputs" && id) {
			if (request.method === "GET" && !inputRoute[4]) return reply(core.inputs.read(key, id));
			if (request.method === "POST" && inputRoute[4]) {
				const result = inputRoute[4] === "cancel" ? core.inputs.cancel(key, id) : core.inputs.dismiss(key, id);
				core.inputEvent(managed);
				return reply({ result: result ?? null });
			}
		} else if (!id && request.method === "POST") {
			if (inputRoute[2] === "restart") {
				// The user chose to stop a process that holds this conversation and leaves reads unanswered.
				if (managed.worker && data.stop === true && managed.view.unanswered !== undefined) return reply({ key: await core.stopUnanswered(managed) }, 202);
				if (managed.worker && data.replace === true) return reply({ key: await core.replaceWorker(managed) }, 202);
				if (managed.worker && (managed.view.state === "starting" || managed.view.state === "ready")) return reply({ key });
				if (managed.worker) throw new Error("Wait for this session worker to stop before restarting it.");
				// The user chose to stop an earlier process that holds this conversation without answering.
				if (data.stop === true) {
					if (managed.view.state !== "failed") throw new Error("Only a conversation that could not open can have its earlier process stopped.");
					await stopUnresponsiveWorker(workerDirectory(core.directory, key));
					if (managed.worker) throw new Error("This conversation is opening already.");
				}
				// A sleeping conversation's model can be changed: it opens, takes the choice once ready, and sleeps again.
				const setup = data.setup && typeof data.setup === "object" ? data.setup as Record<string, unknown> : undefined;
				const choice = setup ? { ...(setup.model !== undefined ? { model: string(setup.model, 300) } : {}),
					...(setup.reasoning !== undefined ? { reasoning: string(setup.reasoning, 20) } : {}) } : undefined;
				const started = core.createSession(managed.view.cwd, managed.view.file, managed, data.takeover === true);
				const opened = core.sessions.get(started);
				if (opened && choice) opened.setup = choice;
				if (opened && data.sleep === true) opened.sleepWhenIdle = true;
				return reply({ key: started }, 202);
			}
			const command = commandFrom(data.command);
			const activation = string(data.activation, 100);
			const generation = data.generation === undefined ? undefined : string(data.generation, 100);
			let input: InputSubmission | undefined;
			if (inputRoute[2] === "inputs") {
				if (command.kind !== "prompt") throw new Error("Expected a message.");
				const id = string(data.id, 100);
				if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid message receipt.");
				input = { id, activation, generation, command };
				const previous = core.inputs.existing(key, input);
				if (previous) return reply({ accepted: true, input: previous });
			}
			if (core.closing || !managed.worker || managed.view.state === "closed" || managed.view.state === "failed")
				throw new Error("Start or resume this conversation before sending.");
			if (activation !== managed.view.activation) throw new StaleGeneration();
			if (inputRoute[2] === "uploads") {
				switch (command.kind) {
					case "upload_begin": case "upload_chunk": case "upload_finish": case "upload_discard":
						return reply({ result: core.attachments(key).command(command) ?? null });
					default: throw new Error("Expected an upload command.");
				}
			}
			if (managed.view.controls?.some(control => control.state === "running")) throw new Error("Wait for the current operation before sending.");
			if (generation !== undefined ? generation !== managed.view.ui?.generation
				: managed.initialized && managed.initialGeneration !== managed.view.ui?.generation) throw new StaleGeneration();
			if (!input!.command.text.trim() && !input!.command.attachments?.length) throw new Error("Enter a message or attach a file.");
			core.attachments(key).check(input!.command.attachments ?? []);
			if (input!.command.behavior === "now" && !managed.worker.runtime?.sendNow) throw new Error("This worker does not support Send now. Restart this conversation when idle to enable it.");
			const accepted = core.inputs.admit(key, input!);
			// The user is here: a conversation Desk woke for a watch doesn't go back to sleep as soon as it is done.
			managed.sleepWhenIdle = undefined;
			wrote(managed); core.inputEvent(managed);
			core.drainInputs(managed);
			return reply({ accepted: true, input: accepted }, 202);
		}
		return reply({ error: "Unknown input operation." }, 404);
	}
	const control = /^\/api\/sessions\/([a-f0-9-]+)\/(close|metadata|seen|typing|inbox)$/.exec(url.pathname);
	if (control && request.method === "POST") {
		const managed = core.sessions.get(control[1]!);
		if (!managed) throw new Error("Unknown session.");
		if (control[2] === "close") {
			if (string(data.activation, 100) !== managed.view.activation) throw new StaleGeneration();
			if (!managed.worker) {
				closeStopped(core, managed, data.keep === true);
				core.persist(true);
				return reply({ accepted: true });
			}
			managed.keepOnClose = data.keep === true;
			const result = await managed.worker.submitControl({ kind: "close", ...(data.keep === true ? { keep: true } : {}) }, managed.worker.generation, string(data.id, 100));
			// Removed from the sidebar, it has nothing for its watches to wake; kept, they go on and reopen it.
			if (data.keep !== true) core.endWatches(managed.view.agentId ?? managed.view.snapshot?.id, REMOVED);
			if (result.control.state === "running") {
				core.inputs.interrupt(managed.view.key, "The conversation is closing");
				core.inputEvent(managed);
			}
			return reply(result, 202);
		} else if (control[2] === "typing") {
			managed.typed = Date.now();
			return reply({});
		} else if (control[2] === "seen") {
			// Someone looked at it, here or on another device; its finished mark clears everywhere.
			managed.view = { ...managed.view, seen: Date.now() };
		} else if (control[2] === "inbox") {
			// Done with it, or put off until a time; each takes the other back. They change only the inbox: the conversation stays open and its watches go on.
			const at = Date.now(), until = data.snooze === undefined ? 0 : Number(data.snooze);
			if (!Number.isFinite(until) || data.done !== undefined && typeof data.done !== "boolean") throw new Error("Invalid inbox change.");
			managed.view = { ...managed.view, done: data.done === true ? at : undefined, snoozed: until > at ? { until, at } : undefined };
		} else {
			if (managed.worker && data.generation !== managed.view.ui?.generation) throw new StaleGeneration();
			if (data.group !== undefined) core.setGroup(managed, groupName(string(data.group, 200)), true);
			if (data.pinned !== undefined) managed.view = { ...managed.view, pinned: data.pinned === true };
		}
		core.persist(true);
		core.emit({ type: "session", session: managed.view });
		return reply({});
	}
	const route = /^\/api\/sessions\/([a-f0-9-]+)\/(command|history|assets\/([a-f0-9]{64})|artifacts\/(sha256-[a-f0-9]{64})|files\/([a-f0-9]{64})(?:\/(text|chunk|open|reveal|pages|state))?)$/.exec(url.pathname);
	if (route) {
		const managed = core.sessions.get(route[1]!);
		if (!managed) return reply({ error: "Unknown session." }, 404);
		// An answer to a question Desk keeps while the conversation has no process, or is starting one, needs neither.
		if (route[2] === "command" && request.method === "POST" && (data.command as { kind?: unknown } | undefined)?.kind === "answer") {
			const command = workerCommandFrom(data.command) as Extract<WorkerCommand, { kind: "answer" }>;
			const files = answerAttachments(command.answer);
			// Uploads go to a running conversation's process, which a kept question doesn't have.
			if (files.length && managed.view.questions?.some(item => item.id === command.id)) throw new Error("Attach files once the conversation is open again.");
			if (core.answerKept(managed, command.id, command.answer)) return reply({ result: null });
			if (files.length) {
				if (!managed.worker?.runtime?.answerFiles) throw new Error("Restart this conversation to attach files to answers.");
				// Kept as a sent message's files are: the answer names their paths.
				core.attachments(managed.view.key).retain(files);
			}
		}
		// A conversation that is not running can still be read: its messages, and the images in them, come from its file.
		if ((!managed.worker || managed.view.state === "closed" || managed.view.state === "failed") && managed.view.file && request.method === "GET"
			&& (route[2] === "history" && !url.searchParams.has("source") || route[3])) {
			if (route[3]) return { status: 200, body: null, asset: closedHistory.asset(managed.view.file, route[3]) };
			return reply(await closedHistory.history(managed.view.file, managed.view.leaf ?? undefined, managed.view.cwd, {
				before: url.searchParams.get("before") ?? undefined, after: url.searchParams.get("after") ?? undefined, from: url.searchParams.get("from") ?? undefined }));
		}
		if (!managed.worker || managed.view.state === "closed" || managed.view.state === "failed") throw new Error("Resume this conversation before using its controls.");
		const origin = { message: url.searchParams.get("message"), source: url.searchParams.get("source") ?? undefined };
		if (route[2] === "command" && request.method === "POST") {
			const command = workerCommandFrom(data.command);
			if (["asset", "artifact", "file", "history", "snapshot", "prompt"].includes(command.kind)) throw new Error("Use the corresponding session endpoint.");
			if (isControl(command)) {
				if (command.kind === "queue_now" && !managed.worker.runtime?.queueTargets) throw new Error("Restart this conversation to use Send now on waiting messages.");
				if (command.kind !== "abort" && command.kind !== "queue_now" && core.inputs.pending(managed.view.key).some(input => input.state === "queued" || input.state === "sending"))
					throw new Error("Cancel or finish pending messages before changing this session.");
				return reply({ result: await managed.worker.submitControl(command, string(data.generation, 100), string(data.id, 100)) }, 202);
			}
			if ((command.kind === "queue_read" || command.kind === "queue_edit") && !managed.worker.runtime?.queueEdit) throw new Error("Restart this conversation to edit waiting messages.");
			if (command.kind === "learn" && !managed.worker.runtime?.learn) throw new Error("Restart this conversation to use learn mode.");
			if (command.kind === "queue_cancel" && !managed.worker.runtime?.queueTargets) throw new Error("Restart this conversation to cancel waiting messages.");
			const result = await managed.worker.command(command, string(data.generation, 100), string(data.id, 100));
			return reply({ result: result ?? null });
		}
		if (route[2] === "history" && request.method === "GET") {
			const worker = managed.worker, asked = Date.now(), key = managed.view.key;
			const answer = worker.command(workerCommandFrom({ kind: "history",
				before: url.searchParams.has("before") ? string(url.searchParams.get("before"), 100) : undefined,
				after: url.searchParams.get("after") ?? undefined, from: url.searchParams.get("from") ?? undefined,
				source: url.searchParams.has("source") ? string(url.searchParams.get("source"), 100) : undefined }));
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settled = answer.then(() => true, () => true);
			const waited = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), READ_WAIT_MS); });
			if (await Promise.race([settled, waited])) { clearTimeout(timer); return reply(await answer); }
			// A process busy with something long, or stuck, answers nothing: the conversation says so until it does, and
			// shows what its file holds meanwhile. The page is given the process's generation, which the app expects.
			core.unanswered(key, worker, asked);
			void settled.then(() => core.answered(key, worker));
			if (!managed.view.file || url.searchParams.has("source")) return reply(await answer);
			// Pi writes the file with the first reply: before that there is nothing saved to show.
			if (!existsSync(managed.view.file)) return reply({ messages: [], revision: 0, generation: managed.view.ui?.generation ?? "" });
			return reply({ ...await closedHistory.history(managed.view.file, managed.view.leaf ?? undefined, managed.view.cwd, {
				before: url.searchParams.get("before") ?? undefined, after: url.searchParams.get("after") ?? undefined, from: url.searchParams.get("from") ?? undefined }),
				generation: managed.view.ui?.generation ?? "" });
		}
		if (route[3] && request.method === "GET") {
			const asset = await managed.worker.command(workerCommandFrom({ kind: "asset", id: route[3], origin })) as { mimeType: string; base64: string };
			return { status: 200, body: null, asset };
		}
		if (route[4] && request.method === "GET") {
			return reply(await managed.worker.command(workerCommandFrom({ kind: "artifact", id: route[4], origin,
				offset: url.searchParams.has("offset") ? Number(url.searchParams.get("offset")) : 0,
				query: url.searchParams.has("query") ? url.searchParams.get("query") : undefined })));
		}
		if (route[5] && ["open", "reveal"].includes(route[6] ?? "") && request.method === "POST") {
			return reply(await managed.worker.command(workerCommandFrom({ kind: "file", id: route[5], origin, operation: route[6], version: data.version }),
				undefined, string(data.id, 100)));
		}
		if (route[5] && route[6] === "state" && request.method === "POST") {
			return reply(await managed.worker.command(workerCommandFrom({ kind: "file", id: route[5], origin, operation: "save", changes: data.changes, sent: data.sent })));
		}
		if (route[5] && !["open", "reveal"].includes(route[6] ?? "") && request.method === "GET") {
			return reply(await managed.worker.command(workerCommandFrom({ kind: "file", id: route[5], origin, operation: route[6] ?? "info",
				version: url.searchParams.get("version"),
				offset: url.searchParams.has("offset") ? Number(url.searchParams.get("offset")) : undefined,
				line: url.searchParams.has("line") ? Number(url.searchParams.get("line")) : undefined })));
		}
	}
	if (url.pathname === "/api/history" && request.method === "GET") {
		return reply(await saved().page({
			query: url.searchParams.get("query") ?? "",
			offset: url.searchParams.has("offset") ? Number(url.searchParams.get("offset")) : 0,
			revision: url.searchParams.get("revision") ?? undefined,
			refresh: url.searchParams.get("refresh") === "1",
			cwd: url.searchParams.get("cwd") ?? undefined,
			scan: url.searchParams.get("scan") ?? undefined,
			named: url.searchParams.get("named") === "1",
			reader: url.searchParams.get("reader") ?? undefined,
		}));
	}
	if (url.pathname === "/api/history/cancel" && request.method === "POST") {
		saved().cancel(string(request.body?.scan, 100), string(request.body?.reader, 100));
		return reply({});
	}
	return undefined;
}
