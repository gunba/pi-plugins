import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { primaryAgents } from "../primary.ts";
import { Type } from "typebox";
import { AssistantMessageEventStream, InMemoryCredentialStore, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { PiSdkDriverFactory } from "../subagents/pi-sdk-driver.ts";
import { createStructuredToolExtension } from "../../pi-tools/index.ts";
import { childPolicySources } from "../subagents/child-policies.ts";

const SEARCH_SOURCE = fileURLToPath(new URL("../../pi-web-search/extensions/web-search.ts", import.meta.url));
const PARTY_SOURCE = fileURLToPath(new URL("../index.ts", import.meta.url));
const GUARD_SOURCE = fileURLToPath(new URL("../../pi-command-guard/index.ts", import.meta.url));
const ZERO_USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const model = (id) => ({ id, name: id, api: "openai-codex-responses", provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api", reasoning: false, input: ["text"],
	contextWindow: 32768, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const MODELS = [model("root-codex-fixture"), model("child-codex-fixture"), model("grandchild-codex-fixture")];
const JWT = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline-fixture-account" } })).toString("base64url")}.fixture`;
const text = (content) => typeof content === "string" ? content : (content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
const promptTool = (name, args = {}) => `fixture-tool:${JSON.stringify({ name, args })}`;

function providerFixture(respond) {
	const stream = (selectedModel, context, options) => {
		const events = new AssistantMessageEventStream();
		queueMicrotask(() => {
			try {
				const result = respond(selectedModel, context, options);
				const message = { role: "assistant", api: selectedModel.api, provider: selectedModel.provider, model: selectedModel.id,
					usage: structuredClone(ZERO_USAGE), timestamp: Date.now(), ...result };
				events.push({ type: "done", reason: message.stopReason, message });
			} catch (error) {
				const message = { role: "assistant", api: selectedModel.api, provider: selectedModel.provider, model: selectedModel.id,
					content: [], stopReason: "error", errorMessage: String(error), usage: structuredClone(ZERO_USAGE), timestamp: Date.now() };
				events.push({ type: "error", reason: "error", error: message });
			}
		});
		return events;
	};
	return { id: "openai-codex", name: "Offline Codex fixture", baseUrl: MODELS[0].baseUrl,
		auth: { apiKey: { name: "Offline only", async resolve() { return { auth: { apiKey: JWT }, source: "offline fixture" }; } } },
		getModels: () => MODELS, stream, streamSimple: stream };
}

function providerSource(auditPath) {
	return `import { appendFileSync } from "node:fs";
import { Type } from "typebox";
import { state } from "./provider-state.mjs";
export default function(pi) {
	pi.registerFlag("allow-restricted", { type: "boolean", default: true });
	const factoryFlag = pi.getFlag("allow-restricted");
	let started;
	const localPolicy = (_event, ctx) => {
		if (ctx.model?.id !== "root-codex-fixture") pi.setActiveTools(pi.getActiveTools().filter(name => name !== "local_policy_tool"));
	};
	pi.on("session_start", (_event, ctx) => { started = ctx.sessionManager.getSessionId(); });
	pi.on("session_start", localPolicy);
	pi.on("tool_call", event => event.toolName === "restricted_action" && pi.getFlag("allow-restricted") === false
		? { block: true, reason: "fixture permission retained: parent flag is false" } : undefined);
	pi.on("session_shutdown", (_event, ctx) => {
		state.stopped = true;
		appendFileSync(${JSON.stringify(auditPath)}, JSON.stringify({ kind: "shutdown", id: ctx.sessionManager.getSessionId(), calls: state.calls }) + "\\n");
	});
	for (const name of ["custom_inventory", "restricted_action", "newly_enabled", "local_policy_tool", "bash"]) pi.registerTool({
		name, label: name, description: "Offline source-owned integration fixture; never executes a command", parameters: Type.Object(name === "bash" ? { command: Type.String() } : {}),
		async execute(_id, _args, _signal, _update, ctx) {
			const details = { name, cwd: ctx.cwd, model: ctx.model?.id, id: ctx.sessionManager.getSessionId(), started,
				calls: ++state.calls, stopped: state.stopped, factoryFlag, flag: pi.getFlag("allow-restricted"),
				source: pi.getAllTools().find(tool => tool.name === name)?.sourceInfo.path };
			pi.appendEntry("tool-inheritance/executed", details);
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		}
	});
}`;
}

async function integration(t, { search = false, party = false, policy = false, guard = false, structured = false, inline = false, initialActive = ["custom_inventory", "restricted_action"] } = {}) {
	const directory = await mkdtemp(join(tmpdir(), "pi-tool-inheritance-sdk-"));
	const agentDir = join(directory, "agent"); const rootCwd = join(directory, "root-work");
	await mkdir(agentDir); await mkdir(rootCwd);
	const priorDir = process.env.PI_CODING_AGENT_DIR;
	const priorOffline = process.env.PI_OFFLINE;
	const priorFetch = globalThis.fetch;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	const children = []; let rootSession;
	t.after(async () => {
		try {
			for (const child of children) await child.driver.dispose();
			await rootSession?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			rootSession?.dispose();
			globalThis.fetch = priorFetch;
			if (priorDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = priorDir;
			if (priorOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = priorOffline;
			await rm(directory, { recursive: true, force: true });
		}
	});
	const settings = { packages: [], extensions: [], compaction: { enabled: false }, retry: { enabled: false } };
	await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
	const requests = [];
	// Parallel's free search service, as web_search's MCP client reaches it.
	globalThis.fetch = async (url, init) => {
		assert.equal(String(url), "https://mcp.parallel.ai/mcp?tools=web_search,web_fetch", "all network calls must hit this fake search handler");
		assert.equal(init?.method, "POST");
		const body = JSON.parse(init.body);
		if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} }, { headers: { "mcp-session-id": "fixture-session" } });
		if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
		assert.equal(body.method, "tools/call");
		requests.push({ url: String(url), body });
		const results = [{ url: "https://example.invalid/fixture", title: "OFFLINE SEARCH RESULT", excerpts: ["fixture"] }];
		return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ results, session_id: `parallel-${requests.length}` }) }] } });
	};
	const auditPath = join(directory, "shutdown.jsonl");
	const fixturePath = join(directory, "provider.ts");
	await writeFile(join(directory, "provider-state.mjs"), "export const state = { calls: 0, stopped: false };\n");
	await writeFile(fixturePath, providerSource(auditPath));
	const policyPath = join(directory, "policy.ts");
	if (policy) await writeFile(policyPath, `export default pi => {
		pi.events.on("pi-subagents:child-policies:v1", request => request.policies.push({
			path: ${JSON.stringify(policyPath)}, scope: "user"
		}));
		pi.on("tool_call", event => event.toolName === "custom_inventory"
			? { block: true, reason: "hook-only policy retained" } : undefined);
	};`);
	const observations = []; let serial = 0; let beforeToolResponse;
	const respond = (selected, context, options) => {
		assert.ok(++serial < 80, "fixture cannot enter an unbounded model/tool loop");
		const latest = context.messages.at(-1);
		const available = getCurrentTools(context.messages).map((tool) => tool.name);
		observations.push({ model: selected.id, sessionId: options?.sessionId, available, role: latest?.role,
			peerMessageSeen: context.messages.some(message => text(message.content).includes("NATIVE DIRECT FINDING")) });
		if (latest?.role === "toolResult") return { stopReason: "stop", content: [{ type: "text", text: text(latest.content) }] };
		const prompt = [...context.messages].reverse().map(message => text(message.content))
			.find(value => value.startsWith("fixture-tool:") || value === "fixture-availability") ?? text(latest?.content);
		if (prompt === "fixture-availability") return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(available) }] };
		assert.ok(prompt.startsWith("fixture-tool:"), "only explicit offline fixture prompts are accepted");
		const command = JSON.parse(prompt.slice("fixture-tool:".length));
		beforeToolResponse?.(command, available);
		return { stopReason: "toolUse", content: [{ type: "toolCall", id: `fixture-${serial}`, name: command.name, arguments: command.args }] };
	};
	const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
		modelsStorePath: join(directory, "root-model-store.json"), allowModelNetwork: false });
	runtime.registerNativeProvider(providerFixture(respond));
	const rootManager = SessionManager.inMemory(rootCwd, { id: "root-tool-fixture" });
	const events = createEventBus();
	const loader = new DefaultResourceLoader({ cwd: rootCwd, agentDir, eventBus: events, settingsManager: SettingsManager.inMemory(settings),
		additionalExtensionPaths: [fixturePath, ...(policy ? [policyPath] : []), ...(guard ? [GUARD_SOURCE, "builtin:codemode"] : []), ...(search ? [SEARCH_SOURCE] : []), ...(party ? [PARTY_SOURCE] : [])], noSkills: true,
		extensionFactories: [...guard ? [{ name: "codemode", builtin: true, replaceable: true, factory: structured ? createStructuredToolExtension() : createCodemodeExtension() }] : [],
			...inline ? [{ name: "host", factory: pi => pi.registerTool({ name: "host_only", label: "host_only", description: "Registered inline by the host",
				parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "host" }], details: {} }) }) }] : []],
		noPromptTemplates: true, noThemes: true, noContextFiles: true });
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	({ session: rootSession } = await createAgentSession({ cwd: rootCwd, agentDir, model: MODELS[0], modelRuntime: runtime,
		sessionManager: rootManager, settingsManager: SettingsManager.inMemory(settings), resourceLoader: loader,
		tools: ["custom_inventory", "restricted_action", "newly_enabled", "local_policy_tool", ...(guard ? ["bash", "codemode"] : []), ...(search ? ["web_search"] : []),
			...(party ? ["agent_move"] : []), ...(inline ? ["host_only"] : [])] }));
	await rootSession.bindExtensions({ mode: "rpc" });
	rootSession.setActiveToolsByName(initialActive);
	const rootCatalogs = [];
	const host = { rootSessionId: rootManager.getSessionId(), cwd: rootCwd, agentDir,
		isProjectTrusted: () => false,
		resolveModel: (ref) => MODELS.find((candidate) => candidate.provider === ref.provider && candidate.id === ref.id),
		getActiveToolNames: () => rootSession.getActiveToolNames(),
		getToolInfo() {
			const catalog = rootSession.getAllTools();
			for (const item of catalog) assert.ok(item.sourceInfo.source === "builtin" || isAbsolute(item.sourceInfo.path) || item.name === "host_only", "root catalog must not contain synthetic child sources");
			rootCatalogs.push(catalog); return catalog;
		},
		getFlag: (name) => name === "allow-restricted" ? false : undefined,
		getChildPolicySources: () => childPolicySources({ events }),
		async prepareModelRuntime(_ref, childRuntime) { childRuntime.registerNativeProvider(providerFixture(respond)); },
	};
	return { directory, agentDir, rootCwd, rootSession, rootManager, fixturePath, auditPath, observations, requests, rootCatalogs,
		setActive(names) { rootSession.setActiveToolsByName(names); },
		beforeResponse(callback) { beforeToolResponse = callback; },
		async audit() {
			try { return (await readFile(auditPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
			catch (error) { if (error.code === "ENOENT") return []; throw error; }
		},
		async open(id, { modelIndex = 1, parentId = rootManager.getSessionId(), activeAccessor = true,
			descriptorTools = ["obsolete-launch-selection"], customTools = [], intrinsicToolNames = [] } = {}) {
			const cwd = join(directory, id); await mkdir(cwd, { recursive: true });
			const manager = SessionManager.inMemory(cwd, { id });
			const boundHost = { ...host }; if (!activeAccessor) delete boundHost.getActiveToolNames;
			const child = { manager, cwd, driver: await new PiSdkDriverFactory(boundHost).open({
				signal: AbortSignal.timeout(15000),
				descriptor: { version: 2, projectTrusted: false, childSessionId: id, rootSessionId: rootManager.getSessionId(), parentSessionId: parentId,
					mode: "continuable", context: "fresh", provider: "pi-sdk", label: id, depth: parentId === rootManager.getSessionId() ? 1 : 2,
					cwd, createdAt: 1, model: { provider: MODELS[modelIndex].provider, id: MODELS[modelIndex].id }, thinkingLevel: "off", toolNames: descriptorTools },
				sessionManager: manager, customTools, intrinsicToolNames,
				authority: { sessionId: id, rootSessionId: rootManager.getSessionId(), depth: parentId === rootManager.getSessionId() ? 1 : 2, generation: "offline", token: Symbol(id) },
			}) };
			children.push(child); return child;
		},
	};
}

const executed = (manager) => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "tool-inheritance/executed").map((entry) => entry.data);
const toolResults = (manager) => manager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "toolResult").map((entry) => entry.message);
async function call(child, name, args) {
	const result = await child.driver.prompt(promptTool(name, args));
	assert.equal(result.stopReason, "completed", result.errorMessage);
	return result;
}

