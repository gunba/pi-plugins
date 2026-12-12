import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { stream, streamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { buildSessionProjection, createEventBus } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";
import { identity } from "./fixtures.mjs";
import { codexIdentity } from "../extensions/identity.ts";
import { saveUserAgent } from "../extensions/settings.ts";
import { requireCodexWire } from "../extensions/required.ts";
import { effectiveReasoningEffort } from "../extensions/model-shape.ts";
import persistentTools from "../extensions/persistent-tools.ts";
import { SIDE_REQUEST_HEADER } from "../../pi-compaction-context/extensions/brief.ts";

const model = { id: "gpt-6-astra", name: "Astra", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api",
  reasoning: true, input: ["text"], cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 1000 };
const jwt = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "FAKE ACCOUNT" } })).toString("base64url")}.x`;

function harness(t, mode = "codex", savedDefault) {
  const directory = mkdtempSync(join(tmpdir(), "pi-wire-ext-"));
  const old = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = directory;
  t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; rmSync(directory, { recursive: true, force: true }); });
  const events = new Map(), commands = new Map(), flags = new Map([["codex-wire", mode], ["codex-wire-version", identity.version], ["codex-wire-transport", "sse"], ["codex-wire-user-agent", identity.userAgent]]);
  if (mode === null) flags.delete("codex-wire");
  if (savedDefault) {
    mkdirSync(join(directory, "codex-wire"), { recursive: true });
    writeFileSync(join(directory, "codex-wire", "default-mode"), savedDefault);
  }
  const original = { id: "openai-codex", name: "OpenAI Codex", stream, streamSimple, getModels: () => [model] };
  let provider = original;
  const entries = [], published = [];
  const on = (name, fn) => {
    const previous = events.get(name);
    events.set(name, (...args) => {
      const result = previous?.(...args);
      // Pi hands each context handler the messages the one before it returned.
      const input = value => (name === "context" || name === "context_with_system") && value?.messages ? [{ ...args[0], messages: value.messages }, ...args.slice(1)] : args;
      const next = value => value?.cancel ? value : fn(...input(value)) ?? value;
      return result?.then ? result.then(next) : next(result);
    });
  };
  const bus = createEventBus();
  const api = { sendMessage() {}, events: { ...bus, emit(name, data) { published.push({ name, data }); bus.emit(name, data); } }, appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }), registerFlag() {}, getFlag: name => flags.get(name), on, registerCommand: (name, command) => commands.set(name, command), registerProvider: next => { provider = next; } };
  const notices = [];
  const ctx = { model, ui: { notify: text => notices.push(text), setStatus() {} }, modelRegistry: { getProvider: () => provider, getRegisteredNativeProvider: () => provider, isUsingOAuth: () => true }, sessionManager: { getSessionId: () => "pi-thread", getBranch: () => entries, buildSessionProjection: () => buildSessionProjection(entries) }, isIdle: () => true };
  const tools = new Map(); let active = [];
  Object.assign(api, { registerTool: tool => tools.set(tool.name, tool), getActiveTools: () => active, setActiveTools: names => { active = names; },
    getThinkingLevel: () => "high" });
  // SessionManager.appendCustomMessageEntry
  api.sendMessage = ({ customType, content, display, details }) => entries.push({ type: "custom_message", customType, content, display, details, timestamp: new Date().toISOString() });
  extension(api);
  const wireTools = [...tools.keys()];
  persistentTools(api);
  events.get("session_start")({}, ctx);
  t.after(() => events.get("session_shutdown")({}, ctx));
  return { directory, events, commands, ctx, original, flags, notices, published, bus, provider: () => provider, tools, entries, active: () => active, wireTools };
}

function decode(init) {
  const encoding = new Headers(init.headers).get("content-encoding");
  if (encoding === "zstd") return JSON.parse(zstdDecompressSync(init.body).toString());
  if (encoding === "gzip") return JSON.parse(gunzipSync(init.body).toString());
  return JSON.parse(init.body);
}

test("Codex controls and wire status disappear on a Claude model", async t => {
  const h = harness(t), views = [], statuses = [];
  h.ctx.mode = "rpc";
  h.ctx.ui.setStatus = (_id, value) => statuses.push(value);
  h.bus.on("pi-ui/discover-v2", probe => { probe.presentation = { publish: (_id, value) => views.push(value), runCommand() {} }; });
  const originalEmit = h.events.get("model_select");
  h.ctx.model = model;
  await originalEmit({}, h.ctx);
  assert.match(statuses.at(-1), /wire:/);
  h.ctx.model = { provider: "anthropic", api: "anthropic-messages", id: "claude-fixture" };
  await originalEmit({}, h.ctx);
  assert.equal(statuses.at(-1), undefined);
  assert.equal(views.at(-1), undefined);
});

test("a Codex refusal after switching from Claude waits for the Codex reset", async t => {
  const now = Date.UTC(2026, 11, 1);
  t.mock.method(Date, "now", () => now);
  const h = harness(t);
  h.ctx.ui.theme = { fg: (_color, text) => text };
  h.bus.on("pi-watch/start", request => { request.result = Promise.resolve({ id: "w1", text: "Watching" }); });
  h.bus.emit("pi-codex-wire:allowance", { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-after-seconds": "600" });
  h.ctx.model = { provider: "anthropic", id: "claude-fixture", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
  await h.events.get("model_select")({}, h.ctx);
  await h.events.get("after_provider_response")({ status: 200, headers: {
    "anthropic-ratelimit-unified-5h-utilization": "0.95",
    "anthropic-ratelimit-unified-5h-reset": String(now / 1000 + 14400),
  } }, h.ctx);
  h.ctx.model = model;
  await h.events.get("model_select")({}, h.ctx);
  await h.events.get("agent_end")({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" }] }, h.ctx);
  await h.events.get("agent_settled")({ aborted: false }, h.ctx);
  const watch = h.published.find(event => event.name === "pi-watch/start");
  assert.equal(watch.data.params.until, "2026-12-01T00:11:00.000Z");
});

test("inherited child allowance cannot replace the parent's account limits", async t => {
  const h = harness(t);
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id }] });
    return new Response('data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream", "x-codex-secondary-used-percent": "95", "x-codex-secondary-window-minutes": "10080" } });
  };
  const response = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, sessionId: "pinned-child", fetch: fetcher }).result();
  assert.equal(response.stopReason, "stop", response.errorMessage);
  assert.equal(h.published.filter(event => event.name === "pi-codex-wire:allowance").length, 0,
    "a child can use a different subscription from its parent");
});

test("the SDK header deadline cancels Wire catalog loading before inference", async t => {
  const h = harness(t);
  let catalogAborted = false, inferenceRequests = 0;
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 250);
        init.signal.addEventListener("abort", () => {
          clearTimeout(timer); catalogAborted = true; reject(init.signal.reason);
        }, { once: true });
      });
      return Response.json({ models: [{ slug: model.id }] });
    }
    inferenceRequests++;
    return new Response('data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  const response = await h.provider().streamSimple(model, { messages: [] }, {
    apiKey: jwt, timeoutMs: 30, maxRetries: 0, fetch: fetcher,
  }).result();
  assert.equal(catalogAborted, true, "the supplied-fetch deadline must reach the catalog request");
  assert.equal(inferenceRequests, 0, "an expired attempt must not reach inference");
  assert.equal(response.stopReason, "error");
  assert.match(response.errorMessage, /headers timed out/);
});

test("Codex requests readable summaries even when the catalog default is none", async t => {
  const h = harness(t), summaries = [];
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id,
      supports_reasoning_summaries: true, supports_reasoning_summary_parameter: true, default_reasoning_summary: "none" }] });
    const summary = decode(init).reasoning.summary;
    summaries.push(summary);
    const item = { type: "reasoning", id: "rs_summary", summary: [{ type: "summary_text", text: "Checking the assumptions." }], encrypted_content: "OPAQUE" };
    const events = summary ? [
      { type: "response.created", response: { id: "summary" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, summary: [] } },
      { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Checking the assumptions." },
      { type: "response.output_item.done", output_index: 0, item },
    ] : [];
    events.push({ type: "response.completed", response: { id: "summary", status: "completed", output: summary ? [item] : [] } });
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, reasoning: "medium", fetch: fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(summaries[0], "auto");
  assert.equal(result.content.find(block => block.type === "thinking")?.thinking, "Checking the assumptions.");
  assert.match(result.content[0].thinkingSignature, /OPAQUE/, "readable summaries do not replace replay state");
  await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, reasoningSummary: "none", fetch: fetcher }).result();
  assert.equal(summaries[1], undefined, "an explicit caller choice still wins");
  h.ctx.mode = "rpc";
  await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, reasoning: "medium", fetch: fetcher }).result();
  assert.equal(summaries[2], "detailed", "Desk requests detailed summaries");
  await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, reasoningSummary: "auto", fetch: fetcher }).result();
  assert.equal(summaries[3], "auto", "Desk preserves an explicit summary choice");
});

for (const lite of [false, true]) test(`idless provider output keeps native IDs across saved replay (Lite=${lite})`, async t => {
  const h = harness(t), requests = [];
  const items = [
    { type: "reasoning", summary: [], encrypted_content: "opaque" },
    { type: "message", id: "", role: "assistant", content: [{ type: "output_text", text: "Working." }], phase: "commentary" },
    { type: "function_call", id: null, call_id: "call_idless", name: "bash", arguments: '{"command":"printf parity"}' },
  ];
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id, use_responses_lite: lite }] });
    requests.push(decode(init));
    const events = [{ type: "response.created", response: { id: "idless" } }];
    if (requests.length === 1) items.forEach((item, output_index) => {
      events.push({ type: "response.output_item.added", output_index, item });
      events.push({ type: "response.output_item.done", output_index, item });
    });
    events.push({ type: "response.completed", response: { id: "idless", status: "completed", output: [] } });
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const user = { role: "user", content: "Check parity", timestamp: 1000 };
  const result = await h.provider().streamSimple(model, { messages: [user] }, { apiKey: jwt, fetch: fetcher }).result();
  assert.equal(result.stopReason, "toolUse", result.errorMessage);
  const saved = JSON.parse(JSON.stringify(result));
  const reasoningId = JSON.parse(saved.content[0].thinkingSignature).id;
  const messageId = JSON.parse(saved.content[1].textSignature).id;
  const callId = saved.content[2].id.split("|")[1];
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  for (const [id, prefix] of [[reasoningId, "rs"], [messageId, "msg"], [callId, "fc"]]) assert.match(id, new RegExp(`^${prefix}_${uuid}$`));
  const context = { messages: [user, saved, { role: "toolResult", toolCallId: saved.content[2].id,
    toolName: "bash", content: [{ type: "text", text: "parity" }], timestamp: 2000, isError: false }] };
  for (let repeat = 0; repeat < 2; repeat++) {
    const replay = await h.provider().streamSimple(model, context, { apiKey: jwt, fetch: fetcher }).result();
    assert.equal(replay.stopReason, "stop", replay.errorMessage);
    const input = requests.at(-1).input;
    assert.equal(input.find(item => item.type === "reasoning").id, reasoningId);
    assert.equal(input.find(item => item.role === "assistant").id, messageId);
    assert.equal(input.find(item => item.type === "function_call").id, callId);
    assert.equal(input.find(item => item.type === "function_call_output").call_id, "call_idless");
  }
});

test("latest release identity reaches both catalog and inference before any model request", async t => {
  const h = harness(t), requests = [];
  h.flags.delete("codex-wire-version");
  await h.commands.get("codex-wire").handler("reconnect", h.ctx);
  const fetcher = async (url, init) => {
    requests.push(String(url));
    const headers = new Headers(init.headers);
    if (String(url).startsWith("https://api.github.com/")) {
      assert.equal(headers.has("authorization"), false);
      assert.equal(headers.has("chatgpt-account-id"), false);
      return Response.json({ tag_name: "rust-v0.164.0", draft: false, prerelease: false });
    }
    assert.equal(headers.get("version"), "0.164.0");
    assert.match(headers.get("user-agent"), /^codex_cli_rs\/0\.164\.0 /);
    if (String(url).includes("/models?")) {
      assert.equal(new URL(url).searchParams.get("client_version"), "0.164.0");
      return Response.json({ models: [{ slug: model.id }] });
    }
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(requests.length, 3);
  assert.match(requests[0], /api.github.com/);
  assert.match(requests[1], /client_version=0.164.0/);
});

test("Desk sends the catalog's Codex introduction once and preserves Pi instructions", async t => {
  const h = harness(t);
  h.ctx.mode = "rpc";
  const intro = "You are Codex, an agent based on GPT-6. You and the user share one workspace, and your job is to collaborate with them until their intended goal is completely handled.";
  const piPrompt = "You are an expert coding assistant operating inside pi.\n\n<rules>Keep the project rules.</rules>";
  const sent = [];
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id,
      use_responses_lite: true, model_messages: { instructions_template: intro + "\n\n# Native-only policy\nDo not copy this section." } }] });
    sent.push(decode(init));
    return new Response('data: {"type":"response.completed","response":{"id":"intro","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  for (const [prompt, additionalTools] of [[piPrompt, false], [intro + "\n\n" + piPrompt, true]]) {
    const result = await h.provider().streamSimple({ ...model, compat: { supportsAdditionalTools: additionalTools } },
      { messages: [{ role: "system", content: prompt, timestamp: Date.now() }],
        tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }] },
      { apiKey: jwt, reasoning: "medium", fetch: fetcher }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
  }
  for (const body of sent) {
    const messages = body.input.filter(item => item.type === "message" && item.role === "developer");
    assert.equal(messages.length, 1, "keep the initial prompt and introduction in one base item");
    assert.equal(messages[0].content[0].text, intro + "\n\n" + piPrompt);
    assert.equal(body.reasoning.summary, "detailed");
    assert.equal(body.reasoning.effort, "medium");
    assert.equal(body.instructions, undefined, "Lite receives its prompt as a developer message");
  }
});

test("native turn metadata reports inline effort rather than the cache-stable default", async t => {
  const h = harness(t);
  let nativeBody, sent, metadata;
  const result = await h.provider().streamSimple({ ...model,
    thinkingLevelMap: { off: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
    compat: { supportsMidConvoEffort: true } },
    { systemPrompt: "Fixture", messages: [{ role: "user", content: "Continue", timestamp: 1 }] }, {
      apiKey: jwt, reasoning: "xhigh",
      onPayload: body => { nativeBody = structuredClone(body); },
      fetch: async (url, init) => {
        if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id, use_responses_lite: true }] });
        sent = decode(init);
        metadata = JSON.parse(new Headers(init.headers).get("x-codex-turn-metadata"));
        return new Response('data: {"type":"response.completed","response":{"id":"effort","status":"completed","output":[]}}\n\n',
          { headers: { "content-type": "text/event-stream" } });
      },
    }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(metadata.reasoning_effort, "xhigh");
  assert.deepEqual(sent.input.filter(item => item.type === "configuration_update"),
    nativeBody.input.filter(item => item.type === "configuration_update"));
  assert.equal(sent.reasoning.effort, nativeBody.reasoning.effort);
});

test("failed manual reactivation remains fail-closed rather than restoring stock Codex", async t => {
  const h = harness(t);
  h.ctx.sessionManager.getBranch = () => { throw new Error("fixture activation failure"); };
  await h.commands.get("codex-wire").handler("reconnect", h.ctx);
  assert.notEqual(h.provider(), h.original);
  assert.throws(() => h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt }), /Wire activation failed/);
  assert.throws(() => requireCodexWire("pi-thread"), /Codex Wire provider is unavailable/);
});

test("prewarm is off by default and command changes persist independently of mandatory Wire", async t => {
  const h = harness(t);
  await h.commands.get("codex-wire").handler("status", h.ctx);
  assert.match(h.notices.at(-1), /Prewarm: off/);
  await h.commands.get("codex-wire").handler("prewarm on", h.ctx);
  h.events.get("session_shutdown")({}, h.ctx);
  h.events.get("session_start")({}, h.ctx);
  await h.commands.get("codex-wire").handler("status", h.ctx);
  assert.match(h.notices.at(-1), /Prewarm: on/);
  await h.commands.get("codex-wire").handler("prewarm off", h.ctx);
  requireCodexWire("pi-thread");
  assert.equal(readFileSync(join(h.directory, "codex-wire", "prewarm"), "utf8").trim(), "off");
});

test("Persistent mode, where the catalog offers it, sends Codex's effort and its instructions and adds the clock", async t => {
  const h = harness(t), bodies = [];
  // A helper loads the extension file of each of its parent's tools; loading index.ts would replace the Codex provider
  // it is bound to, and every helper failed to start in Desk 0.5.473.
  assert.deepEqual(h.wireTools, []);
  const levels = ["low", "high", "max", "ultra", "persistent"].map(effort => ({ effort, description: effort }));
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id, supported_reasoning_levels: levels, default_reasoning_level: "high",
      model_messages: { persistent_instructions: "## Overview\n\nKeep going.", persistent_turn_budget: { instructions: "Use the day.",
        deadline_template: "The task deadline is {{ deadline }}.", budget_seconds: 86400, refresh_interval_seconds: 43200 } } }] });
    bodies.push(decode(init));
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  // Pi's catalog lets GPT-6.3 Astra take system messages where they occur.
  const astra = { ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoEffort: true } };
  const request = async (messages, options = {}) => {
    const response = await h.provider().streamSimple(astra, { messages }, { apiKey: jwt, fetch: fetcher, reasoning: "high", ...options }).result();
    assert.equal(response.stopReason, "stop", response.errorMessage);
    return bodies.at(-1);
  };
  const user = { role: "user", content: "Port the engine", timestamp: Date.now() };
  assert.equal(effectiveReasoningEffort(await request([user])), "high");
  assert.deepEqual(JSON.parse(readFileSync(join(h.directory, "codex-wire", "persistent.json"), "utf8"))[model.id].budget.budget_seconds, 86400);
  await h.commands.get("persistent").handler("on", h.ctx);
  assert.deepEqual(h.active(), ["clock_sleep", "clock__curr_time", "update_up_next"]);
  // Codex declares its sleep to the model only; a program would hold a worker for hours.
  assert.equal(h.tools.get("clock_sleep").exposure, "model-only");
  const turn = await h.events.get("before_agent_start")({ messageType: "user", prompt: user.content }, h.ctx);
  h.entries.push({ type: "custom_message", ...turn.message, timestamp: new Date().toISOString() });
  // Pi's context holds each custom_message entry as a custom message.
  const custom = h.entries.filter(entry => entry.type === "custom_message").map(({ customType, content, display, details, timestamp }) =>
    ({ role: "custom", customType, content, display, details, timestamp: Date.parse(timestamp) }));
  const { messages } = await h.events.get("context_with_system")({ messages: [{ role: "system", content: "Desk rules", timestamp: 0 }, user, ...custom] }, h.ctx);
  const earlier = { role: "assistant", content: [{ type: "text", text: "Started" }], api: model.api, provider: model.provider, model: model.id,
    providerThinkingLevel: "high", stopReason: "stop", timestamp: user.timestamp - 1000, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const body = await request([messages[0], earlier, ...messages.slice(1)]);
  // Codex keeps the conversation's first effort in the request and acts on the latest configuration update.
  assert.equal(body.reasoning.effort, "high");
  assert.equal(effectiveReasoningEffort(body), "disabled");
  const developer = body.input.filter(item => item.role === "developer").map(item => item.content[0].text);
  assert.ok(developer.includes("<persistent_mode>\n## Overview\n\nKeep going.\n</persistent_mode>"), developer.join(" | "));
  assert.ok(developer.some(text => /^<developer_instructions>Use the day\.<\/developer_instructions>\n\nThe task deadline is \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC\.$/.test(text)));
  assert.ok(developer.some(text => /^<current_time_reminder>It is .+ UTC\.<\/current_time_reminder>$/.test(text)));
  // Pi raises the input event before it refuses a message sent without a queue choice; in 0.5.475 that ended the
  // sleep and the message never arrived. The sleep ends once a message is queued.
  let queued = false;
  const sleeping = h.tools.get("clock_sleep").execute("s", { duration_ms: 3_000 }, undefined, undefined, { ...h.ctx, hasPendingMessages: () => queued });
  h.events.get("input")?.({ text: "Stop there", source: "rpc" }, h.ctx);
  await new Promise(resolve => setTimeout(resolve, 600));
  queued = true;
  const slept = (await sleeping).content[0].text;
  assert.match(slept, /^Wall time: \d+\.\d{4} seconds\nSleep interrupted by new input\.$/);
  assert.ok(Number(slept.split(" ")[2]) >= 0.6);
  // A brief replays that request; it runs at the conversation's own effort.
  const brief = await request([user], { headers: { [SIDE_REQUEST_HEADER]: "1" }, onPayload: () => structuredClone(body) });
  assert.equal(effectiveReasoningEffort(brief), "high");
  await h.commands.get("persistent").handler("off", h.ctx);
  assert.deepEqual(h.active(), []);
  assert.equal(effectiveReasoningEffort(await request([user])), "high");
  assert.deepEqual((await h.events.get("before_agent_start")({ messageType: "user", prompt: "Next" }, h.ctx)).message.content,
    "The previous reasoning budget and deadline no longer apply.");
});

test("Speed selection preserves Fast and explicitly selects the advertised Ultrafast tier", async t => {
  const h = harness(t);
  const bodies = [], hints = [];
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({
      models: [{ slug: model.id, service_tiers: [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" }] }],
    });
    bodies.push(decode(init));
    hints.push(new Headers(init.headers).get("x-codex-routing-hint"));
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[],"service_tier":"priority"}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  const request = async () => {
    const response = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: fetcher }).result();
    assert.equal(response.stopReason, "stop", response.errorMessage);
  };
  await request();
  assert.equal(bodies.at(-1).service_tier, undefined);
  await h.commands.get("fast").handler("on", h.ctx);
  assert.equal(readFileSync(join(h.directory, "codex-wire", "fast-mode"), "utf8").trim(), "on");
  await request();
  assert.equal(bodies.at(-1).service_tier, "priority", h.notices.slice(-4).join(" | "));
  assert.match(hints.at(-1), /;tier=priority$/);
  await h.commands.get("fast").handler("status", h.ctx);
  assert.match(h.notices.at(-1), /priority requested/);
  h.events.get("session_shutdown")({}, h.ctx);
  h.events.get("session_start")({ reason: "reload" }, h.ctx);
  await request();
  assert.equal(bodies.at(-1).service_tier, "priority");
  await h.commands.get("fast").handler("ultrafast", h.ctx);
  await request();
  assert.equal(bodies.at(-1).service_tier, "ultrafast");
  assert.match(hints.at(-1), /;tier=ultrafast$/);
  assert.equal(readFileSync(join(h.directory, "codex-wire", "fast-mode"), "utf8").trim(), "ultrafast");
  h.events.get("session_shutdown")({}, h.ctx);
  h.events.get("session_start")({ reason: "reload" }, h.ctx);
  await request();
  assert.equal(bodies.at(-1).service_tier, "ultrafast");
  await h.commands.get("fast").handler("off", h.ctx);
  await request();
  assert.equal(bodies.at(-1).service_tier, undefined);
  assert.ok(hints.at(-1) && !hints.at(-1).includes(";tier="));
  // Another conversation on this computer turns Fast on; this one follows without restarting.
  writeFileSync(join(h.directory, "codex-wire", "fast-mode"), "on");
  await request();
  assert.equal(bodies.at(-1).service_tier, "priority");
});

test("Fast does not alter unsupported catalog models or API-key Codex requests", async t => {
  const h = harness(t);
  const bodies = [];
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id, service_tiers: [] }] });
    bodies.push(decode(init));
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[],"service_tier":"default"}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  await h.commands.get("fast").handler("on", h.ctx);
  await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: fetcher }).result();
  assert.equal(bodies.at(-1).service_tier, undefined);
  assert.equal(h.notices.filter(text => text.includes("not offered")).length, 1);
  h.ctx.modelRegistry.isUsingOAuth = () => false;
  await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: fetcher }).result();
  assert.equal(bodies.at(-1).service_tier, undefined);
  assert.equal(h.notices.filter(text => text.includes("not offered")).length, 1);
  h.ctx.isIdle = () => false;
  await h.commands.get("fast").handler("off", h.ctx);
  assert.equal(readFileSync(join(h.directory, "codex-wire", "fast-mode"), "utf8").trim(), "on");
});

test("Desktop selection changes both catalog and inference identity and persists across reload", async t => {
  const h = harness(t);
  const directory = join(h.directory, "codex-wire");
  saveUserAgent(directory, identity.userAgent);
  saveUserAgent(directory, identity.userAgent.replace("codex_cli_rs/", "Codex Desktop/") + " (Codex Desktop; 26.903.61454)", "desktop");
  h.flags.delete("codex-wire-user-agent");
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push({ catalog: String(url).includes("/models?"), headers: new Headers(init.headers) });
    if (requests.at(-1).catalog) return Response.json({ models: [{ slug: model.id }] });
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  for (const client of ["desktop", "cli"]) {
    await h.commands.get("codex-wire").handler(`client ${client}`, h.ctx);
    h.events.get("session_shutdown")({}, h.ctx);
    h.events.get("session_start")({ reason: "reload" }, h.ctx);
    const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: fetcher }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    const originator = client === "desktop" ? "Codex Desktop" : "codex_cli_rs";
    assert.equal(requests.at(-2).catalog, true);
    for (const request of requests.slice(-2)) {
      assert.equal(request.headers.get("originator"), originator);
      assert.ok(request.headers.get("user-agent").startsWith(`${originator}/0.159.1 `));
    }
  }
  assert.equal(requests.length, 4, "each client must refresh its own catalog identity");
  h.flags.set("codex-wire-client", "desktop");
  h.events.get("session_shutdown")({}, h.ctx);
  h.events.get("session_start")({ reason: "reload" }, h.ctx);
  await h.commands.get("codex-wire").handler("status", h.ctx);
  assert.match(h.notices.at(-1), /Client: desktop/);
  assert.equal(readFileSync(join(directory, "client"), "utf8").trim(), "cli", "startup override must not rewrite the saved client");
});

test("GPT-6 Sol uses the current catalog and inference version with native Lite capabilities", async t => {
  const h = harness(t);
  const sol = { ...model, id: "gpt-6-sol", name: "GPT-6 Sol" };
  let sent = 0;
  const fetcher = async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get("version"), "0.159.1");
    assert.match(headers.get("user-agent"), /^codex_cli_rs\/0\.159\.1 /);
    if (String(url).includes("/models?")) {
      assert.equal(new URL(url).searchParams.get("client_version"), "0.159.1");
      return Response.json({ models: [{ slug: sol.id, use_responses_lite: true }] });
    }
    const body = decode(init);
    sent++;
    assert.equal(body.model, sol.id);
    assert.equal(body.reasoning.effort, "high");
    assert.equal(body.reasoning.context, "all_turns");
    assert.equal(headers.get("x-openai-internal-codex-responses-lite"), "true");
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  const result = await h.provider().streamSimple(sol, { messages: [] },
    { apiKey: jwt, reasoning: "high", fetch: fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(sent, 1);
  assert.equal(h.notices.some(text => text.includes("unlisted")), false);
});

test("Desktop activates on Linux without a Desktop User-Agent profile and saves the default", { skip: process.platform !== "linux" }, async t => {
  const h = harness(t);
  h.flags.delete("codex-wire-user-agent");
  const directory = join(h.directory, "codex-wire");
  const expected = codexIdentity({ client: "desktop", version: identity.version }).userAgent;
  assert.equal(existsSync(join(directory, "user-agent-desktop")), false);
  await h.commands.get("codex-wire").handler("client desktop", h.ctx);
  assert.equal(readFileSync(join(directory, "client"), "utf8").trim(), "desktop");
  h.events.get("session_shutdown")({}, h.ctx);
  h.events.get("session_start")({ reason: "reload" }, h.ctx);
  const headers = [];
  const fetcher = async (url, init) => {
    headers.push(new Headers(init.headers));
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id }] });
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.equal(headers.length, 2);
  for (const header of headers) {
    assert.equal(header.get("originator"), "Codex Desktop");
    assert.equal(header.get("user-agent"), expected);
  }
});

function concurrentFetch(t, expected) {
  const requests = [], releases = [];
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  let released = false;
  const release = () => { released = true; releases.splice(0).forEach(fn => fn()); };
  t.after(release);
  const fetcher = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: model.id, use_responses_lite: false }] });
    const headers = new Headers(init.headers);
    const thread = headers.get("session-id");
    requests.push({ headers, body: decode(init) });
    if (requests.length === expected) ready();
    if (!released) await new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException("aborted", "AbortError"));
      init.signal.addEventListener("abort", abort, { once: true });
      releases.push(() => { init.signal.removeEventListener("abort", abort); resolve(); });
      if (init.signal.aborted) abort();
    });
    const event = { type: "response.completed", response: {
      id: `resp_${thread}`, status: "completed", output: [],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
    } };
    return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: {
      "content-type": "text/event-stream", "x-codex-turn-state": `sticky-${thread}`,
    } });
  };
  return { fetcher, requests, started, release };
}

for (const cancelParent of [false, true]) test(`inherited provider isolates parent and concurrent SDK sessions (cancelParent=${cancelParent})`, { timeout: 10000 }, async t => {
  const h = harness(t);
  const f = concurrentFetch(t, 3);
  const ids = ["pi-thread", "child-a", "child-b"];
  const contexts = ids.map(id => ({ messages: [{ role: "user", content: id, timestamp: 1 }] }));
  const streams = ids.map((id, i) => h.provider().streamSimple(model, contexts[i], {
    apiKey: jwt, sessionId: id, fetch: f.fetcher,
  }));
  await f.started;
  if (cancelParent) h.events.get("model_select")({}, h.ctx);
  f.release();
  const results = await Promise.all(streams.map(s => s.result()));
  assert.deepEqual(results.map(r => r.stopReason), [cancelParent ? "aborted" : "stop", "stop", "stop"]);
  assert.deepEqual(new Set(f.requests.map(r => r.body.prompt_cache_key)), new Set(ids));
  assert.equal(new Set(f.requests.map(r => r.headers.get("x-codex-window-id"))).size, 3);
  for (const request of f.requests) {
    assert.equal(request.body.client_metadata.thread_id, request.headers.get("session-id"));
    assert.equal(request.headers.get("x-codex-turn-state"), null);
  }
  // The child's next tool round trip retains only its own routing state.
  await h.provider().streamSimple(model, contexts[1], { apiKey: jwt, sessionId: "child-a", fetch: f.fetcher }).result();
  assert.equal(f.requests.at(-1).headers.get("x-codex-turn-state"), "sticky-child-a");
  // A new user turn resets sticky state even though child extensions are disabled.
  await h.provider().streamSimple(model, { messages: [{ role: "user", content: "next", timestamp: 2 }] },
    { apiKey: jwt, sessionId: "child-a", fetch: f.fetcher }).result();
  assert.equal(f.requests.at(-1).headers.get("x-codex-turn-state"), null);
});

test("retired inherited providers stay aborted; child window identity survives reactivation", async t => {
  const h = harness(t);
  const f = concurrentFetch(t, 1);
  f.release();
  const options = { apiKey: jwt, sessionId: "child-a", fetch: f.fetcher };
  const context = { messages: [{ role: "user", content: "child", timestamp: 1 }] };
  const inherited = h.provider();
  assert.equal((await inherited.streamSimple(model, context, options).result()).stopReason, "stop");
  const window = f.requests[0].headers.get("x-codex-window-id");
  h.events.get("session_shutdown")({}, h.ctx);
  assert.equal((await inherited.streamSimple(model, context, options).result()).stopReason, "aborted");
  assert.equal(f.requests.length, 1);
  h.events.get("session_start")({}, h.ctx);
  assert.equal((await h.provider().streamSimple(model, context, options).result()).stopReason, "stop");
  assert.equal(f.requests.at(-1).headers.get("x-codex-window-id"), window);
});

test("real Pi serializer/parser integrates with emulated SSE and does not send secrets to logs", async t => {
  const h = harness(t);
  const captured = [];
  let catalogCalls = 0;
  const fakeFetch = async (url, init) => {
    if (String(url).includes("/models?")) {
      catalogCalls++;
      return Response.json({ models: [{ slug: model.id, support_verbosity: true, default_verbosity: "medium", service_tiers: [], use_responses_lite: false }] });
    }
    captured.push({ headers: new Headers(init.headers), body: decode(init) });
    const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"test.txt"}', status: "completed" };
    const events = [
      { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 95, window_minutes: 10080 } } },
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: item.arguments },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 90 } } } },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream", "x-codex-turn-state": "PRIVATE TOKEN" } });
  };
  h.events.get("before_agent_start")({}, h.ctx);
  const response = h.provider().streamSimple(model, { messages: [
    { role: "system", content: "PRIVATE INSTRUCTIONS", timestamp: Date.now(),
      toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }] },
    { role: "user", content: "PRIVATE QUESTION", timestamp: Date.now() },
  ] }, { apiKey: jwt, reasoning: "medium", fetch: fakeFetch });
  const result = await response.result();
  assert.equal(result.stopReason, "toolUse", result.errorMessage);
  assert.equal(result.content[0].type, "toolCall");
  assert.equal(result.content[0].name, "read");
  assert.deepEqual(result.content[0].arguments, { path: "test.txt" });
  assert.equal(result.usage.cacheRead, 90);
  assert.deepEqual(h.published, [{ name: "pi-codex-wire:allowance", data: {
    "x-codex-primary-used-percent": 95, "x-codex-primary-window-minutes": 10080,
  } }]);
  assert.equal(catalogCalls, 1);
  assert.equal(captured[0].headers.get("originator"), "codex_cli_rs");
  assert.equal(captured[0].headers.get("x-codex-routing-hint"), "model=gpt-6-astra");
  assert.equal(captured[0].body.reasoning.effort, "medium");
  assert.equal(captured[0].body.text.verbosity, "medium");
  assert.equal(captured[0].body.tools[0].strict, false);
  const logs = readdirSync(join(h.directory, "codex-wire", "logs")).map(f => readFileSync(join(h.directory, "codex-wire", "logs", f), "utf8")).join("");
  for (const secret of [jwt, "PRIVATE INSTRUCTIONS", "PRIVATE QUESTION", "PRIVATE TOKEN", "FAKE ACCOUNT"]) assert.equal(logs.includes(secret), false);
});

test("Wire wraps the provider without flags and restores it only on shutdown", async t => {
  const h = harness(t, null);
  assert.notStrictEqual(h.provider(), h.original);
  h.events.get("session_shutdown")({}, h.ctx);
  assert.strictEqual(h.provider(), h.original);
});

test("Claude startup defers Codex settings until a Codex request or child needs them", async t => {
  const h = harness(t);
  h.events.get("session_shutdown")({}, h.ctx);
  h.ctx.model = { provider: "anthropic", api: "anthropic-messages", id: "claude-fixture" };
  h.flags.set("codex-wire-user-agent", "invalid");
  assert.doesNotThrow(() => h.events.get("session_start")({}, h.ctx));
  assert.throws(() => requireCodexWire("pi-thread"), /single-line/);
  assert.throws(() => h.provider().streamSimple(model, { messages: [] }, {}), /activation failed/);
  h.flags.set("codex-wire-user-agent", identity.userAgent);
  h.events.get("session_start")({}, h.ctx);
  assert.doesNotThrow(() => requireCodexWire("pi-thread"), "a Codex child can activate its parent provider from Claude");
  h.events.get("session_shutdown")({}, h.ctx);
  h.events.get("session_start")({}, h.ctx);
  h.ctx.model = model;
  assert.doesNotThrow(() => h.events.get("model_select")({}, h.ctx));
  assert.doesNotThrow(() => requireCodexWire("pi-thread"));
  const f = concurrentFetch(t, 1); f.release();
  assert.equal((await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: f.fetcher }).result()).stopReason, "stop");
});

test("startup failure blocks Codex requests instead of silently using the original provider", async t => {
  const h = harness(t);
  h.events.get("session_shutdown")({}, h.ctx);
  h.flags.set("codex-wire-user-agent", "invalid");
  assert.throws(() => h.events.get("session_start")({}, h.ctx), /single-line/);
  assert.throws(() => h.provider().streamSimple(model, { messages: [] }, {}), /activation failed/);
  h.flags.set("codex-wire-user-agent", identity.userAgent);
  h.events.get("session_start")({}, h.ctx);
  const f = concurrentFetch(t, 1);
  f.release();
  assert.equal((await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: f.fetcher }).result()).stopReason, "stop");
});

test("catalog errors stop before inference, not a silent protocol downgrade", async t => {
  const h = harness(t);
  let calls = 0;
  const response = h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: async () => { calls++; return new Response("no", { status: 403 }); } });
  const result = await response.result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /catalog unavailable/);
  assert.equal(calls, 1);
});

test("shutdown cancels catalog lookup before inference", async t => {
  const h = harness(t);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const response = h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, fetch: (_url, init) => new Promise((resolve, reject) => {
    started(); init.signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
  }) });
  await ready;
  h.events.get("session_shutdown")({}, h.ctx);
  assert.equal((await response.result()).stopReason, "aborted");
});

test("context windows persist through reconnection and rotate after compaction", async t => {
  const h = harness(t);
  const entries = h.ctx.sessionManager.getBranch();
  const initial = entries.at(-1).data.id;
  await h.commands.get("codex-wire").handler("reconnect", h.ctx);
  assert.equal(entries.length, 1);
  h.events.get("session_compact")({}, h.ctx);
  assert.notEqual(entries.at(-1).data.id, initial);
  assert.equal(entries.length, 2);
});

test("invalid identity/compression flags cannot replace an active provider", async t => {
  const h = harness(t);
  const active = h.provider();
  h.flags.set("codex-wire-user-agent", "invalid profile");
  await h.commands.get("codex-wire").handler("reconnect", h.ctx);
  assert.strictEqual(h.provider(), active);
  h.flags.set("codex-wire-user-agent", identity.userAgent);
  h.flags.set("codex-wire-compression", "invalid");
  await h.commands.get("codex-wire").handler("reconnect", h.ctx);
  assert.strictEqual(h.provider(), active);
});

test("Codex is enabled on startup, reload, resume, fork and new sessions despite obsolete defaults", async t => {
  const h = harness(t, null, "off");
  assert.notStrictEqual(h.provider(), h.original);
  for (const reason of ["startup", "reload", "resume", "fork", "new"]) {
    h.events.get("session_shutdown")({}, h.ctx);
    h.events.get("session_start")({ reason }, h.ctx);
    assert.notStrictEqual(h.provider(), h.original);
  }
  const active = h.provider();
  for (const command of ["off", "pi", "stock", "default off"]) {
    await h.commands.get("codex-wire").handler(command, h.ctx);
    assert.strictEqual(h.provider(), active);
    assert.match(h.notices.at(-1), /always enabled/);
  }
});

test("obsolete mode flags cannot disable bundled Wire", t => {
  const h = harness(t, "off", "off");
  assert.notStrictEqual(h.provider(), h.original);
});

test("real Pi streaming accepts an unlisted model with native fallback and truthful status", async t => {
  const h = harness(t);
  const command = h.commands.get("codex-wire");
  await command.handler("status", h.ctx);
  assert.match(h.notices.at(-1), /Last request: not tested/);
  let sent = 0;
  const fakeFetch = async (url, init) => {
    if (String(url).includes("/models?")) return Response.json({ models: [{ slug: "gpt-5.6-sol", use_responses_lite: true }] });
    const body = decode(init); sent++;
    assert.equal(body.model, "gpt-6-astra");
    assert.equal(body.reasoning.effort, "medium");
    assert.equal(body.reasoning.summary, "auto");
    assert.equal(body.parallel_tool_calls, true);
    assert.equal(body.text, undefined);
    assert.equal(new Headers(init.headers).get("x-openai-internal-codex-responses-lite"), null);
    return new Response('data: {"type":"response.completed","response":{"id":"test","status":"completed","output":[]}}\n\n', { headers: { "content-type": "text/event-stream" } });
  };
  for (let i = 0; i < 2; i++) {
    const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: jwt, reasoning: "medium", fetch: fakeFetch }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
  }
  assert.equal(sent, 2);
  assert.equal(h.notices.filter(text => text.includes("unlisted")).length, 1);
  await command.handler("status", h.ctx);
  assert.match(h.notices.at(-1), /Last request: succeeded \(stop\)/);
});

test('saved native profile activates without a CLI flag and explicit flags take precedence', async t => {
  const h = harness(t, 'off');
  await h.commands.get('codex-wire').handler(`user-agent ${identity.userAgent}`, h.ctx);
  h.flags.delete('codex-wire-user-agent');
  await h.commands.get('codex-wire').handler('reconnect', h.ctx);
  assert.notEqual(h.provider(), h.original);
  const active = h.provider();
  h.flags.set('codex-wire-user-agent', 'invalid-profile');
  await h.commands.get('codex-wire').handler('reconnect', h.ctx);
  assert.equal(h.provider(), active);
  assert.match(h.notices.at(-1), /single-line/);
});

/** A Codex access token for the fixture account, expiring this many seconds from now, told apart by tag. */
const codexToken = (seconds, tag, account = "FAKE ACCOUNT") => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds,
  "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.${tag}`;

