import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { entryCheckpoint } from "../../pi-codex-wire/extensions/checkpoint-state.ts";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { DeskEngine } from "../src/host/engine.ts";
import { NativeQueueGuard } from "../../pi-work-coordination/native-queue.ts";

const initial = { provider: "fixture", id: "initial" }, writing = { provider: "fixture", id: "writing" };

test("queued Desk steering reaches one native model turn without rewriting terminal preferences", async () => {
	const root = mkdtempSync(join(tmpdir(), "desk-steering-batch-")), agent = join(root, "agent");
	mkdirSync(agent);
	const settingsFile = join(agent, "settings.json"), oldDir = process.env.PI_CODING_AGENT_DIR, fetch = globalThis.fetch;
	writeFileSync(settingsFile, JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-haiku-4-5", steeringMode: "one-at-a-time" }));
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
	process.env.PI_CODING_AGENT_DIR = agent;
	globalThis.fetch = () => { throw Error("Steering fixture must stay offline"); };
	const engine = new DeskEngine(() => {}), requests = [];
	const text = message => typeof message.content === "string" ? message.content : message.content.filter(block => block.type === "text").map(block => block.text).join("\n");
	let entered, finish, running;
	const firstRequest = new Promise(resolve => { entered = resolve; });
	try {
		await engine.start({ cwd: root, agentDir: agent, sessionDir: join(root, "sessions") });
		const baseline = readFileSync(settingsFile, "utf8"), session = engine.runtime.session, models = engine.runtime.services.modelRuntime;
		models.registerNativeProvider({ ...models.getProvider("anthropic"), streamSimple(model, context) {
			requests.push(context.messages.filter(message => message.role === "user").map(text));
			const stream = createAssistantMessageEventStream();
			const done = () => {
				stream.push({ type: "done", reason: "stop", message: { role: "assistant", content: [{ type: "text", text: "Fixture" }],
					provider: model.provider, model: model.id, api: model.api, stopReason: "stop", timestamp: Date.now(),
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } });
				stream.end();
			};
			if (requests.length === 1) { finish = done; entered(); } else queueMicrotask(done);
			return stream;
		} });
		running = session.prompt("Original task");
		await firstRequest;
		for (const message of ["First steering", "Second steering"]) {
			assert.deepEqual(await engine.command(engine.presentation.generation, { kind: "prompt", text: message, behavior: "steer" }), { accepted: true });
		}
		assert.deepEqual(session.getSteeringMessages(), ["First steering\n\nSecond steering"], "steering sent while some waits joins it");
		finish(); finish = undefined;
		await running;
		assert.deepEqual(requests, [["Original task"], ["Original task", "First steering\n\nSecond steering"]],
			"both queued instructions must be in the next request, not separated by another assistant turn");
		const inputs = session.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user");
		assert.deepEqual(inputs.map(entry => text(entry.message)), ["Original task", "First steering\n\nSecond steering"]);
		await engine.reload();
		assert.equal(session.steeringMode, "all", "resource reload must retain Desk's batching policy");
		assert.equal(readFileSync(settingsFile, "utf8"), baseline, "Desk's runtime policy must not change terminal preferences");
	} finally {
		finish?.(); await running?.catch(() => {}); await engine.close(); globalThis.fetch = fetch;
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("native extension package warnings reach Desk presentation", async () => {
	const root = mkdtempSync(join(tmpdir(), "desk-loader-warning-")), agent = join(root, "agent"), pkg = join(root, "fixture");
	mkdirSync(agent); mkdirSync(pkg);
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "warning-fixture", type: "module",
		pi: { extensions: ["./index.ts"] }, dependencies: { typebox: "1.3.27" } }));
	writeFileSync(join(pkg, "index.ts"), "export default function () {}\n");
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [pkg], defaultProjectTrust: "always" }));
	const old = process.env.PI_CODING_AGENT_DIR, engine = new DeskEngine(() => {});
	process.env.PI_CODING_AGENT_DIR = agent;
	try {
		await engine.start({ cwd: root, agentDir: agent, ephemeral: true });
		assert.ok(engine.runtime.services.resourceLoader.getExtensions().warnings.some(item => /Host-provided.*typebox/.test(item.warning)));
		assert.ok(engine.presentation.snapshot().notifications.some(item => item.level === "warning" && /Host-provided.*typebox/.test(item.text)),
			"native loader warning must not be lost between resource discovery and the Desk UI");
	} finally {
		await engine.close();
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});

