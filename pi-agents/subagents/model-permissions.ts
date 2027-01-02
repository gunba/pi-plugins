import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelSelection } from "./subagent-runtime.ts";

type SavedDecision = {
	version: 1;
	sessionId: string;
	decision: "allowed" | "denied";
	revision: string;
};

export type ModelPermissionUI = {
	available: boolean;
	confirm(title: string, message: string, options: { signal: AbortSignal }): Promise<boolean>;
};

const REQUIRED = "Giving a helper another model or reasoning needs Jordan's approval in this conversation. Let it use yours, or ask him to run /helpers permissions allow.";
/** After the user answered no, or withdrew permission: said plainly, so the agent does not report it as a missing approval. */
const DECLINED = "Jordan declined to let helpers use another model or reasoning in this conversation. Let them use yours, or ask him to run /helpers permissions allow.";

/** Root-conversation consent, shared by all descendants and independent of branch history. */
export class ConversationModelPermissions {
	private readonly directory: string;
	private readonly file: string;
	private readonly sessionId: string;
	private readonly ui: ModelPermissionUI;
	private readonly lifetime = new AbortController();
	private promptController?: AbortController;
	private pending?: Promise<void>;

	constructor(agentDir: string, sessionId: string, ui: ModelPermissionUI) {
		this.sessionId = sessionId;
		this.ui = ui;
		this.directory = join(agentDir, "subagents", "permissions");
		this.file = join(this.directory, `${encodeURIComponent(sessionId)}.json`);
	}

	private read(): SavedDecision | undefined {
		let data: unknown;
		try { data = JSON.parse(readFileSync(this.file, "utf8")); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const value = data as Partial<SavedDecision> | null;
		if (!value || value.version !== 1 || value.sessionId !== this.sessionId ||
			(value.decision !== "allowed" && value.decision !== "denied") || typeof value.revision !== "string")
			throw new Error("Invalid saved permission for helpers' models. Run /helpers permissions revoke to reset it.");
		return value as SavedDecision;
	}

	private save(decision: SavedDecision["decision"]): void {
		this.lifetime.signal.throwIfAborted();
		mkdirSync(this.directory, { recursive: true });
		const record: SavedDecision = { version: 1, sessionId: this.sessionId, decision, revision: randomUUID() };
		const temporary = `${this.file}.${record.revision}.tmp`;
		writeFileSync(temporary, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
		try { renameSync(temporary, this.file); }
		finally { rmSync(temporary, { force: true }); }
	}

	status(): "ask" | SavedDecision["decision"] {
		return this.read()?.decision ?? "ask";
	}

	/** Only a positive UI response can grant consent; tool arguments cannot. */
	private requestGrant(detail: string, signal?: AbortSignal): Promise<void> {
		this.lifetime.signal.throwIfAborted();
		signal?.throwIfAborted();
		if (!this.ui.available) return Promise.reject(new Error(REQUIRED));
		if (!this.pending) {
			const controller = this.promptController = new AbortController();
			const dialogSignal = AbortSignal.any([this.lifetime.signal, controller.signal, ...(signal ? [signal] : [])]);
			const revision = this.read()?.revision;
			this.pending = (async () => {
				const allowed = await this.ui.confirm(
					"Let helpers use other models and reasoning?",
					`${detail}\n\nLet this agent and its helpers choose the model and reasoning of new helpers throughout this conversation? This may change cost and speed. Your answer survives resume and branch changes, but not a new or forked conversation. Take it back with /helpers permissions revoke.`,
					{ signal: dialogSignal },
				);
				dialogSignal.throwIfAborted();
				if (this.read()?.revision !== revision) throw new Error("The permission for helpers' models changed while the question was open; try again.");
				this.save(allowed === true ? "allowed" : "denied");
				if (allowed !== true) throw new Error(DECLINED);
			})().finally(() => { this.pending = undefined; this.promptController = undefined; });
		}
		const pending = this.pending;
		if (!signal) return pending;
		return new Promise((resolve, reject) => {
			const abort = () => reject(signal.reason);
			signal.addEventListener("abort", abort, { once: true });
			pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
			if (signal.aborted) abort();
		});
	}

	async authorize(selection: ModelSelection, signal?: AbortSignal): Promise<void> {
		this.lifetime.signal.throwIfAborted();
		signal?.throwIfAborted();
		const decision = this.status();
		if (decision === "denied") throw new Error(DECLINED);
		if (decision === "ask") await this.requestGrant(
			`Requested helper: ${selection.model.provider}/${selection.model.id}; thinking: ${selection.thinkingLevel}.`, signal);
		signal?.throwIfAborted();
		this.lifetime.signal.throwIfAborted();
		if (this.status() !== "allowed") throw new Error(REQUIRED);
	}

	async allow(): Promise<void> {
		if (this.status() !== "allowed") await this.requestGrant("You can allow it once for this conversation.");
	}

	revoke(): void {
		this.save("denied");
		this.promptController?.abort(new Error("The permission for helpers' models was taken back"));
	}

	dispose(): void {
		this.lifetime.abort(new Error("The conversation closed"));
	}
}
