import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readStateEntries } from "../subagents/state-entries.ts";
import { createDurableChildSession, CONTROL_ENTRY, DELIVERY_ENTRY, INBOX_ENTRY } from "../subagents/subagent-runtime.ts";
import { blockingPrompt, completedOutcome, createHarness, FakeDriverFactory, waitUntil } from "./helpers.mjs";

test("a history leaves memory between a child's turns, and its next turn continues the same branch", async () => {
	const factory = new FakeDriverFactory(async (driver, message) => {
		driver.input.sessionManager.appendMessage({ role: "user", content: message, timestamp: Date.now() });
		return message === "third" ? blockingPrompt(driver) : completedOutcome(message);
	});
	const harness = createHarness({ factory }), { runtime } = harness;
	try {
		const { subagentId: id } = await runtime.start({ parent: harness.parent(), description: "child", prompt: "first", context: "fresh", runInBackground: true });
		const settled = count => waitUntil(() => harness.notices.length === count && !runtime.activeSlots, `settlement ${count}`);
		await settled(1);
		runtime.releaseHistories();
		assert.equal(runtime.histories.size, 0);
		runtime.followupTask(runtime.rootAuthority, id, "second");
		await settled(2);
		runtime.releaseHistories();
		runtime.followupTask(runtime.rootAuthority, id, "third");
		await waitUntil(() => factory.opens[2]?.isRunning, "third turn");
		runtime.releaseHistories();
		assert.equal(runtime.histories.size, 1, "a running child's history stays");
		factory.opens[2].pending.resolve(completedOutcome("third"));
		await settled(3);

		assert.equal(new Set(factory.opens.map(driver => driver.input.sessionManager)).size, 3);
		const saved = SessionManager.open(runtime.getSessionFile(id));
		assert.equal(saved.getBranch().length, saved.getEntries().length);
		assert.deepEqual(saved.getBranch().flatMap(entry => entry.type === "message" ? [entry.message.content] : []), ["first", "second", "third"]);
	} finally { await harness.cleanup(); }
});

test("a child's state is read without its messages only from an unbranched, whole history", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-subagents-state-"));
	try {
		const manager = createDurableChildSession(root, root, "child", undefined), file = manager.getSessionFile();
		// Longer than the start of a line that is read, with text that looks like the IDs at its end.
		const content = `"id":"x","parentId":"y","timestamp":"z"}\n${"é".repeat(2000)}`;
		manager.appendCustomEntry(INBOX_ENTRY, { content });
		manager.appendMessage({ role: "user", content, timestamp: 1 });
		manager.appendCustomEntry("other-plugin", { content });
		manager.appendCustomEntry(DELIVERY_ENTRY, { content });
		manager.appendCustomMessageEntry("pi-subagents/notice", content, false, { messageId: "notice" });
		const state = readStateEntries(file);
		assert.equal(state.sessionId, "child");
		assert.deepEqual(state.entries.map(entry => entry.customType), [INBOX_ENTRY, DELIVERY_ENTRY, "pi-subagents/notice"]);
		assert.deepEqual(state.entries, manager.getBranch().filter(entry => entry.customType?.startsWith("pi-subagents/")));

		appendFileSync(file, '{"type":"message","id":"torn"');
		assert.equal(readStateEntries(file), undefined);
		appendFileSync(file, "\n");
		assert.equal(readStateEntries(file), undefined);

		const branched = createDurableChildSession(root, root, "branched", undefined);
		branched.appendMessage({ role: "user", content: "a", timestamp: 1 });
		const at = branched.getLeafId();
		branched.appendCustomEntry(CONTROL_ENTRY, { action: "parked" });
		branched.branch(at);
		branched.appendMessage({ role: "user", content: "b", timestamp: 2 });
		assert.equal(readStateEntries(branched.getSessionFile()), undefined);
	} finally { rmSync(root, { recursive: true, force: true }); }
});
