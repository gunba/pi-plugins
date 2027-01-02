import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AssistantMessageEventStream, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { computeSessionStats } from "../../pi-session-usage/index.ts";
import subagents, { inheritProviderRuntime } from "../subagents/subagents.ts";
import { PiSdkDriverFactory } from "../subagents/pi-sdk-driver.ts";
import { createSubagentToolDefinitions } from "../subagents/subagent-tools.ts";
import { copyCompletedParentTurns, NOTICE_ENTRY, SETTLEMENT_ENTRY, undispatchedNotices } from "../subagents/subagent-runtime.ts";
import { pruneCompactedSession } from "../../pi-session-memory/extensions/session-memory.ts";
import { blockingPrompt, childParent, completedOutcome, createHarness, deferred, FakeDriverFactory, usageFor, waitUntil } from "./helpers.mjs";

const model = {
	id: "offline", name: "Offline", api: "openai-completions", provider: "pi-improvements-test",
	baseUrl: "https://example.invalid", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 2048,
};
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], api: model.api,
	provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now() });
const toolCall = (name, args, id = name) => ({ ...assistant(""), stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] });
const stream = (respond) => (_model, context) => {
	const events = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message = respond(context);
		events.push({ type: "done", reason: message.stopReason, message });
	});
	return events;
};
const provider = (respond = () => assistant("done")) => ({
	id: model.provider, name: model.name, baseUrl: model.baseUrl, headers: {},
	auth: { apiKey: { name: "Test", async resolve({ credential }) {
		return credential ? { auth: { apiKey: credential.key }, source: "stored" } : undefined;
	} } },
	getModels: () => [model], stream: stream(respond), streamSimple: stream(respond),
});

async function sdkDriver(t, { respond, projectTrusted = false, rootTrusted = true, seed, setup } = {}) {
	const root = mkdtempSync(join(tmpdir(), "pi-subagent-fix-"));
	const cwd = join(root, "work");
	mkdirSync(cwd);
	setup?.(cwd);
	const manager = SessionManager.create(cwd, join(root, "sessions"));
	seed?.(manager);
	const host = { agentDir: root, cwd, isProjectTrusted: () => rootTrusted, resolveModel: () => model,
		async prepareModelRuntime(_ref, runtime, signal) {
			runtime.registerNativeProvider(provider(respond));
			await runtime.setRuntimeApiKey(model.provider, "test", { signal });
		} };
	const driver = await new PiSdkDriverFactory(host).open({
		signal: new AbortController().signal,
		descriptor: { version: 2, projectTrusted, childSessionId: manager.getSessionId(), rootSessionId: "root",
			parentSessionId: "root", mode: "continuable", context: "fork", provider: "pi-sdk", label: "test", depth: 1,
			cwd, createdAt: 1, model: { provider: model.provider, id: model.id }, thinkingLevel: "off", toolNames: ["bash", "read"] },
		sessionManager: manager, authority: {}, customTools: [],
	});
	t.after(() => { driver.dispose(); rmSync(root, { recursive: true, force: true }); });
	return { driver, manager };
}

test("SDK native auxiliary charges are included once per invocation", async t => {
	let manager;
	const auxiliary = { ...usage, input: 5, totalTokens: 6 };
	const opened = await sdkDriver(t, { respond() {
		manager.appendUsage("cache_warm", model.provider, model.id, auxiliary);
		return assistant("done");
	} });
	manager = opened.manager;
	manager.appendUsage("cache_warm", model.provider, model.id, auxiliary);
	for (let attempt = 0; attempt < 2; attempt++) {
		const outcome = await opened.driver.prompt("work");
		assert.equal(outcome.usage.totalTokens, 8);
		assert.equal(outcome.usage.input, 6);
		assert.equal(outcome.usage.contextTokens, 2);
	}
});