/** Stores a Codex sign-in, its expiry on this computer's clock this many seconds from now. */
function storeCodex(h, access, refresh, seconds) {
  writeFileSync(join(h.directory, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access, refresh,
    expires: Date.now() + seconds * 1000, accountId: "FAKE ACCOUNT" } }));
}

/**
 * OpenAI's token endpoint answers with answer(); Codex accepts only the accepted token for requests, and for the model
 * catalog too when catalog is set.
 */
function rejectingCodex(t, accepted, answer, catalog = false) {
  const refreshes = [], sent = [], catalogs = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith("https://auth.openai.com/")) return realFetch(url, init);
    refreshes.push(new URLSearchParams(String(init.body)).get("refresh_token"));
    return answer();
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const rejection = () => Response.json({ error: { message: "Your authentication token has expired. Please try refreshing it.",
    code: "token_expired" } }, { status: 401 });
  const fetcher = async (url, init) => {
    const authorization = new Headers(init.headers).get("authorization");
    if (String(url).includes("/models?")) {
      catalogs.push(authorization);
      return catalog && authorization !== `Bearer ${accepted}` ? rejection() : Response.json({ models: [{ slug: model.id }] });
    }
    sent.push(authorization);
    if (authorization !== `Bearer ${accepted}`) return rejection();
    return new Response('data: {"type":"response.completed","response":{"id":"fixture","status":"completed","output":[]}}\n\n',
      { headers: { "content-type": "text/event-stream" } });
  };
  return { refreshes, sent, catalogs, fetcher };
}

