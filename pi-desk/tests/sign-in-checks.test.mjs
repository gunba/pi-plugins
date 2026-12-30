import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SignInChecks } from "../src/host/sign-in-checks.ts";

test("a sign-in refused before its stated expiry is renewed, and listed as refused only while it can't be", async t => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-sign-in-checks-")), file = join(agentDir, "auth.json");
	const store = access => writeFileSync(file, JSON.stringify({ "openai-codex": { type: "oauth", access, refresh: "r", expires: Date.now() + 9 * 86_400_000 } }));
	let accepted = "second", online = true, renewal = () => { store("second"); return {}; }, changes = 0;
	const checks = new SignInChecks({ agentDir, name: async () => "ChatGPT", changed: () => changes++,
		request: async (_url, { headers }) => {
			if (!online) throw new TypeError("fetch failed");
			return headers.authorization === `Bearer ${accepted}` ? Response.json({}) : Response.json({ detail: "Token cancelled" }, { status: 401 });
		},
		renew: async () => { const result = renewal(); return { access: JSON.parse(readFileSync(file, "utf8"))["openai-codex"].access, ...result }; } });
	t.after(async () => { await checks.close(); rmSync(agentDir, { recursive: true, force: true }); });

	store("first");
	await checks.check(true);
	assert.deepEqual([checks.refused.size, changes], [0, 0], "renewed without a word");

	// Without a network nothing is known: neither the provider nor its renewal has refused it.
	accepted = "third"; online = false;
	await checks.check(true);
	online = true; renewal = () => ({ error: new Error("OAuth refresh failed for openai-codex", { cause: new TypeError("fetch failed") }) });
	await checks.check(true);
	assert.equal(checks.refused.size, 0);

	renewal = () => ({ error: new Error("OAuth refresh failed for openai-codex", { cause: new Error("400 invalid_grant") }) });
	await checks.check(true);
	renewal = () => assert.fail("a renewal that was refused is not asked for again");
	await checks.check(true);
	const { provider, name, error } = checks.refused.get("openai-codex");
	assert.deepEqual([provider, name, error, changes], ["openai-codex", "ChatGPT", "Token cancelled", 1]);

	store("third");
	await checks.check(true);
	assert.deepEqual([checks.refused.size, changes], [0, 2], "signed in again");
});