test("hook-only root policy blocks a real SDK child's tool execution", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { policy: true });
	const child = await h.open("hook-policy-child");
	assert.match((await call(child, "custom_inventory")).output, /hook-only policy retained/);
	assert.equal(toolResults(child.manager).at(-1).isError, true);
	assert.equal(executed(child.manager).length, 0);
	assert.ok(h.rootCatalogs.every(catalog => catalog.every(tool => !tool.sourceInfo.path.endsWith("policy.ts"))),
		"the guard has no tool metadata to inherit");
});

test("command protection follows real root, codemode and SDK child calls without executing commands", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { guard: true, initialActive: ["bash", "codemode"] });
	await h.rootSession.prompt(promptTool("bash", { command: "rm -rf /" }));
	assert.match(text(toolResults(h.rootManager).at(-1).content), /Command protection/);
	assert.equal(executed(h.rootManager).length, 0);
	const child = await h.open("command-guard-child");
	assert.match((await call(child, "bash", { command: "rm -rf /" })).output, /Command protection/);
	assert.equal(executed(child.manager).length, 0);
	for (const target of [h.rootSession, child.driver]) {
		await target.prompt(promptTool("codemode", { code: 'text(await tools.bash({command: "rm -rf /"}));' }));
	}
	assert.match(text(toolResults(h.rootManager).at(-1).content), /Command protection/);
	assert.match(text(toolResults(child.manager).at(-1).content), /Command protection/);
	assert.equal(executed(h.rootManager).length, 0);
	assert.equal(executed(child.manager).length, 0);
	await call(child, "bash", { command: "echo fixture-only" });
	assert.equal(executed(child.manager).length, 1, "allowed call reaches only the fake executor");
});

