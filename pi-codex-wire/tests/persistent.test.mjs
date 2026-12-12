import assert from "node:assert/strict";
import test from "node:test";
import { PERSISTENT_MESSAGE, persistentContext, persistentHead, utc, withoutPersistent } from "../extensions/persistent.ts";
import { CHECKPOINT } from "../extensions/checkpoint-state.ts";

const HOUR = 3_600_000, start = Date.UTC(2026, 11, 12, 4, 0, 0);
const mode = "<persistent_mode>\nKeep going.\n</persistent_mode>";
const budget = { text: "<developer_instructions>Use the day.</developer_instructions>\n\nThe task deadline is 2026-12-13 04:00:00 UTC.",
	start, seconds: 86_400, refresh: 43_200, template: "The task deadline is {{ deadline }}." };
const mark = (details, timestamp) => ({ role: "custom", customType: PERSISTENT_MESSAGE, content: "", display: false, details, timestamp });
const at = hours => start + hours * HOUR;
const sent = messages => messages.map(message => message.role === "system" ? message.content : `${message.role}@${(message.timestamp - start) / HOUR}h`);
const time = hours => `<current_time_reminder>It is ${utc(at(hours))}.</current_time_reminder>`;

test("a turn in Persistent mode sends its instructions and deadline once before its prompt, the time before each model call, and a new deadline after 12 hours", () => {
	const messages = [
		{ role: "system", content: "Desk rules", timestamp: 0 },
		mark({ mode: true, source: "Keep going.", instructions: mode }, at(-0.1)),
		{ role: "user", content: "Port the engine", timestamp: at(0) },
		mark({ budget }, at(0)),
		{ role: "assistant", stopReason: "toolUse", content: [], timestamp: at(0.5) },
		{ role: "toolResult", content: [], timestamp: at(13) },
		{ role: "assistant", stopReason: "toolUse", content: [], timestamp: at(13.5) },
		{ role: "toolResult", content: [], timestamp: at(13.5) + 200 },
		{ role: "assistant", stopReason: "stop", content: [], timestamp: at(15) },
		// A message queued for after the turn joins it, with the same budget.
		{ role: "user", content: "Also the docs", timestamp: at(15.5) },
		{ role: "assistant", stopReason: "stop", content: [], timestamp: at(16) },
		{ role: "user", content: "Thanks", timestamp: at(20) },
		mark({ cleared: true }, at(20)),
		{ role: "assistant", stopReason: "stop", content: [], timestamp: at(20.1) },
	];
	assert.deepEqual(sent(persistentContext(messages, true)), [
		"Desk rules", mode, budget.text, "user@0h", time(0), "assistant@0.5h", "toolResult@13h", time(13),
		"<developer_instructions>The task deadline is 2026-12-13 17:00:00 UTC. This replaces the previous task deadline.</developer_instructions>",
		"assistant@13.5h", `toolResult@${13.5 + 200 / HOUR}h`, time(13.5 + 200 / HOUR), "assistant@15h", "user@15.5h", time(15.5), "assistant@16h",
		"The previous reasoning budget and deadline no longer apply.", "user@20h", "assistant@20.1h",
	]);
	assert.deepEqual(sent(persistentContext(messages, false)), sent(withoutPersistent(messages)), "a model without the mode gets none of it");
	assert.equal(persistentContext(withoutPersistent(messages), true), undefined);
});

test("a mode turned on before the first prompt follows the system message Pi records with that prompt", () => {
	const messages = [mark({ mode: true, source: "Keep going.", instructions: mode }, at(-0.1)), { role: "system", content: "Desk rules", timestamp: at(0) },
		{ role: "user", content: "Go", timestamp: at(0) }, mark({ budget }, at(0))];
	assert.deepEqual(sent(persistentContext(messages, true)), ["Desk rules", mode, budget.text, "user@0h", time(0)]);
});

test("two model calls in the same second get one time reminder", () => {
	const messages = [mark({ budget }, at(0)), { role: "user", content: "Go", timestamp: at(0) + 100 },
		{ role: "assistant", stopReason: "toolUse", content: [], timestamp: at(0) + 200 }, { role: "toolResult", content: [], timestamp: at(0) + 300 },
		{ role: "assistant", stopReason: "stop", content: [], timestamp: at(0) + 400 }];
	assert.equal(sent(persistentContext(messages, true)).filter(text => text === time(0)).length, 1);
});

