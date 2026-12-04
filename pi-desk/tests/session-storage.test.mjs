import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DeskEngine } from "../src/host/engine.ts";
import { materializeSession } from "../src/host/session-storage.ts";

test("an empty Desk conversation and its extension state survive reopening without inference", t => {
	const directory = mkdtempSync(join(tmpdir(), "desk-session-storage-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const manager = SessionManager.create(directory, join(directory, "sessions"));
	const id = manager.getSessionId(), file = manager.getSessionFile();
	assert.equal(existsSync(file), false);
	materializeSession(manager);
	manager.appendSessionInfo("Empty conversation");
	manager.appendCustomEntry("sample", { saved: true });
	const reopened = SessionManager.open(file);
	assert.equal(reopened.getSessionId(), id);
	assert.equal(reopened.getSessionName(), "Empty conversation");
	assert.deepEqual(reopened.getEntries().at(-1).data, { saved: true });
	assert.equal(reopened.getEntries().some(entry => entry.type === "message"), false);
	materializeSession(reopened);
	assert.equal(reopened.getEntries().length, 2);
});

for (const source of ["option", "setting"]) test(`resuming a custom-directory session retains its ${source} storage policy`, async t => {
	const root = mkdtempSync(join(tmpdir(), "desk-resume-directory-")), agent = join(root, "agent"), sessions = join(root, "custom-sessions");
	const before = process.env.PI_CODING_AGENT_DIR, fetch = globalThis.fetch, engine = new DeskEngine(() => {});
	t.after(async () => {
		await engine.close(); globalThis.fetch = fetch;
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = before;
		await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
	});
	mkdirSync(agent);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5",
		...(source === "setting" ? { sessionDir: sessions } : {}) }));
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
	process.env.PI_CODING_AGENT_DIR = agent;
	globalThis.fetch = async () => assert.fail("storage fixture must not make network requests");
	const manager = SessionManager.create(root, sessions);
	materializeSession(manager);
	await engine.start({ cwd: root, agentDir: agent, sessionFile: manager.getSessionFile(), ...(source === "option" ? { sessionDir: sessions } : {}) });
	assert.equal(engine.runtime.session.sessionManager.getSessionDir(), sessions);
});