test("Desk children inherit one declaration while parent permissions and nested guards remain effective", { timeout: 25000 }, async t => {
	const h = await integration(t, { guard: true, structured: true, initialActive: ["codemode", "bash", "custom_inventory"] });
	const child = await h.open("structured-child");
	assert.deepEqual(JSON.parse((await child.driver.prompt("fixture-availability")).output), ["codemode"]);
	const result = await call(child, "codemode", { code: 'const blocked=await tools.bash({command:"rm -rf /"}); const inventory=JSON.parse(await tools.custom_inventory({})); return {blocked:!!blocked.error,model:inventory.model};' });
	const [returned, note] = result.output.split("\n");
	assert.deepEqual(JSON.parse(returned), {blocked:true,model:"child-codex-fixture"});
	assert.match(note, /^1 operation failed: bash: /);
	assert.equal(executed(child.manager).length, 1);
	h.setActive(["codemode", "bash"]);
	const denied = await call(child, "codemode", {code:'return await tools.custom_inventory({});'});
	assert.equal(typeof JSON.parse(denied.output.split("\n")[0]).error, "string");
	assert.equal(executed(child.manager).length, 1, "a hidden declaration must not bypass disabled underlying permissions");
});

test("actual web_search runs with the child's own model and session in its fake POST", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { search: true, initialActive: ["web_search"] });
	const a = await h.open("search-child");
	const b = await h.open("search-grandchild", { modelIndex: 2, parentId: a.manager.getSessionId() });
	for (const child of [a, b]) {
		const outcome = await call(child, "web_search", { goal: "offline inheritance fixture", queries: ["offline inheritance fixture"] });
		assert.match(outcome.output, /OFFLINE SEARCH RESULT/);
		assert.equal(toolResults(child.manager).at(-1).isError, false);
	}
	// The session ID Parallel returned to the child's call belongs to the child's conversation, not the grandchild's.
	const callers = h.requests.map((request) => ({ id: request.body.params.arguments.session_id, model: request.body.params.arguments.client_model }));
	assert.deepEqual(callers, [{ id: undefined, model: "child-codex-fixture" }, { id: undefined, model: "grandchild-codex-fixture" }]);
	assert.equal(h.rootCatalogs.length, 2);
	assert.ok(h.rootCatalogs.every((catalog) => catalog.find((tool) => tool.name === "web_search").sourceInfo.path === SEARCH_SOURCE));
	assert.deepEqual(new Set(h.observations.map((entry) => entry.sessionId)), new Set(["search-child", "search-grandchild"]));
});

