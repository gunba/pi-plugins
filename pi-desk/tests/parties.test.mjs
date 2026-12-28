import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { PartyStore } from "../../pi-agents/store.ts";
import { Parties } from "../src/host/parties.ts";

// 28 Dec 2026: the left pane showed no purpose for conversations that hadn't run since Desk began listing purposes,
// though their handbooks had one.
test("a conversation that hasn't run since gets the purpose in its handbook", async t => {
	const agentDir = mkdtempSync(join(tmpdir(), "desk-parties-")), file = join(agentDir, "session.jsonl"), id = randomUUID();
	const change = (entry, parent, text) => JSON.stringify({ type: "custom", customType: "pi-handbook/change-v1", id: entry, parentId: parent,
		timestamp: new Date().toISOString(), data: { v: 1, at: Date.now(), actor: "agent", ops: [{ op: "purpose", text }] } });
	writeFileSync(file, [JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: agentDir }),
		change("a", id, "Old purpose."), change("b", "a", " Plan Jordan's trips. ")].join("\n") + "\n");
	const store = new PartyStore(join(agentDir, "party"));
	store.register(id, "its-last-process", "Trips", agentDir, "session", file);
	store.close();
	const sessions = new Map([[id, ""]]);
	const parties = new Parties(agentDir, () => parties.refresh(sessions));
	t.after(() => { parties.close(); rmSync(agentDir, { recursive: true, force: true }); });
	parties.refresh(sessions);
	const until = Date.now() + 10_000;
	while (!parties.snapshot.agents[0]?.description) { assert.ok(Date.now() < until, "the purpose was never filled in"); await delay(10); }
	assert.equal(parties.snapshot.agents[0].description, "Plan Jordan's trips.");
});
