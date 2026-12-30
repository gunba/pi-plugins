import { join } from "node:path";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { renewStoredSignIn, settleRenewals } from "../../../pi-codex-wire/extensions/auth-renewal.ts";
import type { RefusedSignIn } from "../shared/logins.ts";
import { failedSignIn } from "./sign-ins.ts";

const FIRST_MS = 30_000, EVERY_MS = 10 * 60_000;
/** Opening Model accounts asks again, unless the last answer is newer than this. */
const RECENT_MS = 60_000;
const ANSWER_MS = 20_000;

/** For each provider, a request that uses none of its allowance and is answered only for a sign-in it accepts. */
const REQUESTS: Record<string, (access: string, accountId?: unknown) => { url: string; headers: Record<string, string> }> = {
	"openai-codex": (access, accountId) => ({ url: "https://chatgpt.com/backend-api/wham/usage",
		headers: { authorization: `Bearer ${access}`, ...(typeof accountId === "string" ? { "chatgpt-account-id": accountId } : {}) } }),
	anthropic: access => ({ url: "https://api.anthropic.com/v1/models?limit=1",
		headers: { authorization: `Bearer ${access}`, "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01" } }),
};

/** An error with its causes, which hold what the provider said. */
function reason(error: unknown): string {
	const parts: string[] = [];
	for (let next = error; next instanceof Error && parts.length < 4; next = next.cause) parts.push(next.message);
	return parts.join(": ") || String(error);
}

/**
 * Asks each provider whether it still accepts this computer's stored sign-in. What is stored can't say: a provider can
 * cancel a token days before its stated expiry, and Pi renews one only as that expiry nears. On 30 Dec 2026 ChatGPT did
 * so when its plan changed, and programs outside Desk that use the same sign-in were refused while Desk listed it as
 * signed in. A refused sign-in is renewed here, for everything on this computer that reads it; one that can't be
 * renewed is listed as refused until it is accepted again.
 */
export class SignInChecks {
	readonly refused = new Map<string, RefusedSignIn>();
	/** By provider, the token whose renewal the provider refused: it would be refused again. */
	private readonly spent = new Map<string, string>();
	/** Every sign-in has been asked about at least once since Desk started. */
	complete = false;
	private readonly options: { agentDir: string; name(provider: string): Promise<string>; changed(): void; request?: typeof fetch; renew?: typeof renewStoredSignIn };
	private readonly authPath: string;
	private readonly stopping = new AbortController();
	private timer?: ReturnType<typeof setTimeout>;
	private running?: Promise<void>;
	private last = 0;

	constructor(options: SignInChecks["options"]) { this.options = options; this.authPath = join(options.agentDir, "auth.json"); }

	start(): void { this.schedule(FIRST_MS); }
	private schedule(wait: number): void {
		clearTimeout(this.timer);
		if (this.stopping.signal.aborted) return;
		this.timer = setTimeout(() => void this.check(true), wait);
		this.timer.unref();
	}

	/** Asks now, unless it did a moment ago and `now` isn't given. */
	check(now = false): Promise<void> {
		if (this.running) return this.running;
		if (this.stopping.signal.aborted || !now && Date.now() - this.last < RECENT_MS) return Promise.resolve();
		return this.running = (async () => {
			const before = JSON.stringify([...this.refused]);
			for (const provider of Object.keys(REQUESTS)) {
				try { await this.one(provider); }
				catch (error) { if (!this.stopping.signal.aborted) console.error(`Desk could not check the ${provider} sign-in: ${reason(error)}`); }
			}
			this.last = Date.now(); this.complete = true;
			if (JSON.stringify([...this.refused]) !== before && !this.stopping.signal.aborted) this.options.changed();
		})().finally(() => { this.running = undefined; this.schedule(EVERY_MS); });
	}

	private async one(provider: string): Promise<void> {
		const answer = await this.ask(provider);
		if (answer === undefined) return;
		if (answer.accepted) { this.refused.delete(provider); return; }
		if (this.refused.has(provider) && this.spent.get(provider) === answer.access) return;
		const { access, error } = await (this.options.renew ?? renewStoredSignIn)(provider, answer.access, this.options.agentDir);
		const renewed = !!access && access !== answer.access, again = renewed ? await this.ask(provider) : undefined;
		if (again?.accepted) { this.refused.delete(provider); return; }
		// A renewal that failed without a word from the provider, as without a network, says nothing yet.
		if (renewed ? !again : error !== undefined && !failedSignIn(reason(error), provider)) return;
		if (!renewed) this.spent.set(provider, answer.access);
		this.refused.set(provider, { provider, name: await this.options.name(provider), at: this.refused.get(provider)?.at ?? Date.now(), error: again?.error ?? answer.error });
	}

	/** Undefined when the provider gave no answer about the sign-in; a provider without an OAuth sign-in has none to refuse. */
	private async ask(provider: string): Promise<{ accepted: true } | { accepted: false; access: string; error: string } | undefined> {
		const credential = readStoredCredential(provider, this.authPath);
		if (credential?.type !== "oauth") return { accepted: true };
		const { url, headers } = REQUESTS[provider]!(credential.access, credential.accountId);
		const response = await (this.options.request ?? fetch)(url, { headers, redirect: "error", signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(ANSWER_MS)]) })
			.catch(() => undefined);
		if (!response) return undefined;
		if (response.status !== 401) { await response.body?.cancel(); return response.ok ? { accepted: true } : undefined; }
		const text = await response.text().catch(() => "");
		let said: string | undefined;
		try { const body = JSON.parse(text); said = [body.error?.message, body.detail, body.message].find(value => typeof value === "string"); } catch { /* Not JSON. */ }
		return { accepted: false, access: credential.access, error: (said ?? "Refused (401)").slice(0, 300) };
	}

	async close(): Promise<void> {
		clearTimeout(this.timer); this.stopping.abort();
		await this.running?.catch(() => {});
		await settleRenewals();
	}
}