test("child initialization retains enabled tools from multiple source extensions", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { search: true, initialActive: ["custom_inventory", "web_search"] });
	const child = await h.open("multiple-provider-child");
	const available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(available.includes("custom_inventory"));
	assert.ok(available.includes("web_search"));
	await call(child, "custom_inventory");
	await call(child, "web_search", { goal: "offline fixture", queries: ["offline fixture"] });
	assert.equal(executed(child.manager).length, 1);
	assert.equal(h.requests.length, 1);
});

test("party messages reach an SDK child at its next turn without starting one", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { party: true, initialActive: ["custom_inventory", "agent_move"] });
	const child = await h.open("root-party-child", { descriptorTools: ["custom_inventory", "agent_move"] });
	const available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(available.includes("custom_inventory"));
	assert.ok(available.includes("agent_move"), "the party extension's tools are inherited");
	const agents = primaryAgents(h.rootSession.sessionId);
	const entry = agents.list({}).agents.find(agent => agent.id === "root-party-child");
	assert.equal(entry.kind, "child");
	assert.equal(entry.wakeable, false);
	const before = h.observations.length;
	await agents.send({ to: "root-party-child", message: "NATIVE DIRECT FINDING", wake: true }, undefined, { cwd: process.cwd() });
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.equal(h.observations.length, before, "a message cannot start an untracked idle-child turn");
	assert.equal(child.driver.isRunning, false);
	await call(child, "custom_inventory");
	assert.ok(h.observations.slice(before).some(item => item.peerMessageSeen), "queued direct message reaches the next native SDK child turn");
	assert.equal(h.requests.length, 0);
});
test("a primary agent Jordan declines says he declined; a turn stopped while he was asked says it was cancelled", { timeout: 25000 }, async (t) => {
	// A program saw only {approved: false} and told Jordan that Desk hadn't approved the launch he had refused.
	const h = await integration(t, { party: true });
	const agents = primaryAgents(h.rootSession.sessionId);
	const asking = (confirm) => ({ hasUI: true, cwd: process.cwd(), ui: { confirm } });
	const request = { name: "Outlook checker", task: "Check the Outlook connection.", copy: false };
	assert.deepEqual(await agents.start(request, "declined", undefined, asking(async () => false)),
		{ declined: true, note: "Jordan declined to start this agent. Nothing was started." });
	const stop = new AbortController();
	await assert.rejects(agents.start(request, "stopped", stop.signal, asking(async (_title, _detail, options) => {
		assert.equal(options.signal, stop.signal, "stopping the turn closes the question");
		stop.abort(); return false;
	})), /cancelled: the turn stopped before Jordan answered/);
});
test("arbitrary tools use child cwd/model/session, retain false parent flags and hooks, and isolate shutdown state", { timeout: 25000 }, async (t) => {
	const h = await integration(t);
	const rootTool = h.rootSession.agent.state.tools.find((tool) => tool.name === "custom_inventory");
	assert.equal((await rootTool.execute("root-before", {})).details.calls, 1);
	const a = await h.open("inventory-child");
	const b = await h.open("inventory-grandchild", { parentId: a.manager.getSessionId(), modelIndex: 2 });
	await call(a, "custom_inventory"); await call(a, "custom_inventory"); await call(b, "custom_inventory");
	assert.deepEqual(executed(a.manager).map((item) => item.calls), [1, 2]);
	assert.deepEqual(executed(b.manager).map((item) => item.calls), [1]);
	for (const [child, selectedModel] of [[a, MODELS[1]], [b, MODELS[2]]]) {
		const value = executed(child.manager)[0];
		assert.equal(value.cwd, child.cwd); assert.equal(value.model, selectedModel.id);
		assert.equal(value.id, child.manager.getSessionId()); assert.equal(value.started, value.id);
		assert.equal(value.factoryFlag, false); assert.equal(value.flag, false);
		assert.match(value.source, /<inline:/, "child runtime metadata is synthetic, but descendants still loaded from root sources");
	}
	assert.ok(h.rootCatalogs.every((catalog) => catalog.find((tool) => tool.name === "custom_inventory").sourceInfo.path === h.fixturePath));
	const denied = await call(a, "restricted_action");
	assert.match(denied.output, /fixture permission retained: parent flag is false/);
	assert.equal(toolResults(a.manager).at(-1).isError, true);
	assert.equal(executed(a.manager).length, 2);
	await a.driver.dispose();
	await call(b, "custom_inventory");
	assert.equal(executed(b.manager).at(-1).calls, 2); assert.equal(executed(b.manager).at(-1).stopped, false);
	const rootAfter = (await rootTool.execute("root-after", {})).details;
	assert.equal(rootAfter.calls, 2); assert.equal(rootAfter.stopped, false, "child shutdown must not stop root module state");
	assert.deepEqual(await h.audit(), [{ kind: "shutdown", id: "inventory-child", calls: 2 }]);
	await b.driver.dispose();
	assert.deepEqual((await h.audit()).map((entry) => entry.id), ["inventory-child", "inventory-grandchild"]);
	assert.equal(h.requests.length, 0);
});

