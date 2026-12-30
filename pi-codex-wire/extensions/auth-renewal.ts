import { join } from "node:path";
import { getAgentDir, ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";

const renewals = new Set<Promise<unknown>>();

/** The ChatGPT account a Codex access token belongs to, or undefined when the token isn't one. */
function account(token: string): unknown {
	try { return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString())["https://api.openai.com/auth"]?.chatgpt_account_id; }
	catch { return undefined; }
}

function stored(provider: string, authPath: string): { access: string; expires: number } | undefined {
	const credential = readStoredCredential(provider, authPath);
	return credential?.type === "oauth" ? credential : undefined;
}

async function renewStored(provider: string, rejected: string, agentDir: string): Promise<{ access?: string; error?: unknown }> {
	const authPath = join(agentDir, "auth.json"), current = stored(provider, authPath);
	if (current?.access !== rejected) return { access: current?.access };
	let error: unknown;
	try {
		const runtime = await ModelRuntime.create({ authPath, modelsPath: join(agentDir, "models.json"),
			refreshOnCreate: false, allowModelNetwork: false });
		// Pi renews a stored token that expires within the validity asked for, and checks again under the store's
		// lock, so this renews only while the stored token is still the rejected one: by its stored expiry, which is
		// on this computer's clock.
		await runtime.getAuth(provider, { minOAuthValidityMs: current.expires - Date.now() + 1 });
		await runtime.settleCredentialWrites();
	} catch (failure) { error = failure; }
	return { access: stored(provider, authPath)?.access, ...(error === undefined ? {} : { error }) };
}

/**
 * Renews a provider's stored sign-in through Pi, whatever expiry it states, while its access token is still the
 * rejected one. Answers the access token stored afterwards, which is the rejected one when the renewal failed, and why
 * it failed.
 */
export function renewStoredSignIn(provider: string, rejected: string, agentDir = getAgentDir()): Promise<{ access?: string; error?: unknown }> {
	const renewal = renewStored(provider, rejected, agentDir);
	renewals.add(renewal);
	void renewal.finally(() => renewals.delete(renewal));
	return renewal;
}

async function renew(rejected: string): Promise<string | undefined> {
	const { access: token } = await renewStoredSignIn("openai-codex", rejected), id = account(rejected);
	return token && token !== rejected && id && account(token) === id ? token : undefined;
}

/**
 * A new Codex access token for the account of one OpenAI rejected, or undefined when there is none.
 *
 * OpenAI can stop accepting an access token days before its stated expiry while its refresh token still works: on
 * 10 Dec 2026 the tokens of all three computers stopped within minutes. Pi renews a token only as its stated expiry
 * nears, so every request would send the rejected one again; Codex itself renews on a 401. This renews through Pi
 * only while the stored token is the rejected one; a token another request or process has already renewed is
 * returned as it is. signal stops the wait, not the renewal, whose new refresh token must still be stored.
 */
export function renewRejectedToken(rejected: string, signal?: AbortSignal): Promise<string | undefined> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	const renewal = renew(rejected);
	if (!signal) return renewal;
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		if (signal.aborted) { abort(); return; }
		signal.addEventListener("abort", abort, { once: true });
		renewal.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

/** Waits for renewals under way, so their new refresh tokens are stored before the process ends. */
export async function settleRenewals(): Promise<void> {
	await Promise.allSettled([...renewals]);
}