test("next-turn custom context remains pending through handled commands and queued steering", async () => {
	let result = "handled", suspended = false;
	const session = { sessionManager: {}, sendCustomMessage: async () => {}, prompt: async (_text, options) => options.preflightResult(result) };
	const guard = new NativeQueueGuard(session, () => suspended);
	await session.sendCustomMessage({ customType: "aside", content: "Context", display: true }, { deliverAs: "nextTurn" });
	assert.equal(guard.pending, true);
	await session.prompt("/command"); assert.equal(guard.pending, true);
	result = "queued"; await session.prompt("Steering"); assert.equal(guard.pending, true);
	result = "started";
	let forwarded;
	await session.prompt("Start", { preflightResult: value => { forwarded = value; } });
	assert.equal(forwarded, "started"); assert.equal(guard.pending, false);
	suspended = true;
	await assert.rejects(session.prompt("Unexpected start"), /held for an update/);
	assert.equal(guard.pending, false);
});

test("literal paths and unregistered slash text reach native Pi without Desk command errors", async () => {
	const engine = new DeskEngine(() => {}), sent = [];
	engine.snapshot = () => ({});
	engine.runtime = { session: {
		model: { ...initial, input: ["text"] }, sessionId: "fixture", promptTemplates: [],
		extensionRunner: { getCommand: () => undefined },
		prompt: async (text, options) => { sent.push(text); options.preflightResult(true); },
		abortCompaction() {}, abortBranchSummary() {}, abort: async () => {},
	}, services: { resourceLoader: { getExtensions: () => ({ errors: [] }) } }, dispose: async () => {} };
	try {
		for (const text of ["/home/project/file.md is the input", "\\home\\project\\file.md", "/unregistered this is literal text"]) {
			await engine.command(engine.presentation.generation, { kind: "prompt", text });
			assert.equal(sent.at(-1), text);
		}
	} finally { await engine.close(); }
});
test("a Codex checkpoint rejects an incompatible model before interrupting or selecting it", async () => {
	const engine = new DeskEngine(() => {}), target = { provider: "anthropic", id: "claude-fixture", name: "Claude fixture" };
	const models = { checkAuth: async () => ({}), getModel: () => target, getModels: () => [target] };
	let interrupted = 0, selected = 0;
	engine.snapshot = () => ({});
	engine.runtime = { session: {
		model: { provider: "openai-codex", id: "codex-fixture" }, modelRuntime: models, isIdle: true,
		sessionManager: { getLeafId: () => "fixture", buildSessionProjection: () => ({ entries: [{ messages: [{}], sourceEntry: {
			type: "compaction", details: { codexWireCheckpoint: { version: 1, output: [{ type: "compaction", encrypted_content: "fixture" }] } },
		} }] }) },
		abortCompaction() {}, abortBranchSummary() {}, abort: async () => { interrupted++; },
		setModel: async () => { selected++; },
	}, services: { modelRuntime: models }, dispose: async () => {} };
	try {
		for (const command of [{ kind: "model", ...target }, { kind: "native", name: "model", args: "anthropic/claude-fixture" }]) {
			await assert.rejects(engine.command(engine.presentation.generation, command), /Codex checkpoint/);
			assert.equal(interrupted, 0); assert.equal(selected, 0);
		}
	} finally { await engine.close(); }
});