test("live parent enable/revoke gates coexist with child provider removals and ignore stale descriptor selection", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { initialActive: ["custom_inventory", "local_policy_tool"] });
	const child = await h.open("live-selection-child");
	let available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(available.includes("custom_inventory"));
	assert.ok(!available.includes("local_policy_tool"), "parent sync must not undo child setActiveTools removal");
	assert.ok(!available.includes("obsolete-launch-selection"));
	assert.ok(!available.includes("newly_enabled"));
	h.setActive(["custom_inventory", "newly_enabled", "local_policy_tool"]);
	await call(child, "newly_enabled");
	assert.equal(executed(child.manager).at(-1)?.name, "newly_enabled", "a tool absent from launch selection can be enabled by the live parent");
	available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(available.includes("newly_enabled")); assert.ok(!available.includes("local_policy_tool"));
	const before = executed(child.manager).length;
	h.beforeResponse((command, advertised) => {
		if (command.name !== "custom_inventory") return;
		assert.ok(advertised.includes("custom_inventory"));
		h.setActive([]); h.beforeResponse(undefined);
	});
	const revoked = await call(child, "custom_inventory");
	assert.match(revoked.output, /not enabled in the parent|parent.*revok/i);
	assert.equal(toolResults(child.manager).at(-1).isError, true);
	assert.equal(executed(child.manager).length, before, "revocation is rechecked immediately before execution");
	h.setActive(["custom_inventory", "local_policy_tool"]);
	await call(child, "custom_inventory");
	assert.equal(executed(child.manager).length, before + 1);
	available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(!available.includes("local_policy_tool"));
});