test("after a compaction that dropped them, the instructions and the running budget follow the summary, from the saved conversation", () => {
	const entry = (id, type, extra = {}) => ({ id, type, ...extra });
	const branch = [
		entry("m", "custom_message", { customType: PERSISTENT_MESSAGE, details: { mode: true, source: "Keep going.", instructions: mode } }),
		entry("u", "message"),
		entry("b", "custom_message", { customType: PERSISTENT_MESSAGE, details: { budget } }),
		entry("a", "message"), entry("r", "message"),
		entry("c", "compaction", { firstKeptEntryId: "r" }),
		// Turned off later: the window's opening is unchanged, so its requests keep their cache.
		entry("off", "custom_message", { customType: PERSISTENT_MESSAGE, details: { mode: false } }),
	];
	const head = persistentHead(branch);
	assert.deepEqual(head, { instructions: mode, budget });
	for (const summary of [{ role: "compactionSummary", summary: "Ported half", timestamp: at(1) }, { role: "user", content: "codex-checkpoint", timestamp: at(1), [CHECKPOINT]: {} }]) {
		const messages = [{ role: "system", content: "Desk rules", timestamp: 0 }, summary, { role: "toolResult", content: [], timestamp: at(2) }];
		assert.deepEqual(sent(persistentContext(messages, true, head)), ["Desk rules", `${summary.role}@1h`, mode, budget.text, "toolResult@2h", time(2)],
			"the summary's time is no model call's");
	}
	assert.deepEqual(persistentHead(branch.slice(0, 5)), {}, "nothing is left out before a compaction");
	// Compacting after the turn ended: Codex carries a budget only into a window opened in the middle of a turn.
	const ended = [...branch.slice(0, 3), entry("a", "message", { message: { role: "assistant", stopReason: "stop" } }),
		entry("c", "compaction", { firstKeptEntryId: "a" })];
	assert.deepEqual(persistentHead(ended), { instructions: mode });
	// A reply that overflowed the window is dropped before Pi compacts and continues the turn.
	const overflowed = [...branch.slice(0, 3), entry("t", "message", { message: { role: "assistant", stopReason: "toolUse" } }), entry("r", "message"),
		entry("x", "message", { message: { role: "assistant", stopReason: "error" } }), entry("e", "context_edit", { targetId: "x", replacement: null }),
		entry("c", "compaction", { firstKeptEntryId: "c" })];
	assert.deepEqual(persistentHead(overflowed), { instructions: mode, budget });
	// A later turn compacting in its middle doesn't revive a finished turn's budget, whether that turn recorded its own
	// marker or ran without the mode after an earlier compaction dropped the budget.
	const next = [...branch.slice(0, 3), entry("a", "message", { message: { role: "assistant", stopReason: "stop" } }), entry("u2", "message"),
		entry("off", "custom_message", { customType: PERSISTENT_MESSAGE, details: { cleared: true } }), entry("r2", "message"),
		entry("c", "compaction", { firstKeptEntryId: "u2" })];
	assert.deepEqual(persistentHead(next), { instructions: mode });
	assert.deepEqual(persistentHead([...ended, entry("u2", "message"), entry("r2", "message"), entry("c2", "compaction", { firstKeptEntryId: "u2" })]),
		{ instructions: mode });
	// The budget's own marker is kept in the window, so it isn't the head's.
	assert.deepEqual(persistentHead([...branch.slice(0, 3), entry("c", "compaction", { firstKeptEntryId: "b" })]), { instructions: mode });
	// Desk 0.5.474 saved the message it sent, not the catalog's text.
	const saved = [entry("m", "custom_message", { customType: PERSISTENT_MESSAGE, details: { mode: true, instructions: mode } }), entry("u", "message"),
		entry("c", "compaction", { firstKeptEntryId: "u" })];
	assert.deepEqual(persistentHead(saved), { instructions: mode });
	assert.deepEqual(persistentHead([...branch.slice(0, 2), entry("c", "compaction", { firstKeptEntryId: "u" })]), { instructions: mode });
});

test("Codex's time format", () => assert.equal(utc(Date.UTC(2026, 0, 2, 3, 4, 5, 999)), "2026-01-02 03:04:05 UTC"));
