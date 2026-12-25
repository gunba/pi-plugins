import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { agentId, type PartyOperation } from "../../../pi-agents/network.ts";
import type { ConversationCopy } from "../shared/protocol.ts";
import type { HostCore, ManagedSession } from "./host-core.ts";
import { homeFolder } from "./local-path.ts";
import type { Parties } from "./parties.ts";
import type { PartyNetwork } from "./party-network.ts";
import { configuredSessionDirectory } from "./session-directories.ts";
import { COPIES, HOLD, placeMoved, placeRecovered, sessionFolder, type Conversation, type Move, type Teleport } from "./teleport.ts";
import { CLOSED, MOVED } from "./watches.ts";

interface MoveHost {
	teleport(): Teleport | undefined;
	parties(): Parties | undefined;
	network(): PartyNetwork | undefined;
	/** This computer's device id in the workspace, once it is signed in. */
	self(): string | undefined;
	/** Whether an agent's request to move itself is in progress. */
	moving(session: string): boolean | undefined;
}

/**
 * Moving conversations between computers, and this computer's side of conversation copies (teleport.ts): which of
 * its conversations are copied, the copies kept here, and stopping a conversation here when it moves away.
 */
export class ConversationMoves {
	private readonly core: HostCore;
	private readonly host: MoveHost;
	constructor(core: HostCore, host: MoveHost) { this.core = core; this.host = host; }

	/** Kept copies for the app: those open on their computer when it was last seen come first, and say so. */
	keptCopies(): ConversationCopy[] {
		const open = new Map<string, Set<string>>();
		const isOpen = (copy: ConversationCopy) => {
			let sessions = open.get(copy.computer);
			if (!sessions) open.set(copy.computer, sessions = new Set(this.host.parties()?.store.openSessions(copy.computer) ?? []));
			return sessions.has(copy.session);
		};
		return this.host.teleport()!.copies().filter(copy => !copy.moved).map(copy => isOpen(copy) ? { ...copy, open: true } : copy)
			.sort((a, b) => Number(!!b.open) - Number(!!a.open) || b.updated - a.updated).slice(0, 200);
	}

	/** This computer's conversations that are copied to the computers that keep copies. */
	copyable(): Conversation[] {
		const seen = new Set<string>();
		return [...this.core.sessions.values()].flatMap(entry => {
			const session = entry.view.agentId ?? entry.view.snapshot?.id;
			if (!session || seen.has(session)) return [];
			seen.add(session);
			const managed = this.conversation(session)!, file = managed.view.snapshot?.file ?? managed.view.file;
			const title = managed.view.snapshot?.name ?? managed.view.name ?? managed.view.snapshot?.title ?? managed.view.title;
			return session && file ? [{ session, file, cwd: managed.view.cwd, ...(title ? { title } : {}) }] : [];
		});
	}

	/**
	 * This computer's entries for a conversation, the current one first. One that went to another computer and came back
	 * has older entries here too (the file it left from, an earlier return): they must not be moved or copied.
	 */
	conversations(session: string): ManagedSession[] {
		const teleport = this.host.teleport();
		const current = (managed: ManagedSession) => Number(!managed.view.moved && !teleport?.superseded(session, managed.view.snapshot?.file ?? managed.view.file ?? ""));
		return [...this.core.sessions.values()].filter(managed => (managed.view.agentId ?? managed.view.snapshot?.id) === session)
			.sort((a, b) => current(b) - current(a) || Number(!!b.worker) - Number(!!a.worker) || (b.view.created ?? 0) - (a.view.created ?? 0));
	}

	conversation(session: string): ManagedSession | undefined { return this.conversations(session)[0]; }

	/**
	 * Stops a conversation here: for good when it moved, or is moving, to another computer. Kept, it closes as Desk's
	 * "Close until needed" does: it stays in the sidebar and its watches go on, reopening it.
	 */
	async stop(managed: ManagedSession, moved?: Move, keep = false, ended = moved ? MOVED : CLOSED): Promise<void> {
		const worker = managed.worker;
		if (worker) {
			managed.keepOnClose = keep;
			await worker.submitControl({ kind: "close", ...(keep ? { keep: true } : {}) }, worker.generation, randomUUID());
			for (let wait = 0; wait < 600 && managed.worker === worker; wait++) await new Promise(resolve => setTimeout(resolve, 100));
			if (managed.worker === worker) throw new Error("The conversation did not stop in time.");
		}
		if (keep && (managed.worker || managed.view.state !== "closed" || managed.view.interrupted))
			throw new Error("Desk could not confirm that the conversation stopped.");
		if (!keep) this.core.endWatches(managed.view.agentId ?? managed.view.snapshot?.id, ended);
		managed.view = keep ? { ...managed.view, state: "closed", kept: true }
			: { ...managed.view, state: "closed", kept: undefined, wakes: undefined, watching: undefined, watchEvery: undefined, asleep: undefined, waiting: undefined, questions: undefined,
				signIn: undefined, ...(moved ? { moved } : {}) };
		this.core.persist(true); this.core.emit({ type: "session", session: managed.view });
	}

	/** Another computer took this conversation over: stop it here. */
	async retire(session: string, move: Move): Promise<void> {
		for (const managed of this.conversations(session))
			await this.stop(managed, move).catch(error => console.error(`A moved conversation could not be stopped here: ${error instanceof Error ? error.message : String(error)}`));
	}