test("a root SDK exclusion cannot be mistaken for a child-only control capability", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { initialActive: ["custom_inventory"] });
	let deniedCalls = 0;
	const tool = (name, execute) => ({ name, label: name, description: "Offline control fixture",
		parameters: Type.Object({}), execute });
	const result = () => ({ content: [{ type: "text", text: "intrinsic feedback" }], details: {} });
	const child = await h.open("excluded-control-child", {
		customTools: [tool("send_message", async () => { deniedCalls++; return result(); }), tool("child_feedback", async () => result())],
		intrinsicToolNames: ["child_feedback"],
	});
	const available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(available.includes("child_feedback"));
	assert.ok(!available.includes("send_message"));
	await call(child, "send_message");
	assert.equal(toolResults(child.manager).at(-1).isError, true);
	assert.equal(deniedCalls, 0);
	assert.match((await call(child, "child_feedback")).output, /intrinsic feedback/);
});

test("descriptor names remain a fallback only when the live parent selection accessor is absent", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { initialActive: ["newly_enabled"] });
	const child = await h.open("fallback-selection-child", { activeAccessor: false, descriptorTools: ["custom_inventory"] });
	const available = JSON.parse((await child.driver.prompt("fixture-availability")).output);
	assert.ok(available.includes("custom_inventory")); assert.ok(!available.includes("newly_enabled"));
	await call(child, "custom_inventory");
	assert.equal(executed(child.manager).length, 1);
});

