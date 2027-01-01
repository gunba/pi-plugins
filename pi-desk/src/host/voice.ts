import { join } from "node:path";
import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { renewStoredSignIn } from "../../../pi-codex-wire/extensions/auth-renewal.ts";

/**
 * Where Codex's own voice makes its calls (openai/codex, codex-rs/tui/src/realtime_call.rs). It takes a ChatGPT
 * sign-in, whose allowance calls count towards. OpenAI doesn't describe it for other apps and may close it to them.
 */
const CALLS = "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas";
const PROVIDER = "openai-codex", ANSWER_MS = 20_000;

/** What OpenAI said when it refused a call, from either shape it answers with. */
function refusal(status: number, text: string): string {
	let said: unknown;
	try { const body = JSON.parse(text) as { error?: { message?: unknown }; detail?: unknown }; said = body.error?.message ?? body.detail; } catch { /* Not JSON: a page from a server in between. */ }
	if (status === 401) return "ChatGPT refused this computer's sign-in. Sign in again under Settings, Accounts.";
	return `OpenAI refused the call: ${typeof said === "string" && said ? said.slice(0, 300) : `HTTP ${status}`}`;
}

/**
 * Answers a browser's offer of a voice call (client voice-call.ts) with this computer's ChatGPT sign-in, which never
 * leaves it. The sound and the events then go between the browser and OpenAI directly.
 */
export async function answerCall(agentDir: string, sdp: string, session: Record<string, unknown>): Promise<{ sdp: string }> {
	const stored = () => { const credential = readStoredCredential(PROVIDER, join(agentDir, "auth.json")); return credential?.type === "oauth" ? credential : undefined; };
	const call = ({ access, accountId }: NonNullable<ReturnType<typeof stored>>) => fetch(CALLS, { method: "POST", signal: AbortSignal.timeout(ANSWER_MS), body: JSON.stringify({ sdp, session }),
		headers: { authorization: `Bearer ${access}`, "content-type": "application/json", originator: "pi", "openai-alpha": "quicksilver=v2",
			...(typeof accountId === "string" ? { "chatgpt-account-id": accountId } : {}) } });
	let credential = stored();
	if (!credential) throw Error("Voice needs a ChatGPT sign-in on the computer Home runs on: Settings, Accounts.");
	const renewed = async (rejected: string) => { const { access } = await renewStoredSignIn(PROVIDER, rejected, agentDir); return access !== rejected ? stored() : undefined; };
	if (credential.expires - Date.now() < 60_000) credential = await renewed(credential.access) ?? credential;
	let response = await call(credential);
	// OpenAI can stop accepting a token days before its stated expiry (pi-codex-wire auth-renewal.ts).
	if (response.status === 401) { const next = await renewed(credential.access); if (next) response = await call(next); }
	const text = await response.text();
	if (!response.ok) throw Error(refusal(response.status, text));
	return { sdp: text };
}