	/**
	 * Gives a conversation up for a move: stopped here, its file handed over. Refused for Home, and while it is working or
	 * asking. Its watches go on until the other computer has it (retire): a move that fails after this leaves it closed
	 * here with its watches set, as "Close until needed" does.
	 */
	async release(session: string): Promise<{ file: string; cwd: string; title?: string }> {
		const managed = this.conversation(session), file = managed && (managed.view.snapshot?.file ?? managed.view.file);
		if (!managed || !file || managed.view.moved || this.host.teleport()?.movedAway(session)) throw new Error("That conversation is not on this computer.");
		// Home's page, jobs and watches belong to the workspace server.
		if (managed.view.home) throw new Error("Home stays on the workspace server. To work on another computer, send a message to a conversation there, or start one there.");
		const busy = () => ["running", "waiting"].includes(managed.view.snapshot?.activity ?? "");
		// An agent moving itself asked during its turn, which that call ends: give the turn time to finish.
		for (let wait = 0; busy() && wait < 600 && this.host.moving(session); wait++) await new Promise(resolve => setTimeout(resolve, 100));
		if (busy()) throw new Error("It is working on its computer: let it finish, or stop it, then move it.");
		const title = managed.view.snapshot?.name ?? managed.view.name ?? managed.view.snapshot?.title ?? managed.view.title;
		await this.stop(managed, undefined, true);
		return { file, cwd: managed.view.cwd, ...(title ? { title } : {}) };
	}

	/** An agent's move to another computer did not happen: it is told, or, if it was already stopped, its conversation says so. */
	async failed(request: PartyOperation, computer: string, error: string): Promise<void> {
		if (this.host.teleport()?.movedAway(request.sender)) return;
		const managed = this.conversation(request.sender);
		if (!managed) return;
		const name = this.host.network()?.computers().find(item => item.id === computer)?.name ?? "the other computer";
		const text = `Your move to ${name} did not happen: ${error} You are still on ${hostname()} (${managed.view.snapshot?.cwd ?? managed.view.cwd}). Tell Jordan.`;
		if (managed.worker && managed.view.state === "ready") {
			try { await managed.worker.command({ kind: "continue", text }); return; } catch { /* An older worker: shown on the conversation instead. */ }
		}
		managed.view = { ...managed.view, kept: managed.view.state === "closed" || managed.view.kept, error: `Move to ${name} failed: ${error}` };
		this.core.persist(true); this.core.emit({ type: "session", session: managed.view });
	}

	/** Opens a conversation that came from another computer, in the group it was in there. */
	private arrived(source: string, session: string, folder: string, file: string): string {
		const group = this.host.parties()?.store.member(agentId(source, session))?.group_name;
		const key = this.core.createSession(folder, file), managed = group ? this.core.sessions.get(key) : undefined;
		if (managed && !managed.view.group) this.core.setGroup(managed, group!);
		return key;
	}

	private destination(source: string, cwd: string) {
		const teleport = this.host.teleport(), network = this.host.network(), self = this.host.self();
		if (!teleport || !network || !self) throw new Error("Moving a conversation needs your workspace.");
		if (source === self) throw new Error("This conversation is already on this computer.");
		let folder: string;
		try { folder = realpathSync(homeFolder(cwd)); if (!statSync(folder).isDirectory()) throw new Error(); } catch { throw new Error(`${cwd} is not a folder on this computer.`); }
		const { agentDir, sessionDir } = this.core.options;
		const directory = sessionFolder(agentDir, folder, configuredSessionDirectory(folder, agentDir, sessionDir));
		return { teleport, network, self, folder, directory };
	}

	/** Recovery never requests a release and never publishes a move. The original may still be running. */
	async recover(source: string, session: string, holder: string, cwd: string): Promise<{ key: string }> {
		const { teleport, network, self, folder, directory } = this.destination(source, cwd);
		if (holder === source) throw new Error("Choose a computer that keeps a copy.");
		const peer = network.computers().find(item => item.id === holder && item.online && item.operations.includes(HOLD));
		const fetched = holder === self ? teleport.copyLocal(source, session)
			: peer && await teleport.fetch(packet => network.send(holder, packet), source, session, false);
		if (!fetched) throw new Error("That copy is no longer available.");
		const file = await placeRecovered(fetched.file, directory, folder, session);
		return { key: this.arrived(source, session, folder, file) };
	}

	/** Only the computer running the conversation can release its identity. */
	async move(source: string, session: string, cwd: string, asked = false): Promise<{ key: string; note: string }> {
		const { teleport, network, self, folder, directory } = this.destination(source, cwd);
		const computers = network.computers(), name = (id: string) => computers.find(computer => computer.id === id)?.name ?? "its computer";
		const owner = computers.find(computer => computer.id === source && computer.online && computer.operations.includes(COPIES));
		if (!owner) throw new Error("The original computer must be online to move this conversation. To open a separate conversation, choose Recover a copy.");
		const fetched = await teleport.fetch(packet => network.send(source, packet), source, session, true);
		const note = `This conversation moved${asked ? ", as you asked," : ""} from ${name(source)}${fetched.cwd ? ` (${fetched.cwd})` : ""} to ${hostname()} (${folder}). Files, paths and tools from earlier in it may differ or be missing here: check before relying on them.`;
		// An agent that asked to move gets the note as the message that starts its next turn instead.
		const file = placeMoved(fetched.file, directory, folder, session, asked ? undefined : note);
		teleport.record(session, { from: source, to: self, at: Date.now(), file: realpathSync(file) });
		network.flush();
		return { key: this.arrived(source, session, folder, file), note };
	}
}
