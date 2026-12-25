import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import { ConversationMoves } from "../src/host/conversation-moves.ts";
import { MOVED } from "../src/host/watches.ts";

function moves(view) {
	const ended = [], sessions = new Map([[view.key, { view }]]);
	const core = { sessions, endWatches: (session, reason) => ended.push([session, reason]), persist() {}, emit() {}, options: {} };
	const host = { teleport: () => undefined, parties: () => undefined, network: () => undefined, self: () => "sydney", moving: () => false };
	return { moves: new ConversationMoves(core, host), ended, managed: sessions.get(view.key) };
}

test("a conversation given up for a move keeps its watches until the other computer has it, and Home is never given up", async () => {
	// 22 November 2026: Home moved itself to fetch a web page from CachyOS. Its ten watches ended when Sydney gave it up,
	// the transfer then failed, and Home came back on Sydney with no schedule.
	const { moves: home, ended: homeEnded, managed: homeView } = moves({ key: "h", agentId: "home", home: true, file: "/tmp/home.jsonl", cwd: "/tmp", state: "closed" });
	await assert.rejects(home.release("home"), /Home stays on the workspace server/);
	assert.deepEqual(homeEnded, []);
	assert.equal(homeView.view.kept, undefined);

	const { moves: other, ended, managed } = moves({ key: "k", agentId: "agent", file: "/tmp/agent.jsonl", cwd: "/tmp", state: "closed" });
	assert.deepEqual(await other.release("agent"), { file: "/tmp/agent.jsonl", cwd: "/tmp" });
	assert.deepEqual(ended, [], "a move that fails now leaves its watches set");
	assert.equal(managed.view.kept, true);
	await other.retire("agent", { from: "sydney", to: "cachyos", at: 1 });
	assert.deepEqual(ended, [["agent", MOVED]]);
	assert.deepEqual(managed.view.moved, { from: "sydney", to: "cachyos", at: 1 });
});

test("only explicit recovery opens an offline copy, with fresh identity and no restorable watch", async t => {
	const dir = mkdtempSync(join(tmpdir(), "desk-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "incoming.jsonl"), timestamp = new Date().toISOString();
	const entries = [
		{ type: "session", version: 3, id: "original", cwd: "/away" },
		{ type: "message", id: "a", parentId: null, message: { role: "user", content: "hello", timestamp: 1 } },
		{ type: "custom", id: "b", parentId: "a", customType: "pi-watch", data: { active: true } },
		{ type: "message", id: "c", parentId: "b", message: { role: "user", content: "again", timestamp: 2 } },
	];
	writeFileSync(file, entries.map(entry => JSON.stringify({ ...entry, timestamp })).join("\n") + "\n");
	let copies = 0;
	const teleport = { copyLocal() { copies++; return { file }; }, record: () => assert.fail("recovery retired the original") };
	const core = { options: { agentDir: dir, sessionDir: dir }, createSession: (_, path) => path };
	const moves = new ConversationMoves(core, { self: () => "here", parties: () => undefined, network: () => ({ computers: () => [] }), teleport: () => teleport });
	await assert.rejects(moves.move("away", "original", dir), /original computer must be online/);
	assert.equal(copies, 0);
	const { key } = await moves.recover("away", "original", "here", dir);
	const restored = SessionManager.open(key, dir);
	assert.notEqual(restored.getSessionId(), "original");
	const branch = restored.getBranch();
	assert.deepEqual(branch.map(entry => entry.message?.content ?? entry.customType), ["hello", "pi-desk/omitted", "again", "pi-desk/recovered"]);
	assert.equal(branch[1].data, undefined);
});
