import assert from "node:assert/strict";
import test from "node:test";
import { PERSISTENT_MESSAGE, persistentContext, utc } from "../extensions/persistent.ts";

const HOUR = 3_600_000, start = Date.UTC(2026, 11, 12, 4, 0, 0);
const mode = "<persistent_mode>\nKeep going.\n</persistent_mode>";
const budget = { text: "<developer_instructions>Use the day.</developer_instructions>\n\nThe task deadline is 2026-12-13 04:00:00 UTC.",
	start, seconds: 86_400, refresh: 43_200, template: "The task deadline is {{ deadline }}." };
const mark = (details, timestamp) => ({ role: "custom", customType: PERSISTENT_MESSAGE, content: "", display: false, details, timestamp });
const sent = messages => messages.map(message => message.role === "system" ? message.content : `${message.role}@${(message.timestamp - start) / HOUR}h`);

test("a turn in Persistent mode sends its instructions and deadline once, the time before each model call, and a new deadline after 12 hours", () => {
	const messages = [
		mark({ mode: true, instructions: mode }, start - 1000),
		{ role: "user", content: "Port the engine", timestamp: start },
		mark({ budget }, start),
		{ role: "assistant", stopReason: "toolUse", content: [], timestamp: start + 0.5 * HOUR },
		{ role: "toolResult", content: [], timestamp: start + 13 * HOUR },
		{ role: "assistant", stopReason: "toolUse", content: [], timestamp: start + 13.5 * HOUR },
		{ role: "toolResult", content: [], timestamp: start + 14 * HOUR },
		{ role: "assistant", stopReason: "stop", content: [], timestamp: start + 15 * HOUR },
		{ role: "user", content: "Thanks", timestamp: start + 20 * HOUR },
	];
	assert.deepEqual(sent(persistentContext(messages, true)), [
		mode, "user@0h", budget.text,
		"<current_time_reminder>It is 2026-12-12 04:00:00 UTC.</current_time_reminder>", "assistant@0.5h", "toolResult@13h",
		"<current_time_reminder>It is 2026-12-12 17:00:00 UTC.</current_time_reminder>",
		"<developer_instructions>The task deadline is 2026-12-13 17:00:00 UTC. This replaces the previous task deadline.</developer_instructions>",
		"assistant@13.5h", "toolResult@14h",
		"<current_time_reminder>It is 2026-12-12 18:00:00 UTC.</current_time_reminder>", "assistant@15h",
		// The turn ended: a later one records its own budget, or none when the mode is off.
		"user@20h",
	]);
	assert.deepEqual(sent(persistentContext(messages, false)), ["user@0h", "assistant@0.5h", "toolResult@13h", "assistant@13.5h", "toolResult@14h",
		"assistant@15h", "user@20h"], "a model without the mode gets none of it");
	assert.equal(persistentContext(messages.filter(message => message.role !== "custom"), true), undefined);
});

test("after a compaction that dropped them, the instructions and the running turn's deadline come first again", () => {
	const messages = [
		{ role: "compactionSummary", summary: "Ported half", timestamp: start + HOUR },
		{ role: "toolResult", content: [], timestamp: start + 2 * HOUR },
	];
	assert.deepEqual(sent(persistentContext(messages, true, { mode, budget })), ["compactionSummary@1h", mode, budget.text, "toolResult@2h",
		"<current_time_reminder>It is 2026-12-12 06:00:00 UTC.</current_time_reminder>"]);
	const kept = [messages[0], mark({ budget }, start), messages[1]];
	assert.equal(sent(persistentContext(kept, true, { mode, budget })).filter(text => text === budget.text).length, 1, "a budget still present is not sent twice");
});

test("Codex's time format", () => assert.equal(utc(Date.UTC(2026, 0, 2, 3, 4, 5, 999)), "2026-01-02 03:04:05 UTC"));
