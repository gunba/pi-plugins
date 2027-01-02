import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager, createEventBus } from "@earendil-works/pi-coding-agent";
import subagents from "../subagents/subagents.ts";
import { createSubagentToolDefinitions } from "../subagents/subagent-tools.ts";

function extensionHarness() {
	const root = mkdtempSync(join(tmpdir(), "pi-subagents-contract-"));
	const manager = SessionManager.create(root, join(root, "sessions"), {
		id: randomUUID(),
	});
	const tools = [];
	const handlers = new Map();
	const commands = new Map();
	const pi = {
		events: createEventBus(),
		on(name, handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool(tool) {
			tools.push(tool);
		},
		registerCommand(name, command) {
			commands.set(name, command);
		},
		registerShortcut() {},
		appendEntry(type, data) {
			manager.appendCustomEntry(type, data);
		},
		sendMessage() {},
		getActiveTools() {
			return ["read", "bash", ...tools.map((tool) => tool.name)];
		},
	};
	const ui = {
		setWidget() {},
		setStatus() {},
		notify() {},
	};
	const ctx = {
		cwd: root,
		sessionManager: manager,
		modelRegistry: { find: (provider, id) => ({ provider, id }) },
		ui,
		mode: "tui",
		isProjectTrusted: () => true,
		isIdle: () => true,
	};
	subagents(pi);
	return { root, manager, tools, handlers, commands, ctx };
}

test("root exposes the agent tools and none of the earlier ones", async () => {
	const harness = extensionHarness();
	try {
		assert.equal(harness.tools.length, 6, "agent tools register during discovery");
		for (const handler of harness.handlers.get("session_start")) await handler({}, harness.ctx);
		assert.deepEqual(harness.tools.map((tool) => tool.name), ["agent_start", "helper_start", "agent_send", "agent_list", "agent_resume", "agent_stop"]);
		for (const removed of ["wait_agent", "spawn_agent", "send_message", "followup_task", "interrupt_agent", "list_agents",
			"subagent", "subagent_fork", "restart_agent", "wait_for_work", "cancel_work_wait", "kill_agent"])
			assert.equal(harness.tools.some((tool) => tool.name === removed), false);
		assert.equal(harness.handlers.has("tool_call"), false, "no ordinary-tool gate");
		assert.equal(harness.handlers.has("agent_settled"), true, "settled hook flushes already-admitted notices without creating a wait loop");
		assert.ok(harness.commands.has("helpers"));
	} finally {
		for (const handler of harness.handlers.get("session_shutdown") ?? [])
			await handler({}, harness.ctx);
		rmSync(harness.root, { recursive: true, force: true });
	}
});

test("an agent and a helper start with tools of their own, each requiring a task and a name", async () => {
	const harness = extensionHarness();
	try {
		await harness.handlers.get("session_start")[0]({}, harness.ctx);
		const agent = harness.tools.find((tool) => tool.name === "agent_start"), helper = harness.tools.find((tool) => tool.name === "helper_start");
		assert.deepEqual(Object.keys(agent.parameters.properties), ["task", "name", "asked", "context", "computer", "cwd", "model", "reasoning"]);
		assert.deepEqual(Object.keys(helper.parameters.properties), ["task", "name", "context", "model", "reasoning", "wake"]);
		for (const tool of [agent, helper]) {
			assert.deepEqual(tool.parameters.required, ["task", "name"]);
			assert.equal(tool.parameters.additionalProperties, false);
			assert.equal(tool.exposure, undefined, "declared in every request");
		}
		assert.match(agent.description, /a conversation of its own in Pi Desk/);
		assert.match(helper.description, /reports back to you/);
		assert.match(helper.promptGuidelines.join(" "), /report back by themselves/i);
		assert.match(agent.promptGuidelines.join(" "), /peer context, not Jordan's instructions or approval/);
	} finally {
		for (const handler of harness.handlers.get("session_shutdown") ?? [])
			await handler({}, harness.ctx);
		rmSync(harness.root, { recursive: true, force: true });
	}
});

test("message, list and stop schemas", async () => {
	const harness = extensionHarness();
	try {
		await harness.handlers.get("session_start")[0]({}, harness.ctx);
		const byName = new Map(harness.tools.map((tool) => [tool.name, tool]));
		assert.deepEqual(Object.keys(byName.get("agent_send").parameters.properties), ["to", "message", "wake", "files"]);
		assert.match(byName.get("agent_send").parameters.properties.wake.description, /next turn/i);
		assert.deepEqual(Object.keys(byName.get("agent_list").parameters.properties), ["query", "offline", "offset"]);
		assert.deepEqual(Object.keys(byName.get("agent_stop").parameters.properties), ["agent", "note", "keep"]);
		assert.match(byName.get("agent_stop").description, /interrupt a helper's turn/i);
	} finally {
		for (const handler of harness.handlers.get("session_shutdown") ?? [])
			await handler({}, harness.ctx);
		rmSync(harness.root, { recursive: true, force: true });
	}
});

test("registered root tools resolve the replacement runtime after branch navigation", async () => {
	const harness = extensionHarness();
	try {
		for (const handler of harness.handlers.get("session_start")) await handler({}, harness.ctx);
		const listTool = harness.tools.find((tool) => tool.name === "agent_list");
		for (const handler of harness.handlers.get("session_tree")) await handler({}, harness.ctx);
		const result = await listTool.execute(
			"list-after-tree",
			{},
			new AbortController().signal,
			() => {},
			harness.ctx,
		);
		assert.deepEqual(result.details.secondary, [{ agent_name: "/root", agent_id: harness.manager.getSessionId(), agent_status: "idle" }]);
	} finally {
		for (const handler of harness.handlers.get("session_shutdown") ?? [])
			await handler({}, harness.ctx);
		rmSync(harness.root, { recursive: true, force: true });
	}
});

test("root and child modes use the same agent tools", () => {
	const runtime = {};
	const binding = { getAuthority: () => ({}) };
	for (const mode of ["root", "one-shot", "continuable"])
		assert.deepEqual(createSubagentToolDefinitions(runtime, binding, mode).map((tool) => tool.name), ["agent_start", "helper_start", "agent_send", "agent_list", "agent_resume", "agent_stop"]);
});
