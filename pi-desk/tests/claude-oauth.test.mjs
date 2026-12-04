import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { createAgentSession, DefaultPackageManager, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { inheritProviderRuntime } from "../../pi-agents/subagents/subagents.ts";
import { bindChildProvider } from "../../pi-agents/subagents/pi-sdk-driver.ts";
import nativeCompaction from "../../pi-codex-wire/extensions/native-compaction.ts";

function response(toolName, model, messageId) {
	const events = [{ type: "message_start", message: { id: messageId, type: "message", role: "assistant", model,
		content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 0 } } }];
	if (toolName) events.push(
		{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_fixture", name: toolName, input: {} } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"value":"fixture"}' } });
	else events.push(
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Completed fixture work." } });
	events.push({ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: toolName ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
		{ type: "message_stop" });
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } });
}

for (const messageThreads of ["default", "unsupported"]) test(`packaged Claude OAuth shaping survives tool turns, child login inheritance and native compaction (threads ${messageThreads})`, async () => {
	const root = mkdtempSync(join(tmpdir(), "desk-claude-oauth-"));
	const id = randomUUID(), requests = [], attempts = [], sessions = [], threadReplies = new Map();
	const oldFetch = globalThis.fetch, oldDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	let toolExecutions = 0;
	globalThis.fetch = async (url, init) => {
		assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
		assert.equal(new URL(String(url)).pathname, "/v1/messages");
		const wire = JSON.parse(init.body), headers = new Headers(init.headers);
		attempts.push(wire);
		if (messageThreads === "unsupported" && wire.thread) return Response.json({ type: "error", error: {
			type: "invalid_request_error", message: "This endpoint does not support threads.", details: { error_code: "thread_unsupported_request" },
		} }, { status: 400 });
		// Assertions inspect the full request the server sees, including retained thread context.
		let body = wire;
		if (wire.thread?.type === "continue") {
			const previous = threadReplies.get(wire.thread.previous_message_id);
			assert.ok(previous, "a continuation must name an existing server reply");
			const billing = previous.system.filter(block => block.text.startsWith("x-anthropic-billing-header:"));
			assert.equal(billing.length, 1);
			assert.deepEqual(wire.system, billing);
			assert.equal(wire.tools, undefined);
			assert.ok(wire.messages.length > 0);
			body = { ...previous, ...wire, system: previous.system, tools: previous.tools,
				messages: [...previous.messages, ...wire.messages] };
		} else if (wire.thread) assert.deepEqual(wire.thread, { type: "create" });
		const messageId = `msg_fixture_${requests.length + 1}`;
		requests.push({ body, wire, headers, messageId });
		const toolName = requests.length === 1 ? body.tools.find(tool => tool.name === "Read")?.name : undefined;
		const content = toolName ? [{ type: "tool_use", id: "toolu_fixture", name: toolName, input: { value: "fixture" } }]
			: [{ type: "text", text: "Completed fixture work." }];
		threadReplies.set(messageId, { ...body, messages: [...body.messages, { role: "assistant", content }] });
		return response(toolName, body.model, messageId);
	};
	try {
		const login = JSON.stringify({ anthropic: { type: "oauth", access: `sk-ant-oat01-fixture-${id}`, refresh: "fixture", expires: Date.now() + 3600000 } });
		writeFileSync(join(root, "auth.json"), login);
		// OAuth wire coverage must not depend on which legacy models remain in the live catalog.
		writeFileSync(join(root, "models.json"), JSON.stringify({ providers: { anthropic: {
			api: "anthropic-messages", baseUrl: "https://api.anthropic.com", models: [{
				id: "claude-sonnet-4-5", name: "OAuth fixture", reasoning: true, input: ["text", "image"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, contextWindow: 200000, maxTokens: 64000,
				compat: { supportsStrictTools: true }, promptCache: { short: 300, long: 3600 },
			}],
		} } }));
		const piRuntime = () => ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: join(root, "models.json"), allowModelNetwork: false });
		const settings = SettingsManager.inMemory({ packages: [fileURLToPath(new URL("../..", import.meta.url))],
			cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 10 }, retry: { enabled: false } });
		const resources = await new DefaultPackageManager({ cwd: root, agentDir: root, settingsManager: settings }).resolve(() => "error");
		const extension = resources.extensions.find(item => item.path.replaceAll("\\", "/").endsWith("/@gotgenes/pi-anthropic-auth/src/index.ts"));
		assert.ok(extension?.enabled, "the published package manifest must expose the maintained plugin");
		const runtime = await piRuntime();
		const model = runtime.getModel("anthropic", "claude-sonnet-4-5");
		assert.ok(model);
		const parentManager = SessionManager.create(root, join(root, "sessions"));
		async function open(modelRuntime, manager) {
			const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, noExtensions: true,
				additionalExtensionPaths: manager === parentManager ? [extension.path] : [], noSkills: true, noPromptTemplates: true,
				noThemes: true, noContextFiles: true, extensionFactories: [{ name: "native-compaction", factory: nativeCompaction }] });
			await loader.reload();
			assert.deepEqual(loader.getExtensions().errors, []);
			const { session } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime,
				model: modelRuntime.getModel(model.provider, model.id), sessionManager: manager, settingsManager: settings,
				resourceLoader: loader, thinkingLevel: "off", tools: ["read"], customTools: [{ name: "read", label: "Fixture",
					description: "Synthetic fixture", parameters: Type.Object({ value: Type.String() }), execute: async (_id, args) => {
						assert.equal(args.value, "fixture"); toolExecutions++;
						return { content: [{ type: "text", text: "Fixture tool result" }] };
					} }] });
			sessions.push(session);
			await session.bindExtensions({ mode: "print", onError: error => { throw Error(error.error); } });
			return session;
		}
		const parent = await open(runtime, parentManager);
		await parent.prompt("Run read once, then report completion.");
		assert.equal(parent.messages.at(-1).stopReason, "stop");
		assert.equal(toolExecutions, 1);
		assert.equal(requests.length, 2);
		const [first, second] = requests;
		assert.equal(first.headers.get("x-app"), "cli");
		assert.match(first.headers.get("user-agent"), /^claude-cli\//);
		assert.match(first.headers.get("anthropic-beta"), /oauth-2025-04-20/);
		assert.match(first.headers.get("anthropic-beta"), /claude-code-20250219/);
		assert.match(first.body.system[0].text, /^x-anthropic-billing-header:/);
		assert.ok(!JSON.stringify(first.body.system).includes("operating inside pi, a coding agent harness"));
		assert.ok(first.body.tools.some(tool => tool.name === "Read"));
		assert.deepEqual(first.body.tools, second.body.tools);
		assert.deepEqual(first.body.system, second.body.system);
		if (first.wire.thread) assert.deepEqual(second.wire.thread, { type: "continue", previous_message_id: first.messageId });
		assert.ok(first.body.tools.at(-1).cache_control);
		assert.ok(first.body.system.some(block => block.cache_control));
		assert.ok(first.body.messages.at(-1).content.at(-1).cache_control);
		assert.ok(second.body.messages.at(-1).content.at(-1).cache_control);
		const stripCache = value => JSON.parse(JSON.stringify(value, (key, item) => key === "cache_control" ? undefined : item));
		assert.deepEqual(stripCache(second.body.messages.slice(0, first.body.messages.length)), stripCache(first.body.messages));
		assert.equal(first.headers.get("originator"), null);
		assert.ok(second.body.messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === "tool_result")));

		const childManager = SessionManager.create(root, join(root, "sessions"));
		// A child uses Pi's same login as its parent.
		const childRuntime = await piRuntime();
		await inheritProviderRuntime(parent.extensionRunner.createContext(), { provider: model.provider, id: model.id },
			childRuntime, undefined, new AbortController().signal);
		childRuntime.registerNativeProvider(bindChildProvider(childRuntime.getRegisteredNativeProvider("anthropic"), childManager.getSessionId()));
		const childSession = await open(childRuntime, childManager);
		await childSession.prompt("Report fixture status.");
		assert.equal(requests.at(-1).headers.get("authorization"), `Bearer sk-ant-oat01-fixture-${id}`);
		if (first.wire.thread) assert.deepEqual(requests.at(-1).wire.thread, { type: "create" });

		const before = readFileSync(parentManager.getSessionFile());
		await parent.prompt("Additional fixture context. " + "x".repeat(500));
		if (first.wire.thread) assert.deepEqual(requests.at(-1).wire.thread, { type: "continue", previous_message_id: second.messageId });
		const compact = await parent.compact();
		assert.equal(compact.summary, "Completed fixture work.");
		assert.equal(parent.model.provider, "anthropic");
		assert.ok(readFileSync(parentManager.getSessionFile()).subarray(0, before.length).equals(before));
		assert.equal(readFileSync(join(root, "auth.json"), "utf8"), login, "the login is used, not rewritten");
		assert.equal(requests.length, 5);
		assert.ok(requests.every(request => request.body.system.filter(block => block.text.startsWith("x-anthropic-billing-header:")).length === 1),
			"root, child without its own plugin load, and compaction each need one OAuth compatibility block");
		if (messageThreads === "unsupported") {
			assert.deepEqual(requests.map(request => request.wire.thread), [undefined, undefined, undefined, undefined, undefined]);
			if (attempts[0].thread) {
				assert.deepEqual(attempts[0].thread, { type: "create" });
				assert.equal(attempts[1].thread, undefined);
				assert.deepEqual(attempts[1].messages, attempts[0].messages);
				assert.deepEqual(attempts[1].system, attempts[0].system);
				assert.deepEqual(attempts[1].tools, attempts[0].tools);
			}
		}
	} finally {
		for (const session of sessions) {
			await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
		globalThis.fetch = oldFetch;
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		rmSync(root, { recursive: true, force: true });
	}
});