for (const [steeringMode, sameFinal] of [["all", false], ["one-at-a-time", false], ["all", true]]) test(`real SDK root preserves notice order with ${steeringMode} steering (same final: ${sameFinal})`, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-steering-fix-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	let session;
	t.after(async () => {
		await session?.extensionRunner?.emit({ type: "session_shutdown" });
		session?.dispose();
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(root, { recursive: true, force: true });
	});
	const manager = SessionManager.create(root, join(root, "root-sessions"));
	let rootCalls = 0;
	let childCalls = 0;
	const contexts = [];
	const durableAdmissions = [];
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
	runtime.registerNativeProvider(provider((context) => {
		const isChild = context.messages.some((message) => message.role === "user" &&
			(typeof message.content === "string" ? message.content === "child work" : message.content.some((block) => block.type === "text" && block.text === "child work")));
		if (isChild) return ++childCalls === 1 ? toolCall("agent_send", { to: "/root", message: "EARLY FINDING" }) : assistant(sameFinal ? "EARLY FINDING" : "FINAL RESULT");
		contexts.push(context.messages);
		if (++rootCalls === 1) return toolCall("helper_start", { name: "offline_child", task: "child work", context: "fresh" });
		if (rootCalls === 2) return toolCall("hold", {});
		return assistant("parent done");
	}));
	await runtime.setRuntimeApiKey(model.provider, "test");
	const settings = SettingsManager.inMemory({ steeringMode, compaction: { enabled: false }, retry: { enabled: false } });
	// Inheritable tools need real source ownership, not a parent execute closure.
	const holdSource = join(root, "hold.ts");
	writeFileSync(holdSource, `import { Type } from "typebox";
		export default pi => pi.registerTool({
			name: "hold", label: "Hold", description: "Wait for this offline fixture", parameters: Type.Object({}),
			async execute(_id, _args, _signal, _update, ctx) {
				const deadline = Date.now() + 10000;
				while (ctx.sessionManager.getBranch().filter(entry => entry.type === "custom" && entry.customType === ${JSON.stringify(NOTICE_ENTRY)}).length !== 2) {
					if (Date.now() > deadline) throw Error("Timed out waiting for both root receipts");
					await new Promise(resolve => setTimeout(resolve, 10));
				}
				return { content: [{ type: "text", text: "done" }], details: {} };
			}
		});`);
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings,
		additionalExtensionPaths: [holdSource], noSkills: true, noThemes: true, extensionFactories: [subagents] });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
		sessionManager: manager, settingsManager: settings, resourceLoader: loader, tools: ["hold", "helper_start", "agent_send"] }));
	session.subscribe(event => {
		if (event.type !== "message_end" || event.message.role !== "custom" || event.message.customType !== "pi-subagents/notice") return;
		for (const id of event.message.details.messageIds) durableAdmissions.push(SessionManager.open(manager.getSessionFile()).getEntries().some(entry =>
			entry.type === "custom" && entry.customType === NOTICE_ENTRY && entry.data.messageId === id));
	});
	await session.bindExtensions({ mode: "rpc" });
	await session.prompt("parent work");
	assert.equal(rootCalls, 3, "one coalesced message under either Pi steering mode");
	assert.match(JSON.stringify(contexts[2]), /EARLY FINDING/);
	assert.equal(childCalls, 2, JSON.stringify(contexts));
	const last = JSON.stringify(contexts.at(-1));
	assert.ok(last.indexOf("EARLY FINDING") >= 0);
	if (sameFinal) {
		assert.match(last, /settled with completed/);
		assert.match(last, /identical to the previously delivered report/);
		// Context content excludes details (where exact receipts remain for audit).
		const content = contexts.at(-1).filter((item) => item.role === "user").map((item) => JSON.stringify(item.content)).join("\n");
		assert.equal((content.match(/EARLY FINDING/g) ?? []).length, 1);
	} else assert.ok(last.indexOf("FINAL RESULT") > last.indexOf("EARLY FINDING"));
	assert.deepEqual(undispatchedNotices(SessionManager.open(manager.getSessionFile()).getBranch()), []);
	assert.equal(session.getFollowUpMessages().length, 0);
	assert.deepEqual(durableAdmissions, [true, true], "receipts are on disk before native custom-message events");
	const charge = manager.getEntries().find((entry) => entry.type === "custom" && entry.customType === "pi-subagents/usage-v1");
	assert.equal(charge.data.usage.output, childCalls);
	manager.appendCustomEntry(charge.customType, charge.data);
	assert.equal(computeSessionStats(manager.getEntries()).totalOutput, session.getSessionStats().tokens.output + childCalls, "durable child invocation is charged once, including after replay");
	if (steeringMode === "all" && !sameFinal) {
		const warnings = t.mock.method(console, "warn", () => {});
		const errors = [];
		const runner = session.extensionRunner;
		runner.onError(error => errors.push(error));
		let openings = 0;
		const theme = { fg: (_color, text) => text, bg: (_color, text) => text,
			bold: text => text, italic: text => text, strikethrough: text => text };
		runner.setUIContext({ theme, notify() {}, setWidget() {},
			custom(factory) {
				openings++;
				return new Promise(resolve => factory({ requestRender() {} }, theme, {}, () => {
					resolve(null); throw Error("fixture dashboard close failure");
				}));
			},
		}, "tui");
		const command = runner.getCommand("helpers");
		const open = command.handler("", runner.createCommandContext());
		await waitUntil(() => openings === 1, "dashboard opening");
		await runner.emit({ type: "session_shutdown", reason: "quit" });
		await open;
		assert.equal(warnings.mock.calls.length, 1);
		assert.deepEqual(errors, [], "failed optional UI must not interrupt runtime shutdown");
		await command.handler("", runner.createCommandContext());
		assert.equal(openings, 1, "shutdown must retire the old runtime even when dashboard close throws");
	}
});

