import assert from "node:assert/strict";
import test from "node:test";
import { supersededCalls, withoutSuperseded } from "../extensions/superseded.ts";

const operation = (id, name, args, isError = false) => [
	{ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] },
	{ role: "toolResult", toolCallId: id, toolName: name, isError },
];

test("a document's text and page images do not replace one another", () => {
	const path = "report.pdf";
	const found = supersededCalls([
		...operation("text", "read", { path, limit: 5 }),
		...operation("first", "read", { path, page: 1 }),
		...operation("second", "read", { path, page: 2 }),
		...operation("again", "read", { path, page: 1 }),
	], process.cwd());
	assert.deepEqual([...found].map(([id, { by }]) => [id, by.id]), [["first", "again"]]);
});

test("matching a failed program to its latest successful retry inspects arguments at most once per call", () => {
	let reads = 0;
	const args = code => ({ get code() { reads++; return code; } });
	const messages = [
		...operation("failed", "codemode", args("retry"), true),
		...operation("success", "codemode", args("retry")),
		...operation("other", "codemode", args("different")),
		...operation("again", "codemode", args("retry")),
	];
	const found = supersededCalls(messages, process.cwd());
	assert.deepEqual([...found].map(([id, { by }]) => [id, by.id]), [["failed", "again"]]);
	assert.ok(reads <= 4, `read four programs ${reads} times`);
});

test("a reasoning-level change is no reason to rewrite old tool results where the cache survives it", () => {
	// 12 November: the level changed in the middle of a run on Claude Haiku 5.5, eight earlier `echo` results were
	// replaced by stubs, and the next request read 12,550 cached tokens of a 14,300-token conversation.
	const call = (id, command) => ({ role: "assistant", provider: "anthropic", model: "claude-opus-5-5",
		content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] });
	const result = (id, text) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }] });
	const messages = [call("a", "echo 1"), result("a", "1"), call("b", "echo 1"), result("b", "1")];
	const branch = [...messages.map(message => ({ type: "message", message })), { type: "thinking_level_change", thinkingLevel: "high" }];
	const recorded = [];

	const keepsCache = { provider: "anthropic", id: "claude-opus-5-5", compat: { supportsMidConvoEffort: true } };
	assert.equal(withoutSuperseded(messages, branch, keepsCache, "/tmp", stubs => recorded.push(stubs)), undefined, "the request goes out unchanged");
	assert.deepEqual(recorded, []);

	const losesCache = { provider: "anthropic", id: "claude-opus-5-5" };
	const sent = withoutSuperseded(messages, branch, losesCache, "/tmp", stubs => recorded.push(stubs));
	assert.equal(sent[1].content[0].text, "[Result removed: `echo 1` is superseded; the same command ran again later (call b).]");
	assert.deepEqual(recorded.map(stubs => Object.keys(stubs)), [["a"]]);
});

test("a reasoning-level change is no reason to rewrite old tool results on OpenAI's Responses API, which discards the reasoning after them", () => {
	// 24 October: after a level change on GPT-6 Astra one result was replaced, with 123 of the conversation's 165
	// reasoning blocks after it. GPT-6.2 models discard the reasoning that follows a changed result, and keep it across
	// a level change (GPT-6.2 Sol, 18 November).
	const call = (id, command) => ({ role: "assistant", provider: "openai-codex", model: "gpt-6.2-sol",
		content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] });
	const result = (id, text) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }] });
	const messages = [call("a", "echo 1"), result("a", "1"), call("b", "echo 1"), result("b", "1")];
	const entries = messages.map(message => ({ type: "message", message }));
	const model = { provider: "openai-codex", id: "gpt-6.2-sol", api: "openai-codex-responses" };
	const recorded = [];

	assert.equal(withoutSuperseded(messages, [...entries, { type: "thinking_level_change", thinkingLevel: "high" }], model, "/tmp", stubs => recorded.push(stubs)), undefined);
	assert.deepEqual(recorded, []);

	// A compaction discards the reasoning before it anyway.
	const sent = withoutSuperseded(messages, [...entries, { type: "compaction" }], model, "/tmp", stubs => recorded.push(stubs));
	assert.equal(sent[1].content[0].text, "[Result removed: `echo 1` is superseded; the same command ran again later (call b).]");
	assert.deepEqual(recorded.map(stubs => Object.keys(stubs)), [["a"]]);
});