test("a switch away from a Codex checkpoint leaves it out at once and keeps the messages after it", async () => {
	const manager = SessionManager.inMemory(), engine = new DeskEngine(() => {});
	manager.appendMessage({ role: "user", content: "Saved source request", timestamp: 1 });
	manager.appendCompaction("Codex context", null, 100, { codexWireCheckpoint: { opaque: "fixture" } });
	manager.appendMessage({ role: "user", content: "After the checkpoint", timestamp: 2 });
	const selected = manager.appendCustomEntry("fixture-account", { anthropic: "named" }), entries = manager.getEntries();
	const target = { provider: "anthropic", id: "claude-fixture", contextWindow: 200000 };
	let refreshed = 0, stopped = 0, resumed = 0, auth = false;
	engine.snapshot = () => ({});
	const session = { sessionId: manager.getSessionId(), sessionManager: manager, isIdle: true, model: { provider: "openai-codex", id: "source" },
		agent: { hasQueuedMessages: () => false }, pendingMessageCount: 0, getContextUsage: () => ({ tokens: 100 }),
		refreshContext: () => { refreshed++; }, abortCompaction() {}, abortBranchSummary() {}, abort: async () => { stopped++; },
		getSteeringMessages: () => [], prompt: async () => { resumed++; }, setModel: async model => { session.model = model; } };
	engine.runtime = { session, services: { modelRuntime: { getModel: () => target, checkAuth: async () => auth ? {} : undefined },
		resourceLoader: { getExtensions: () => ({ errors: [] }) } }, dispose: async () => {} };
	const invoke = (leaf = manager.getLeafId()) => engine.command(engine.presentation.generation, { kind: "model", ...target, context: { mode: "portable", leaf } });
	try {
		await assert.rejects(invoke(), /Sign in/); assert.deepEqual(manager.getEntries(), entries);
		auth = true;
		await assert.rejects(invoke(entries[0].id), /conversation changed/); assert.deepEqual(manager.getEntries(), entries);
		assert.equal(session.model.provider, "openai-codex"); assert.equal(refreshed, 0);
		await invoke();
		assert.equal(session.model, target); assert.equal(refreshed, 1);
		assert.equal(stopped, 0, "idle work is not interrupted"); assert.equal(resumed, 0);
		assert.ok(manager.getBranch().some(entry => entry.id === selected));
		const projection = manager.buildSessionProjection();
		assert.equal(projection.entries.some(entry => entry.messages.length && entryCheckpoint(entry.sourceEntry)), false);
		assert.match(projection.messages.find(message => message.role === "compactionSummary").summary, /conversation_search/);
		assert.ok(projection.messages.some(message => message.role === "user" && message.content === "After the checkpoint"));
		assert.deepEqual(manager.getEntries().slice(0, entries.length), entries);
	} finally { await engine.close(); }
});

test("default changes write preferences without selecting a model in any live conversation", async () => {
	const settings = SettingsManager.inMemory({ defaultProvider: initial.provider, defaultModel: initial.id });
	const engines = [new DeskEngine(() => {}), new DeskEngine(() => {})], selected = [];
	for (const engine of engines) {
		engine.snapshot = () => ({});
		const session = { model: initial, isIdle: true, settingsManager: settings, sessionManager: { getLeafId: () => "fixture", buildSessionProjection: () => ({ entries: [] }) },
			abortCompaction() {}, abortBranchSummary() {}, abort: async () => {},
			setModel: async (model, options) => {
				selected.push({ engine, model, options }); session.model = model;
				if (options.persist) settings.setDefaultModelAndProvider(model.provider, model.id);
			} };
		engine.runtime = { session, services: { modelRuntime: { checkAuth: async () => ({}), getModel: (_provider, id) => id === writing.id ? writing : initial } }, dispose: async () => {} };
	}
	try {
		await engines[0].command(engines[0].presentation.generation, { kind: "model", ...writing });
		assert.equal(engines[0].runtime.session.model, writing);
		assert.equal(engines[1].runtime.session.model, initial);
		assert.equal(settings.getDefaultModel(), initial.id);
		assert.equal(selected[0].options.persist, false);
		selected.length = 0;
		await engines[0].command(engines[0].presentation.generation, { kind: "model", ...writing, makeDefault: true });
		assert.equal(selected.length, 0, "setting a default is not a session model selection or reasoning reset");
		assert.equal(settings.getDefaultModel(), writing.id);
		assert.equal(engines[0].runtime.session.model, writing);
		assert.equal(engines[1].runtime.session.model, initial);
	} finally { await Promise.all(engines.map(engine => engine.close())); }
});