test("real SDK root wakes when a late child result arrives while it is idle", async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-idle-parent-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = root;
	let session, releaseChild; let rootCalls = 0; const contexts = [];
	t.after(async () => {
		releaseChild?.(); await session?.extensionRunner?.emit({ type: "session_shutdown" }); session?.dispose();
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(root, { recursive: true, force: true });
	});
	const manager = SessionManager.create(root, join(root, "sessions"));
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
		modelsStorePath: join(root, "models-store.json"), allowModelNetwork: false, refreshOnCreate: false });
	const offline = provider();
	offline.streamSimple = (_model, context) => {
		const events = new AssistantMessageEventStream();
		const isChild = context.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("deferred child"));
		const finish = message => { events.push({ type: "done", reason: message.stopReason, message }); events.end(); };
		if (isChild) releaseChild = () => { releaseChild = undefined; finish(assistant("LATE CHILD FINAL")); };
		else { contexts.push(context.messages); rootCalls++;
			queueMicrotask(() => finish(rootCalls === 1 ? toolCall("helper_start", { name: "offline_child", task: "deferred child", context: "fresh" }) : assistant("parent done"))); }
		return events;
	};
	runtime.registerNativeProvider(offline); await runtime.setRuntimeApiKey(model.provider, "test");
	const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const loader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager: settings, noExtensions: true,
		noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true, extensionFactories: [subagents] });
	await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
	({ session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime: runtime,
		sessionManager: manager, settingsManager: settings, resourceLoader: loader, tools: ["helper_start"] }));
	await session.bindExtensions({ mode: "rpc" }); await session.prompt("parent work");
	await waitUntil(() => !!releaseChild); assert.equal(rootCalls, 2); releaseChild();
	// The report starts a turn by itself: nobody has to prompt the root to read it.
	await waitUntil(() => rootCalls === 3);
	assert.match(JSON.stringify(contexts.at(-1)), /LATE CHILD FINAL/);
	await waitUntil(() => !session.isStreaming);
	assert.equal(rootCalls, 3, "one report, one turn");
});

test("busy nested parents receive steering without another queued child prompt", async (t) => {
	const factory = new FakeDriverFactory(blockingPrompt);
	const h = createHarness({ factory });
	t.after(h.cleanup);
	const parent = await h.runtime.start({ description: "parent", prompt: "hold", context: "fresh", runInBackground: true, parent: h.parent() });
	await waitUntil(() => factory.opens[0]?.isRunning);
	await h.runtime.start({ description: "child", prompt: "hold", context: "fresh", runInBackground: true,
		parent: childParent(h, parent.subagentId, factory.opens[0].input.authority) });
	await waitUntil(() => factory.opens[1]?.isRunning);
	h.runtime.sendMessage(factory.opens[1].input.authority, parent.subagentId, "EARLY");
	factory.opens[1].pending.resolve(completedOutcome("FINAL"));
	await waitUntil(() => factory.opens[0].notices?.length === 2);
	assert.deepEqual(factory.opens[0].notices.map((notice) => notice.kind), ["report", "settlement"]);
	assert.deepEqual(factory.opens[0].prompts, ["hold"]);
});