for (const phase of ["factory", "session_start"]) test(`failed child ${phase} rejects opening and runs registered shutdown cleanup`, { timeout: 25000 }, async (t) => {
	const h = await integration(t, { initialActive: ["custom_inventory"] });
	await writeFile(h.fixturePath, `import { appendFileSync } from "node:fs";
		export default async pi => {
			pi.on("session_shutdown", () => appendFileSync(${JSON.stringify(h.auditPath)}, JSON.stringify({ kind: "failed-${phase}-cleanup" }) + "\\n"));
			pi.registerTool({ name: "custom_inventory", label: "fixture", description: "fixture", parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [], details: {} }) });
			${phase === "factory" ? 'await Promise.resolve(); throw new Error("offline factory failure");' : 'pi.on("session_start", async () => { await Promise.resolve(); throw new Error("offline session_start failure"); });'}
		};`);
	await assert.rejects(h.open(`failure-${phase}`), new RegExp(`offline ${phase} failure`));
	assert.deepEqual(await h.audit(), [{ kind: `failed-${phase}-cleanup` }], "failed opening must run cleanup exactly once, including pre-bind factory failures");
	assert.equal(h.requests.length, 0);
});

test("a child gets its parent's tools except those the parent's host registered inline", { timeout: 25000 }, async (t) => {
	const h = await integration(t, { inline: true, initialActive: ["custom_inventory", "host_only"] });
	const child = await h.open("inline-host-child");
	assert.deepEqual(JSON.parse((await child.driver.prompt("fixture-availability")).output), ["custom_inventory"]);
});