test("a Codex token OpenAI rejects before its expiry is renewed once and the request sent again", async t => {
  const h = harness(t);
  const rejected = codexToken(864000 - 600, "rejected"), renewed = codexToken(864000, "renewed");
  storeCodex(h, rejected, "first", 864000 - 600);
  const codex = rejectingCodex(t, renewed, () => Response.json({ access_token: renewed, refresh_token: "second", expires_in: 864000 }));
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: rejected, fetch: codex.fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.deepEqual(codex.sent, [`Bearer ${rejected}`, `Bearer ${renewed}`]);
  assert.deepEqual(codex.refreshes, ["first"]);
  assert.equal(JSON.parse(readFileSync(join(h.directory, "auth.json"), "utf8"))["openai-codex"].refresh, "second");
  // A request that still carries the rejected token takes the renewed one without renewing it again.
  codex.sent.length = 0;
  const again = await h.provider().streamSimple(model, { messages: [] }, { apiKey: rejected, fetch: codex.fetcher }).result();
  assert.equal(again.stopReason, "stop", again.errorMessage);
  assert.deepEqual(codex.sent, [`Bearer ${rejected}`, `Bearer ${renewed}`]);
  assert.deepEqual(codex.refreshes, ["first"]);
});

test("a Codex token the model catalog rejects is renewed before the request is sent", async t => {
  const h = harness(t);
  const rejected = codexToken(864000 - 600, "rejected"), renewed = codexToken(864000, "renewed");
  storeCodex(h, rejected, "first", 864000 - 600);
  const codex = rejectingCodex(t, renewed, () => Response.json({ access_token: renewed, refresh_token: "second", expires_in: 864000 }), true);
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: rejected, fetch: codex.fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.deepEqual(codex.catalogs, [`Bearer ${rejected}`, `Bearer ${renewed}`]);
  assert.deepEqual(codex.sent, [`Bearer ${renewed}`]);
  assert.deepEqual(codex.refreshes, ["first"]);
});