test("a running one-shot child accepts updates without becoming resumable", async (t) => {
	const factory = new FakeDriverFactory(blockingPrompt);
	const h = createHarness({ factory });
	t.after(h.cleanup);
	const result = h.runtime.start({ description: "child", prompt: "work", context: "fresh", runInBackground: false, parent: h.parent() });
	await waitUntil(() => factory.opens[0]?.isRunning);
	const child = factory.opens[0];
	const id = child.input.descriptor.childSessionId;
	const update = "update: " + "x".repeat(40_000);
	h.runtime.sendMessage(h.runtime.rootAuthority, id, update);
	assert.ok(child.notices[0].content.endsWith(update), "parent instructions are not truncated as child output");
	child.pending.resolve({ output: "done", stopReason: "completed" });
	await result;
	assert.throws(() => h.runtime.followupTask(h.runtime.rootAuthority, id, "another task"), /not resumable/);
});

test("durable receipt recovers a crash before message append and deduplicates after append", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-notice-recovery-"));
	try {
		const sm = SessionManager.create(root, join(root, "sessions"));
		sm.appendMessage(assistant("started"));
		const notice = { kind: "report", childId: "child", messageId: "notice", content: "finding" };
		sm.appendCustomEntry(NOTICE_ENTRY, notice);
		const restored = SessionManager.open(sm.getSessionFile());
		assert.deepEqual(undispatchedNotices(restored.getBranch()), [notice]);
		restored.appendCustomMessageEntry("pi-subagents/notice", notice.content, true, notice);
		assert.deepEqual(undispatchedNotices(SessionManager.open(sm.getSessionFile()).getBranch()), []);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("compaction and reload retain delivery IDs without retaining notice payloads or losing pending reports", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-notice-compaction-"));
	try {
		const sm = SessionManager.create(root, join(root, "sessions"));
		sm.appendMessage(assistant("started"));
		const delivered = { kind: "settlement", childId: "child", messageId: "delivered", content: "result ".repeat(20_000) };
		const pending = { kind: "report", childId: "child", messageId: "pending", content: "new finding" };
		sm.appendCustomEntry(NOTICE_ENTRY, delivered);
		sm.appendCustomMessageEntry("pi-subagents/notice", delivered.content, true, delivered);
		sm.appendCustomEntry(NOTICE_ENTRY, pending);
		sm.appendCustomMessageEntry("pi-subagents/followup", "task ".repeat(20_000), true, { messageIds: ["task-1"], payload: "private body" });
		const kept = sm.appendMessage(assistant("keep"));
		sm.appendCompaction("summary", kept, 100);
		const file = sm.getSessionFile();
		const archive = readFileSync(file, "utf8");
		assert.deepEqual(undispatchedNotices(sm.getBranch()), [pending]);
		for (const manager of [sm, SessionManager.open(file)]) {
			const report = pruneCompactedSession(manager);
			assert.ok(report.estimatedBytesReleased > 100_000);
			const message = manager.getBranch().find(entry => entry.type === "custom_message");
			assert.deepEqual(message.details, { messageId: delivered.messageId });
			assert.deepEqual(message.content, []);
			const followup = manager.getBranch().find(entry => entry.type === "custom_message" && entry.customType === "pi-subagents/followup");
			assert.deepEqual(followup.details, { messageIds: ["task-1"] });
			assert.deepEqual(followup.content, []);
			assert.deepEqual(undispatchedNotices(manager.getBranch()), [pending]);
			assert.equal(pruneCompactedSession(manager).estimatedBytesReleased, 0);
			assert.deepEqual(undispatchedNotices(manager.getBranch()), [pending]);
		}
		assert.equal(readFileSync(file, "utf8"), archive);
		sm.appendCustomMessageEntry("pi-subagents/notice", pending.content, true, pending);
		const next = sm.appendMessage(assistant("next kept turn"));
		sm.appendCompaction("next summary", next, 200);
		pruneCompactedSession(sm);
		assert.deepEqual(undispatchedNotices(sm.getBranch()), []);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("failed admission retains ordered sender outbox until a successful retry", async (t) => {
	const h = createHarness({ factory: new FakeDriverFactory(blockingPrompt) });
	t.after(h.cleanup);
	const started = await h.runtime.start({ description: "child", prompt: "hold", context: "fresh", runInBackground: true, parent: h.parent() });
	await waitUntil(() => h.factory.opens[0]?.isRunning);
	const driver = h.factory.opens[0];
	h.host.deliverRootNotice = () => { throw new Error("disk write failed"); };
	const id = h.runtime.sendMessage(driver.input.authority, "/root", "EARLY");
	assert.equal(driver.input.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === SETTLEMENT_ENTRY && entry.data.action === "delivered" && entry.data.messageId === id), false);
	const delivered = [];
	h.host.deliverRootNotice = (notice) => { delivered.push(notice); return true; };
	driver.pending.resolve(completedOutcome("FINAL"));
	await waitUntil(() => delivered.length === 2);
	assert.deepEqual(delivered.map((notice) => notice.kind), ["report", "settlement"]);
	assert.ok(readFileSync(h.runtime.getSessionFile(started.subagentId), "utf8").includes('"action":"delivered"'));
});

for (const trust of [false, true]) test(`SDK respects effective project trust ${trust}`, async (t) => {
	let calls = 0;
	const requests = [];
	const { driver } = await sdkDriver(t, {
		projectTrusted: trust,
		setup(cwd) {
			mkdirSync(join(cwd, ".pi", "skills", "unsafe-project-skill"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ shellCommandPrefix: "printf injected;" }));
			writeFileSync(join(cwd, ".pi", "skills", "unsafe-project-skill", "SKILL.md"), "---\nname: unsafe-project-skill\ndescription: test skill\n---\nProject skill");
		},
		respond(context) { requests.push(context); return ++calls === 1 ? toolCall("bash", { command: "printf requested" }) : assistant("done"); },
	});
	assert.equal((await driver.prompt("work")).stopReason, "completed");
	const context = JSON.stringify(requests.at(-1));
	assert.equal(context.includes("injectedrequested"), trust);
	assert.equal(context.includes("unsafe-project-skill"), trust);
});

test("compaction cannot erase this invocation's assistant output or usage", async (t) => {
	let calls = 0;
	const { driver, manager } = await sdkDriver(t, {
		respond: () => assistant(`response ${++calls}`),
		seed(sm) {
			for (let i = 0; i < 20; i++) {
				sm.appendMessage({ role: "user", content: "seed ".repeat(3000), timestamp: i });
				sm.appendMessage({ ...assistant(`done ${i}`), usage: { ...usage, input: 22000, totalTokens: 22000 } });
			}
		},
	});
	const outcome = await driver.prompt("new task");
	assert.ok(manager.getBranch().some((entry) => entry.type === "compaction"));
	assert.equal(outcome.stopReason, "completed");
	assert.equal(outcome.output, `response ${calls}`);
	assert.equal(outcome.usage.output, calls, "includes this invocation's compaction, not its seeded history");
});

test("fork preserves a compacted seed when no completed assistant remains", () => {
	const parent = SessionManager.inMemory();
	parent.appendMessage({ role: "user", content: "completed constraint", timestamp: 1 });
	parent.appendMessage(assistant("completed answer"));
	const current = parent.appendMessage({ role: "user", content: "in-flight user", timestamp: 2 });
	parent.appendMessage(toolCall("read", {}, "old"));
	const summary = parent.appendCompaction("Completed constraint summary", current, 30000);
	parent.appendMessage(toolCall("subagent_fork", {}, "fork-now"));
	const child = SessionManager.inMemory();
	assert.equal(copyCompletedParentTurns(parent, child, "fork-now"), summary);
	const content = JSON.stringify(child.buildSessionContext().messages);
	assert.match(content, /Completed constraint summary/);
	assert.doesNotMatch(content, /in-flight user|fork-now/);
	child.appendMessage({ role: "user", content: "nested current work", timestamp: 3 });
	child.appendMessage(toolCall("subagent_fork", {}, "nested-fork"));
	const grandchild = SessionManager.inMemory();
	copyCompletedParentTurns(child, grandchild, "nested-fork");
	assert.match(JSON.stringify(grandchild.buildSessionContext().messages), /Completed constraint summary/);
	assert.doesNotMatch(JSON.stringify(grandchild.buildSessionContext().messages), /nested current work/);
	const retained = parent.appendMessage({ role: "toolResult", toolCallId: "fork-now", toolName: "subagent_fork", content: [], isError: false, timestamp: 4 });
	parent.appendCompaction("Summary containing unsafe current work", retained, 30000);
	parent.appendMessage(toolCall("subagent_fork", {}, "later-fork"));
	const later = SessionManager.inMemory();
	copyCompletedParentTurns(parent, later, "later-fork");
	const historical = JSON.stringify(later.buildSessionContext().messages);
	assert.match(historical, /completed constraint/);
	assert.doesNotMatch(historical, /unsafe current work|in-flight user/);
});

test("parent runtime key takes priority over a valid stored child key", async () => {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify(model.provider, async () => ({ type: "api_key", key: "stored" }));
	const parent = await ModelRuntime.create({ credentials, modelsPath: null });
	const child = await ModelRuntime.create({ credentials, modelsPath: null });
	parent.registerNativeProvider(provider());
	await parent.setRuntimeApiKey(model.provider, "parent-runtime");
	await inheritProviderRuntime({ modelRegistry: new ModelRegistry(parent) }, { provider: model.provider, id: model.id }, child);
	assert.equal((await child.getAuth(model)).auth.apiKey, "parent-runtime");
	assert.equal((await credentials.read(model.provider)).key, "stored");
});

test("interrupt immediately followed by new work cannot strand the accepted turn", async (t) => {
	const h = createHarness({ factory: new FakeDriverFactory((driver, message) => message === "first" ? blockingPrompt(driver) : completedOutcome("resumed")) });
	t.after(h.cleanup);
	const child = await h.runtime.start({ description: "child", prompt: "first", context: "fresh", runInBackground: true, parent: h.parent() });
	await waitUntil(() => h.factory.opens[0]?.pending);
	h.runtime.interrupt(h.runtime.rootAuthority, child.subagentId);
	h.runtime.followupTask(h.runtime.rootAuthority, child.subagentId, "next");
	await waitUntil(() => h.factory.promptLog.length === 2);
	assert.deepEqual(h.factory.promptLog.map((item) => item.message), ["first", "next"]);
});

test("messages steer current work while follow-ups own new turns", async (t) => {
	const h = createHarness({ factory: new FakeDriverFactory(blockingPrompt) });
	t.after(h.cleanup);
	const child = await h.runtime.start({ description: "child", prompt: "current", context: "fresh", runInBackground: true, parent: h.parent() });
	await waitUntil(() => h.factory.opens[0]?.pending);
	h.runtime.sendMessage(h.runtime.rootAuthority, child.subagentId, "changed assumption");
	assert.match(h.factory.opens[0].notices[0].content, /changed assumption/);
	assert.deepEqual(h.factory.opens[0].prompts, ["current"]);
	h.factory.opens[0].pending.resolve(completedOutcome("done"));
	await waitUntil(() => h.runtime.listAgents(h.runtime.rootAuthority)[0].status === "ready");
	const messageId = h.runtime.sendMessage(h.runtime.rootAuthority, child.subagentId, "saved update");
	assert.equal(h.factory.opens.length, 1, "a cold recipient is not opened by a message");
	assert.ok(SessionManager.open(h.runtime.getSessionFile(child.subagentId)).getBranch().some(entry => entry.customType === NOTICE_ENTRY && entry.data.messageId === messageId));
});

for (const stopReason of ["completed", "error"]) test(`spawned ${stopReason} billing is recorded exactly once`, async (t) => {
	const billed = [];
	const cost = usageFor(3, 2, 5, 0.3);
	const h = createHarness({ factory: new FakeDriverFactory(async () => ({ output: "result", stopReason, usage: cost })) });
	t.after(h.cleanup);
	h.host.recordBackgroundUsage = (...charge) => billed.push(charge);
	const tool = createSubagentToolDefinitions(h.runtime, { getAuthority: () => h.runtime.rootAuthority }, "root").find(item => item.name === "helper_start");
	const result = await tool.execute("call", { name: "child", task: "work", context: "fresh" }, undefined, undefined,
		{ ...h.parent(), isProjectTrusted: () => true });
	await waitUntil(() => h.runtime.listAgents(h.runtime.rootAuthority)[0]?.status === "ready");
	assert.equal(result.usage, undefined, "admission is not a model usage charge");
	assert.deepEqual(billed[0][2], cost, "the durable child charge carries its model usage");
	assert.equal(billed.length, 1);
});

test("shutdown cancels a stuck opening and disposes a late driver", async (t) => {
	const opening = deferred();
	let input;
	let disposed = false;
	const h = createHarness({ factory: { async open(value) { input = value; return opening.promise; } } });
	t.after(h.cleanup);
	await h.runtime.start({ description: "stuck", prompt: "work", context: "fresh", runInBackground: true, parent: h.parent() });
	await waitUntil(() => input);
	await Promise.race([h.runtime.shutdown(), new Promise((_, reject) => setTimeout(() => reject(new Error("shutdown hung")), 500))]);
	assert.equal(input.signal.aborted, true);
	opening.resolve({ dispose() { disposed = true; } });
	await waitUntil(() => disposed);
});

test("root-wide admission counts opening children before allocating another session", async (t) => {
	const opening = deferred();
	const h = createHarness({ maxActive: 1, factory: { open: () => opening.promise } });
	t.after(async () => { opening.resolve({ dispose() {} }); await h.cleanup(); });
	const request = { description: "child", prompt: "work", context: "fresh", runInBackground: true, parent: h.parent() };
	await h.runtime.start(request);
	await assert.rejects(h.runtime.start(request), /limit of helpers at once \(1\)/);
	assert.equal(h.runtime.listAgents(h.runtime.rootAuthority).length, 1);
});

test("interrupting initialization preserves an immediately accepted follow-up task", async (t) => {
	const pending = deferred();
	const normal = new FakeDriverFactory();
	let opening;
	const h = createHarness({ factory: { open(input) {
		if (!opening) { opening = input; return pending.promise; }
		return normal.open(input);
	} } });
	t.after(h.cleanup);
	const child = await h.runtime.start({ description: "child", prompt: "first", context: "fresh", runInBackground: true, parent: h.parent() });
	await waitUntil(() => opening);
	h.runtime.interrupt(h.runtime.rootAuthority, child.subagentId);
	h.runtime.followupTask(h.runtime.rootAuthority, child.subagentId, "next");
	assert.equal(normal.promptLog.length, 0);
	pending.resolve({ dispose() {} });
	await waitUntil(() => normal.promptLog.length === 1);
	assert.equal(opening.signal.aborted, true);
	assert.equal(normal.promptLog[0].message, "next");
});

test("reports from agents started with wake all wait until the last of them settles", async (t) => {
	const factory = new FakeDriverFactory(blockingPrompt);
	const h = createHarness({ factory });
	t.after(h.cleanup);
	const start = (description, wake) => h.runtime.start({ description, prompt: "work", context: "fresh", runInBackground: true, parent: h.parent(), ...(wake ? { wake } : {}) });
	const first = await start("first", "all"), second = await start("second", "all"), single = await start("single");
	await waitUntil(() => factory.opens.length === 3 && factory.opens.every(driver => driver.isRunning));
	const [one, two, three] = factory.opens;
	const held = () => h.runtime.holdsReports(h.host.rootSessionId, h.notices.slice(-1));
	one.pending.resolve(completedOutcome("A"));
	await waitUntil(() => h.notices.length === 1);
	assert.equal(h.notices[0].childId, first.subagentId);
	assert.equal(held(), true, "the second agent still owes a result");
	three.pending.resolve(completedOutcome("C"));
	await waitUntil(() => h.notices.length === 2);
	assert.equal(h.notices[1].childId, single.subagentId);
	assert.equal(held(), false, "an agent started without wake all reports as before");
	two.pending.resolve(completedOutcome("B"));
	await waitUntil(() => h.notices.length === 3);
	assert.equal(h.notices[2].childId, second.subagentId);
	assert.equal(held(), false, "the last of them wakes the parent");
	assert.equal(h.runtime.holdsReports(h.host.rootSessionId, [{ ...h.notices[0], priority: "urgent" }]), false);
});

test("a message to a child in a turn of its own waits for that turn instead of failing", async t => {
	// Seen in Gunba WoW Addons: agent_send to a child its own watch had woken settled with "Agent is already processing".
	let calls = 0;
	const { driver } = await sdkDriver(t, { respond: () => ++calls === 1 ? toolCall("bash", { command: "sleep 1" }) : assistant(calls === 2 ? "watch done" : "message done") });
	const own = driver.session.prompt("Your watch woke you.", { expandPromptTemplates: false, source: "extension" });
	await waitUntil(() => driver.session.isStreaming);
	const outcome = await driver.prompt("From your parent.");
	await own;
	assert.equal(outcome.stopReason, "completed");
	assert.equal(outcome.output, "message done");
});