test("resuming a conversation without user messages keeps its saved model after the default changes", async () => {
	const root = mkdtempSync(join(tmpdir(), "desk-model-")), agent = join(root, "agent");
	mkdirSync(agent);
	const model = "saved-fixture", next = "default-fixture";
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { anthropic: {
		api: "anthropic-messages", baseUrl: "https://api.anthropic.com", models: [model, next].map(id => ({
			id, name: id, reasoning: true, input: ["text"], contextWindow: 200000, maxTokens: 64000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
	} } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: model, defaultThinkingLevel: "high" }));
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "fixture" } }));
	const first = new DeskEngine(() => {}), other = new DeskEngine(() => {}), resumed = new DeskEngine(() => {});
	try {
		await first.start({ cwd: root, agentDir: agent, sessionDir: join(root, "sessions") });
		await other.start({ cwd: root, agentDir: agent, sessionDir: join(root, "sessions") });
		const file = other.snapshot().file;
		assert.equal(other.snapshot().model.id, model);
		await first.command(first.presentation.generation, { kind: "model", provider: "anthropic", id: next, makeDefault: true });
		assert.equal(other.snapshot().model.id, model);
		await other.close();
		await resumed.start({ cwd: root, agentDir: agent, sessionFile: file });
		assert.equal(resumed.snapshot().model.id, model, "the current default cannot replace a saved conversation model");
	} finally {
		await Promise.all([first.close(), other.close(), resumed.close()]);
		rmSync(root, { recursive: true, force: true });
	}
});

test("Home's conversation reopens on the model and reasoning level chosen in it", async () => {
	// Desk fixed both. A watch that reopened Home ran its jobs at another level than Jordan opening it did, and what he
	// chose under History was undone.
	const root = mkdtempSync(join(tmpdir(), "desk-home-level-")), agent = join(root, "agent"), fetch = globalThis.fetch;
	mkdirSync(agent);
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-6.1-terra", defaultThinkingLevel: "medium" }));
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access: "fixture", refresh: "fixture", expires: Date.now() + 3_600_000, accountId: "fixture" } }));
	writeFileSync(join(agent, "models-store.json"), JSON.stringify({ "openai-codex": { models: ["gpt-6.1-terra", "gpt-6.1-sol"].map(id => ({ id, name: id, api: "openai-codex-responses",
		provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", reasoning: true, input: ["text"], cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000, maxTokens: 128000, thinkingLevelMap: { off: "none", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } })) } }));
	globalThis.fetch = () => { throw Error("Home level fixture must stay offline"); };
	const first = new DeskEngine(() => {}), reopened = new DeskEngine(() => {});
	try {
		await first.start({ cwd: root, agentDir: agent, sessionDir: join(root, "sessions"), homeDirectory: join(root, "home") });
		const file = first.snapshot().file;
		await first.command(first.presentation.generation, { kind: "model", provider: "openai-codex", id: "gpt-6.1-sol" });
		await first.command(first.presentation.generation, { kind: "thinking", level: "high" });
		await first.close();
		await reopened.start({ cwd: root, agentDir: agent, sessionFile: file, homeDirectory: join(root, "home") });
		assert.deepEqual([reopened.snapshot().model.id, reopened.snapshot().thinking], ["gpt-6.1-sol", "high"]);
	} finally {
		await Promise.all([first.close(), reopened.close()]); globalThis.fetch = fetch;
		rmSync(root, { recursive: true, force: true });
	}
});
