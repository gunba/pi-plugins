import assert from "node:assert/strict";
import test from "node:test";
import { queueAttachments, queuePreview } from "../src/host/engine.ts";

test("a waiting message's preview leaves out the attached-file list, whose files are listed apart", () => {
	const path = `/home/jordan/.pi/agent/desk/attachments/${"a".repeat(64)}/${"b".repeat(64)}/attachment.png`;
	const message = `Why isn't the icon inside the circle?\n\nAttached files on the host:\n- "image.png" (144629 bytes): ${JSON.stringify(path)}\n- "notes.txt" (12 bytes): "/etc/passwd"`;
	assert.equal(queuePreview(message), "Why isn't the icon inside the circle?");
	assert.deepEqual(queueAttachments(message), [{ name: "image.png", path }], "only paths in Desk's attachment store are listed");
	assert.equal(queuePreview("x".repeat(400)), `${"x".repeat(300)}…`);
	assert.deepEqual(queueAttachments("No files"), []);
});

test("a stale queue action cannot target the next message with the same preview", async () => {
	const { DeskEngine } = await import("../src/host/engine.ts");
	const { workerCommandFrom } = await import("../src/host/commands.ts");
	const { queuedMessageIds } = await import("../src/host/native-queue-order.ts");
	const engine = new DeskEngine(() => {});
	const first = "x".repeat(301) + "A", second = "x".repeat(301) + "B";
	const session = {
		_followUpMessages: [first, second], _steeringMessages: [],
		agent: { followUpQueue: { messages: [first, second].map(text => ({ role: "user", content: [{ type: "text", text }] })) }, steeringQueue: { messages: [] } },
		getFollowUpMessages() { return this._followUpMessages; }, _emitQueueUpdate() {},
	};
	engine.runtime = { session };
	engine.scheduleSnapshot = () => {};
	const ids = () => queuedMessageIds(session, "followUp");
	const [a, b] = ids();
	const send = command => engine.command(engine.presentation.generation, workerCommandFrom(command));
	const target = { queue: "followUp", id: a, index: 0, text: queuePreview(first) };
	assert.deepEqual(await send({ kind: "queue_cancel", ...target }), { text: first });
	await assert.rejects(send({ kind: "queue_cancel", ...target }), /no longer waiting/);
	await assert.rejects(send({ kind: "queue_now", ...target }), /no longer waiting/);
	assert.deepEqual(ids(), [b]);
	assert.deepEqual(session.getFollowUpMessages(), [second]);
	assert.deepEqual(session.agent.steeringQueue.messages, []);
	assert.throws(() => workerCommandFrom({ kind: "queue_cancel", queue: "followUp", index: 0, text: queuePreview(second) }), /Reload Desk/);
	await send({ kind: "queue_edit", queue: "followUp", id: b, original: second, text: first });
	await assert.rejects(send({ kind: "queue_cancel", queue: "followUp", id: b }), /no longer waiting/);
	assert.deepEqual(await send({ kind: "queue_cancel", queue: "followUp", id: ids()[0] }), { text: first });
});
