import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SessionView } from "../shared/protocol.ts";

/** A conversation's last turn stopped because this computer's sign-in to a model provider failed. */
export type SignInFailure = NonNullable<SessionView["signIn"]>;

/**
 * An HTTP refusal of the credentials, in the forms Pi's providers write it: "(401)", "status=401", "(status 401)", "401
 * Unauthorized". A renewal refused with 400 or 403 is one too; a model request's 400 or 403 usually isn't (a bad
 * request, a plan or region the account lacks), and says so in words when it is.
 */
const REFUSED = /^401\b|\((?:status )?401\)|\b(?:http|status)[=: ]+401\b|\b401 Unauthorized\b/i;
const RENEWAL_REFUSED = /^40[13]\b|\((?:status )?40[013]\)|\b(?:http|status)[=: ]+40[013]\b|\b40[13] (?:Unauthorized|Forbidden)\b/i;
/** Words that say the stored sign-in itself is no good; a failed renewal may say less. */
const STALE = /invalid_grant|(?:token|credentials?|api[ _-]?key)s? (?:has |have |is |are |was )?(?:been )?(?:expired|revoked|invalidated)|unauthori[sz]ed|bad credentials|authentication_error|invalid[ _-]?api[ _-]?key|api[ _-]?key (?:not valid|invalid)|api_key_invalid|sign(?:ing)? in again|log(?:ging)? in again|re-?authenticate|\/login\b/i;
const RENEWAL_STALE = /invalidated|revoked|expired/i;

/**
 * The provider whose sign-in must be renewed for a model request that failed with `error`, or undefined when the
 * failure has another cause. `provider` is the reply's. A renewal that failed for want of the network, or a store
 * another process held, is not one: those pass by themselves.
 */
export function failedSignIn(error: string, provider?: string): string | undefined {
	const renewal = /OAuth (refresh|auth derivation) failed for ([^\s:]+)/.exec(error);
	if (renewal) return renewal[1] === "auth derivation" || RENEWAL_REFUSED.test(error) || STALE.test(error) || RENEWAL_STALE.test(error) ? renewal[2] : undefined;
	// Pi's own, when an OAuth sign-in gave no credentials.
	const failed = /Authentication failed for "([^"]+)"/.exec(error);
	if (failed) return failed[1];
	// Pi names the provider by ID or by display name; the reply's own is its ID.
	const missing = /No API key found for (?:"([^"]+)"|(\S+?))\.?(?:\s|$)/.exec(error), named = missing?.[1] ?? missing?.[2];
	if (missing) return provider ?? (named && named !== "the" ? named : undefined);
	return provider && (REFUSED.test(error) || STALE.test(error)) ? provider : undefined;
}

/**
 * What says whether the provider's stored sign-in has changed, without any of its secrets: an OAuth sign-in's expiry,
 * which every renewal and new sign-in moves, or a short hash of a stored key. Undefined while the store can't be read:
 * Pi rewrites it in place, so a read can catch it half written.
 */
export function credentialStamp(provider: string, authPath: string): string | undefined {
	let data: Record<string, { type?: string; expires?: unknown; key?: unknown } | undefined>;
	try { data = JSON.parse(readFileSync(authPath, "utf8").replace(/^\uFEFF/, "")); }
	catch (error) { return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "none" : undefined; }
	const credential = data && typeof data === "object" && Object.hasOwn(data, provider) ? data[provider] : undefined;
	if (!credential || typeof credential !== "object") return "none";
	if (credential.type === "oauth") return `oauth:${String(credential.expires)}`;
	return `key:${createHash("sha256").update(JSON.stringify(credential)).digest("hex").slice(0, 16)}`;
}

/** What an agent is told when Desk carries on a turn that a failed sign-in stopped. */
export function signedInNote(failure: SignInFailure): string {
	const when = new Date(failure.at).toLocaleString("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
	const error = failure.error.replace(/\s+/g, " ").trim();
	return `Your turn on ${when} stopped because this computer's sign-in to ${failure.name} had stopped working ("${error.length > 300 ? `${error.slice(0, 299)}…` : error}"). `
		+ "The sign-in has changed since, so carry on with what that turn was for, such as the message or watch that started it. Check the time first: something meant for then may be stale now.";
}