test("a rejected Codex token is renewed by its stored expiry, whatever OpenAI's clock says", async t => {
  const h = harness(t);
  // OpenAI's clock runs ten minutes behind this computer's: the token's own expiry is earlier than the stored one.
  const rejected = codexToken(864000 - 1200, "rejected"), renewed = codexToken(864000, "renewed");
  storeCodex(h, rejected, "first", 864000 - 600);
  const codex = rejectingCodex(t, renewed, () => Response.json({ access_token: renewed, refresh_token: "second", expires_in: 864000 }));
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: rejected, fetch: codex.fetcher }).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  assert.deepEqual(codex.refreshes, ["first"]);
});

test("a rejected Codex token that can't be renewed reports OpenAI's error", async t => {
  const h = harness(t);
  const rejected = codexToken(864000 - 600, "rejected");
  storeCodex(h, rejected, "ended", 864000 - 600);
  const codex = rejectingCodex(t, "none", () => Response.json({ error: { message: "Your session has expired. Please log in again.",
    code: "refresh_token_expired" } }, { status: 401 }));
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: rejected, maxRetries: 0, fetch: codex.fetcher }).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /authentication token has expired/);
  assert.deepEqual(codex.sent, [`Bearer ${rejected}`]);
  assert.deepEqual(codex.refreshes, ["ended"]);
});

test("a rejected Codex token is not replaced by another account's", async t => {
  const h = harness(t);
  const rejected = codexToken(864000 - 600, "rejected"), other = codexToken(864000, "other", "OTHER ACCOUNT");
  storeCodex(h, other, "other", 864000);
  const codex = rejectingCodex(t, other, () => Response.json({}));
  const result = await h.provider().streamSimple(model, { messages: [] }, { apiKey: rejected, maxRetries: 0, fetch: codex.fetcher }).result();
  assert.equal(result.stopReason, "error");
  assert.deepEqual(codex.sent, [`Bearer ${rejected}`]);
  assert.deepEqual(codex.refreshes, []);
});
