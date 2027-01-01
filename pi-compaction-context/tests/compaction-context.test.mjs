import assert from 'node:assert/strict';
import { isContextOverflow } from '@earendil-works/pi-ai';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import extension, { CONTINUE, HISTORY_NOTE, substantialTurn } from '../extensions/compaction-context.ts';
import { OMITTED_RESULT, extractSummary } from '../extensions/summary.ts';
import { NOT_CACHED, writeBrief } from '../extensions/brief.ts';
import { PLAN_READ } from '../../pi-plan/extensions/plan.ts';
import { WATCH_ENTRY } from '../../pi-watch/index.ts';
import { announceWatches } from '../../pi-watch/tool.ts';
import { provideSessions } from '../../pi-antigravity/opening.ts';
import { compactionFailure } from '../../pi-context-window/compaction-state.ts';

const usage = { input: 30, output: 900, cacheRead: 9000, cacheWrite: 0, totalTokens: 9930, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } };
const reply = text => ({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }], usage });
const message = (id, message) => ({ id, type: 'message', message: { timestamp: Date.now(), ...message } });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const result = (id, text, nested = []) => ({ role: 'toolResult', toolCallId: id, toolName: 'codemode', content: [{ type: 'text', text }], isError: false,
 ...(nested.length ? { nestedCalls: { calls: nested.map(([name, path]) => ({ name, arguments: { path } })) } } : {}) });

function harness({ tools = ['codemode', 'conversation_search'], plan } = {}) {
 const hooks = {}, sent = [];
 extension({ on: (name, fn) => hooks[name] = fn, registerCommand() {}, getAllTools: () => tools.map(name => ({ name, description: name, parameters: { type: 'object' } })),
  getActiveTools: () => tools, getThinkingLevel: () => 'high', sendMessage: (message, options) => sent.push({ message, options }),
  events: { on() {}, emit: (name, probe) => { if (name === PLAN_READ) probe.plan = plan ?? null; } } });
 return { hooks, sent };
}

function context(branch, answer, cwd) {
 const requests = [];
 const ctx = {
  cwd, model: { provider: 'anthropic', id: 'claude-opus-5-5', api: 'anthropic-messages', contextWindow: 500_000, promptCache: { short: 300 } },
  sessionManager: { getSessionId: () => 's1', getLeafId: () => branch.at(-1).id, getBranch: () => branch },
  modelRegistry: { streamSimple: (model, context, options) => ({ result: async () => {
   const request = { model, context, options };
   if (options.onPayload) request.payload = await options.onPayload({ system: [], messages: [{ role: 'assistant', content: [{ type: 'text', text: 'converted suffix' }] }] });
   requests.push(request);
   return answer;
  } }) },
  getSystemPrompt: () => 'Conversation rules', ui: { notify: (text, kind) => requests.push({ notify: text, kind }) },
 };
 return { ctx, requests };
}

/** Session entries in order, each the child of the one before, as Pi's projection walks them. */
const chain = entries => entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null, timestamp: new Date().toISOString() }));

const event = (branch, extra = {}) => ({ reason: 'threshold', signal: new AbortController().signal, branchEntries: branch, customInstructions: undefined,
 preparation: { firstKeptEntryId: 'u2', tokensBefore: 434_000, settings: { reserveTokens: 65_536, keepRecentTokens: 20_000 },
  fileOps: { read: new Set(['old.ts']), written: new Set(), edited: new Set() } }, ...extra });

test('compaction is a Claude Code summary of the whole conversation, written from its cached request, with its working state put back', async t => {
 const cwd = mkdtempSync(join(tmpdir(), 'pi-compaction-'));
 t.after(() => rmSync(cwd, { recursive: true, force: true }));
 mkdirSync(join(cwd, 'src')); mkdirSync(join(cwd, 'skills', 'parsers'), { recursive: true });
 writeFileSync(join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
 writeFileSync(join(cwd, 'src', 'b.ts'), 'const fence = "```";\n');
 writeFileSync(join(cwd, 'skills', 'parsers', 'SKILL.md'), '# Parsers\nWrite parsers by hand.\n');
 const branch = chain([
  message('u1', { role: 'user', content: 'Build the importer' }),
  message('a1', { role: 'assistant', content: [call('t1', 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r1', result('t1', 'ok', [['read', 'skills/parsers/SKILL.md'], ['read', 'src/a.ts'], ['edit', 'src/b.ts']])),
  { id: 'w', type: 'custom', customType: WATCH_ENTRY, data: { op: 'start', watch: { id: 'w3', mode: 'output', command: 'npm test', wakeWhen: 'it finishes' } } },
  message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Done with step one' }], provider: 'anthropic', usage, stopReason: 'stop' }),
  message('u2', { role: 'user', content: 'Now add tests for the parser' }),
  message('a3', { role: 'assistant', content: [call('t2', 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r3', result('t2', 'ok', [['read', 'src/c.ts']])),
 ]);
 const plan = { phase: 'active', objective: 'Ship the importer', steps: [{ content: 'Write parser tests', status: 'in_progress' }], autoContinue: false };
 const { hooks, sent } = harness({ plan });
 const { ctx, requests } = context(branch, reply('<analysis>Thinking it over</analysis>\n\n<summary>\n1. Primary Request and Intent:\n   Build the importer\n</summary>'), cwd);
 const last = { model: 'claude-opus-5-5', system: [{ type: 'text', text: 'Rules' }], tools: [{ name: 'codemode' }], thinking: { type: 'adaptive' },
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Now add tests for the parser', cache_control: { type: 'ephemeral' } }] }] };
 ctx.sessionManager.getLeafId = () => 'u2';
 hooks.context_with_system({ messages: [] }, ctx);
 assert.equal(hooks.before_provider_request({ payload: last }, ctx), undefined, 'turn requests are recorded, not changed');

 const { compaction } = await hooks.session_before_compact(event(branch, { customInstructions: 'Keep the parser notes' }), ctx);
 const [request] = requests;
 // The cached request unchanged, then the reply and tool results after it and the summary request, converted by Pi.
 assert.deepEqual(request.payload, { ...last, messages: [...last.messages, { role: 'assistant', content: [{ type: 'text', text: 'converted suffix' }] }] });
 assert.deepEqual(request.context.messages.map(m => m.role), ['assistant', 'toolResult', 'user']);
 const instruction = request.context.messages.at(-1).content;
 assert.match(instruction, /^Respond with text only\. Do not call any tools/);
 assert.match(instruction, /6\. All user messages:/);
 assert.match(instruction, /Additional Instructions:\nKeep the parser notes\n\nReminder: do not call any tools/);
 assert.equal(request.options.cacheRetention, 'none', 'nothing new is cached');
 assert.equal(request.options.sessionId, 's1');
 assert.equal(request.options.reasoning, 'high');

 // Only the last reply and its tool results stay; the summary covers everything.
 assert.equal(compaction.firstKeptEntryId, 'a3');
 const text = compaction.summary;
 assert.equal(text.slice(0, text.indexOf('\n\n[Earlier history]')), '1. Primary Request and Intent:\n   Build the importer');
 assert.ok(text.includes(`\n\n${CONTINUE}\n\n## Files from before the summary\n`), 'the history note and the instruction to carry on follow the summary');
 const files = text.slice(text.indexOf('## Files'), text.indexOf('## Plan'));
 assert.ok(files.indexOf(join('src', 'b.ts')) < files.indexOf(join('src', 'a.ts')) && files.includes(join(cwd, 'src', 'a.ts')), 'newest first');
 assert.ok(files.includes('````ts\nconst fence = "```";\n````'));
 assert.doesNotMatch(files, /c\.ts|SKILL/, 'files in the kept messages are already in context; skills have their own section');
 assert.match(text, /## Plan\nPlan \(active\): Ship the importer\n\[>\] Write parser tests/);
 assert.match(text, /### Skill: parsers\nPath: .*SKILL\.md\n\n# Parsers\nWrite parsers by hand\./);
 assert.ok(text.endsWith('## Watches still running\nEach reports back on its own:\n- w3: `npm test`, waking you when it finishes'));
 assert.deepEqual(compaction.details.modifiedFiles, ['src/b.ts']);
 assert.deepEqual(compaction.details.readFiles, ['old.ts', 'skills/parsers/SKILL.md', 'src/a.ts']);
 assert.equal(compaction.details.request, 'cache');
 assert.equal(compaction.usage.cacheRead, 9000);

 // The summary says where the history is, so no separate note follows it.
 hooks.session_compact({ reason: 'threshold', fromExtension: true, compactionEntry: { details: compaction.details } }, ctx);
 assert.deepEqual(sent, []);
});

test('a brief after branch navigation never appends the selected reply to a different branch', async () => {
 const branch = chain([message('u', { role: 'user', content: 'Review the budget' }), message('a', reply('Budget approved'))]);
 const { ctx } = context(branch);
 ctx.sessionManager.getEntries = () => branch;
 const requests = [];
 ctx.modelRegistry.complete = async (_model, context, options) => {
  requests.push(options.onPayload ? options.onPayload() : context);
  return reply('Brief');
 };
 const sent = { model: 'anthropic/claude-opus-5-5', api: 'anthropic-messages', leaf: 'other',
  payload: JSON.stringify({ messages: [{ role: 'user', content: 'Review the contract' }] }) };
 const brief = await writeBrief(ctx, sent, () => {}, { reply: 'a' });
 assert.equal(brief.source, 'transcript');
 assert.match(requests[0].messages[0].content, /Review the budget/);
 assert.doesNotMatch(requests[0].messages[0].content, /Review the contract/);
 await assert.rejects(writeBrief(ctx, sent, () => {}, { cacheOnly: true }), { message: NOT_CACHED });
 assert.equal(requests.length, 1);
 const current = { ...sent, leaf: 'u', payload: JSON.stringify({ messages: [{ role: 'user', content: 'Review the budget' }] }) };
 assert.equal((await writeBrief(ctx, current, () => {}, { cacheOnly: true })).source, 'cache');
 assert.equal(requests[1].messages[1].content[0].text, 'Budget approved');

 // A sibling shares the request's leaf, but the latest reply answers a later question.
 const sibling = chain([branch[0], message('a1', reply('Over budget')), message('u2', { role: 'user', content: 'By how much?' }),
  message('a2', reply('Ten dollars'))]);
 ctx.sessionManager.getBranch = () => sibling;
 ctx.sessionManager.getEntries = () => [...branch, ...sibling.slice(1)];
 assert.equal((await writeBrief(ctx, current, () => {}, { reply: 'a2' })).source, 'transcript');
 assert.match(requests[2].messages[0].content, /Over budget[\s\S]*By how much\?[\s\S]*Ten dollars/);
 await assert.rejects(writeBrief(ctx, current, () => {}, { cacheOnly: true }), { message: NOT_CACHED });
 assert.equal(requests.length, 3);

 for (const type of ['custom_message', 'compaction', 'branch_summary']) {
  ctx.sessionManager.getBranch = () => chain([branch[0], { type, id: 'extra' }]);
  await assert.rejects(writeBrief(ctx, current, () => {}, { cacheOnly: true }), { message: NOT_CACHED });
 }
 ctx.sessionManager.getBranch = () => chain([branch[0], { type: 'custom', id: 'metadata' }, branch[1]]);
 assert.equal((await writeBrief(ctx, current, () => {}, { cacheOnly: true })).source, 'cache');
});

test('skills come back only when read since the previous compaction, counting the messages it kept', async t => {
 // A conversation running for weeks put back every skill it had ever read, 25,000 tokens of them, after each compaction.
 const cwd = mkdtempSync(join(tmpdir(), 'pi-compaction-'));
 t.after(() => rmSync(cwd, { recursive: true, force: true }));
 for (const name of ['old', 'kept', 'new']) {
  mkdirSync(join(cwd, 'skills', name), { recursive: true });
  writeFileSync(join(cwd, 'skills', name, 'SKILL.md'), `# ${name}\n`);
 }
 const branch = chain([
  message('u1', { role: 'user', content: 'Start' }),
  message('a1', { role: 'assistant', content: [call('t1', 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r1', result('t1', 'ok', [['read', 'skills/old/SKILL.md']])),
  message('a2', { role: 'assistant', content: [call('t2', 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r2', result('t2', 'ok', [['read', 'skills/kept/SKILL.md']])),
  { id: 'c1', type: 'compaction', summary: 'Earlier work', firstKeptEntryId: 'a2', tokensBefore: 400_000 },
  message('u2', { role: 'user', content: 'Go on' }),
  message('a3', { role: 'assistant', content: [call('t3', 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r3', result('t3', 'ok', [['read', 'skills/new/SKILL.md']])),
  message('a4', { role: 'assistant', content: [{ type: 'text', text: 'Done' }], provider: 'anthropic', usage, stopReason: 'stop' }),
 ]);
 const { hooks } = harness();
 const { ctx } = context(branch, reply('<summary>Summary</summary>'), cwd);
 const { compaction } = await hooks.session_before_compact(event(branch), ctx);
 assert.deepEqual(compaction.details.restored.skills, [join(cwd, 'skills', 'new', 'SKILL.md'), join(cwd, 'skills', 'kept', 'SKILL.md')]);
 assert.doesNotMatch(compaction.summary, /### Skill: old/);
});

test('an overflow keeps the last tool calls paired and shortens only results larger than the notice', async () => {
 const branch = chain([
  message('u', { role: 'user', content: 'Run both' }),
  message('a', { role: 'assistant', content: [call('t1', 'codemode', { code: 'x'.repeat(20_000) }), call('t2', 'codemode', {})],
   provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r1', result('t1', 'ok')),
  message('r2', result('t2', 'y'.repeat(4_000))),
 ]);
 const { hooks } = harness({ tools: ['codemode'] });
 const { ctx, requests } = context(branch, reply('<summary>Done</summary>'), '/');
 ctx.model = { ...ctx.model, contextWindow: 70_000 };
 const { compaction } = await hooks.session_before_compact(event(branch, { reason: 'overflow' }), ctx);
 const messages = requests[0].context.messages;
 assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'toolResult', 'toolResult', 'user']);
 assert.deepEqual(messages[1].content.map(call => call.id), ['t1', 't2']);
 assert.deepEqual(messages.slice(2, 4).map(m => [m.toolCallId, m.content[0].text]), [['t1', 'ok'], ['t2', OMITTED_RESULT]]);
 assert.deepEqual(compaction.details.omitted, { toolResults: 1, messages: 1 });
});

test('without a usable cached request the whole conversation is sent again, cut to fit after an overflow', async () => {
 const big = 'x'.repeat(4_000);
 const branch = chain([
  message('u1', { role: 'user', content: 'Import the files' }),
  ...[1, 2, 3, 4].flatMap(n => [
   message('a' + n, { role: 'assistant', content: [call('t' + n, 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
   message('r' + n, result('t' + n, big))]),
 ]);
 const { hooks } = harness({ tools: ['codemode'] });
 const { ctx, requests } = context(branch, reply('<summary>Imported</summary>'), '/');
 ctx.model = { ...ctx.model, contextWindow: 70_000 };
 const { compaction } = await hooks.session_before_compact(event(branch, { reason: 'overflow' }), ctx);
 const [request] = requests;
 assert.equal(request.payload, undefined, 'a new request, not the cached one');
 assert.equal(request.context.systemPrompt, 'Conversation rules');
 assert.deepEqual(request.context.tools.map(tool => tool.name), ['codemode']);
 assert.equal(request.options.cacheRetention, 'none');
 const results = request.context.messages.filter(m => m.role === 'toolResult').map(m => m.content[0].text);
 assert.equal(results.at(-1), big, 'the newest result is kept');
 assert.equal(results[0], OMITTED_RESULT, 'the oldest results are left out first');
 assert.equal(compaction.firstKeptEntryId, 'a4');
 assert.ok(compaction.summary.startsWith('Imported\n\n' + CONTINUE), 'no history note without conversation_search');
 assert.deepEqual({ request: compaction.details.request, reason: compaction.details.reason }, { request: 'full', reason: 'the context overflowed' });
});

test('a summary request leaves out recordings the model cannot hear, as its own requests do', async () => {
 const recording = { type: 'image', data: 'SUQz', mimeType: 'audio/mpeg' };
 const branch = chain([
  message('u1', { role: 'user', content: 'Listen to the call' }),
  message('a1', { role: 'assistant', content: [call('t1', 'codemode', { code: '…' })], provider: 'openai-codex', model: 'gpt-6.3-astra', usage, stopReason: 'toolUse' }),
  message('r1', { ...result('t1', 'Recording call.mp3 is attached'), content: [{ type: 'text', text: 'Recording call.mp3 is attached' }, recording] }),
  message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Heard it' }], provider: 'openai-codex', model: 'gpt-6.3-astra', usage, stopReason: 'stop' }),
 ]);
 const { hooks } = harness({ tools: ['codemode'] });
 const { ctx, requests } = context(branch, reply('<summary>Heard the call</summary>'), '/');
 await hooks.session_before_compact(event(branch, { reason: 'manual' }), ctx);
 const parts = requests[0].context.messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
 assert.deepEqual(parts.filter(part => part.type === 'image'), []);
 assert.ok(parts.some(part => part.text === "[A recording was left out: this model can't listen to audio.]"));
});

test("a summary request Google's plan API refuses without saying why is sent again with less of the conversation", async () => {
 // A Gemini conversation moved from the Antigravity provider: Google refused a summary request cut to fit by Pi's
 // estimate, which ran about 1.3 times under its count, with "400 Invalid input received."
 const big = 'x'.repeat(4_000);
 const branch = chain([
  message('u1', { role: 'user', content: 'Import the files' }),
  ...[1, 2, 3, 4, 5, 6].flatMap(n => [
   message('a' + n, { role: 'assistant', content: [call('t' + n, 'codemode', { code: '…' })], provider: 'google-ai-ultra', usage, stopReason: 'toolUse' }),
   message('r' + n, result('t' + n, big))]),
 ]);
 const { hooks } = harness({ tools: ['codemode'] });
 const { ctx } = context(branch, undefined, '/');
 ctx.model = { provider: 'google-ai-ultra', id: 'gemini-4-neon', api: 'google-interactions', contextWindow: 10_000 };
 const requests = [];
 ctx.modelRegistry.streamSimple = (model, context) => ({ result: async () => {
  requests.push(context.messages.filter(m => m.role === 'toolResult' && m.content[0].text === big).length);
  return requests.length === 1 ? { role: 'assistant', stopReason: 'error', errorMessage: '400 Invalid input received.', content: [], usage } : reply('<summary>Imported</summary>');
 } });
 const { compaction } = await hooks.session_before_compact(event(branch, { preparation: { ...event(branch).preparation, settings: { reserveTokens: 0, keepRecentTokens: 20_000 } } }), ctx);
 assert.equal(requests.length, 2);
 assert.ok(requests[1] < requests[0], `the second request kept ${requests[1]} whole results, the first ${requests[0]}`);
 assert.ok(compaction.summary.startsWith('Imported'));
 // A refusal that isn't about length is not sent again.
 const other = context(branch, { role: 'assistant', stopReason: 'error', errorMessage: '400 Invalid input received.', content: [], usage }, '/');
 other.ctx.model = { provider: 'anthropic', id: 'claude-opus-5-5', api: 'anthropic-messages', contextWindow: 70_000 };
 assert.deepEqual(await hooks.session_before_compact(event(branch), other.ctx), { cancel: true });
 assert.equal(other.requests.filter(request => request.context).length, 1);
});

test('Antigravity shortens long tool results without giving the summary reader any Pi tools', async t => {
 // On switching GPS Fix to Neon, the reader called a tool from an earlier system message instead of acknowledging part four.
 const turns = new Map(), sessions = { latestTurn: id => turns.get(id), forget: async id => { turns.delete(id); } };
 provideSessions(sessions); t.after(() => provideSessions(undefined));
 const branch = chain([
  message('s1', { role: 'system', content: 'Pi instructions', toolsAdded: [{ name: 'codemode', description: 'Runs programs', parameters: { type: 'object' } }] }),
  message('u1', { role: 'user', content: 'Import the files' }),
  ...Array.from({ length: 300 }, (_, n) => [
   message('a' + n, { role: 'assistant', content: [call('t' + n, 'codemode', { code: '…' })], provider: 'openai-codex', usage, stopReason: 'toolUse' }),
   message('r' + n, result('t' + n, 'x'.repeat(6_000)))]).flat(),
  message('u2', { role: 'user', content: 'Newest words' }),
 ]);
 const { hooks } = harness({ tools: ['codemode'] }), { ctx } = context(branch, undefined, '/'), requests = [];
 ctx.model = { provider: 'antigravity-acp', id: 'gemini-4-neon', api: 'antigravity-acp', contextWindow: 450_000 };
 ctx.modelRegistry.streamSimple = (_model, context, options) => ({ result: async () => {
  requests.push({ ...context, messages: context.messages.slice() });
  const answer = reply(context.messages.at(-1).content.includes('6. All user messages:') ? '<summary>Imported</summary>' : 'Noted.');
  turns.set(options.sessionId, { context, reply: answer });
  return answer;
 } });
 const { compaction } = await hooks.session_before_compact(event(branch), ctx);
 assert.ok(compaction.summary.startsWith('Imported'));
 for (const request of requests) {
  assert.deepEqual(request.tools, []);
  assert.equal(request.messages.some(m => m.role === 'system'), false);
 }
 assert.equal(requests.length, 3);
 const history = requests.at(-1).messages;
 assert.equal(history[0].content, 'Import the files');
 assert.equal(history.at(-2).content, 'Newest words');
 assert.equal(history.filter(m => m.role === 'toolResult').length, 300);
 assert.equal(turns.size, 0);
});

test('after rewind the live list overrides watches still called active in the summary', async t => {
 const branch = chain([
  message('u1', { role: 'user', content: 'Check again tonight' }),
  { id: 'w', type: 'custom', customType: WATCH_ENTRY, data: { op: 'desk', id: 'w2', watch: 'second' } },
  message('a1', reply('Scheduled')),
 ]);
 const { hooks } = harness(), { ctx } = context(branch, reply('<summary>Watch w2 is active.</summary>'), '/');
 const session = ctx.sessionManager.getSessionId();
 t.after(() => announceWatches({}, session, undefined));
 for (const running of [[], ['w1: first']]) {
  announceWatches({}, session, running);
  const { compaction } = await hooks.session_before_compact(event(branch), ctx);
  const [, list] = compaction.summary.split('## Watches still running\n');
  assert.equal(list, 'This list supersedes the summary. Rewinding does not undo a cancellation.\n' + (running.length ? 'Each reports back on its own:\n- w1: first' : 'None.'));
 }
});

test("Google's bare refusal of a conversation near or past the window is the overflow Pi compacts and retries for", () => {
 const { hooks } = harness();
 const gemini = { provider: 'google-ai-ultra', id: 'small-test-model', api: 'google-interactions', contextWindow: 10_000 };
 const failed = { role: 'assistant', stopReason: 'error', errorMessage: '400 Invalid input received.', content: [], usage };
 const ctx = branch => ({ model: gemini, sessionManager: { getSessionId: () => 's1', getBranch: () => branch } });
 const long = chain([message('u1', { role: 'user', content: 'x'.repeat(28_000) })]), short = chain([message('u1', { role: 'user', content: 'Hello' })]);
 const changed = hooks.message_end({ message: failed }, ctx(long));
 assert.ok(isContextOverflow(changed.message), changed.message.errorMessage);
 assert.match(changed.message.errorMessage, /^400 Invalid input received\. The conversation is about 7,000 tokens/);
 assert.equal(hooks.message_end({ message: failed }, ctx(short)), undefined, 'a short conversation was refused for something else');
 assert.equal(hooks.message_end({ message: failed }, { ...ctx(long), model: { ...gemini, api: 'anthropic-messages' } }), undefined);
 assert.equal(hooks.message_end({ message: { ...failed, stopReason: 'stop' } }, ctx(long)), undefined);
 assert.equal(hooks.message_end({ message: { ...failed, errorMessage: 'The input token count (1300000) exceeds the maximum number of tokens allowed (1048576).' } }, ctx(long)),
  undefined, 'an error Pi already reads as an overflow');
 // Judged against the window Google enforces (Gemini 4 Neon's 1,048,576 tokens), not a lowered context budget.
 assert.equal(hooks.message_end({ message: failed }, { ...ctx(long), model: { ...gemini, id: 'gemini-4-neon' } }), undefined);
});

test('a summary asked for near the context budget may be as long as the model allows', async () => {
 // SavvyWise Bench: with 486,000 of a 500,000 budget used, summaries were cut off at about 10,000 tokens, and the turn
 // whose request they reused had been allowed 4,900.
 const branch = chain([
  message('u1', { role: 'user', content: 'Go' }),
  message('a1', { role: 'assistant', content: [call('t1', 'codemode', { code: '…' })], provider: 'anthropic', usage, stopReason: 'toolUse' }),
  message('r1', result('t1', 'ok')),
 ]);
 const { hooks } = harness();
 const { ctx } = context(branch, undefined, '/');
 const requests = [];
 ctx.modelRegistry.streamSimple = (model, context, options) => ({ result: async () => {
  requests.push({ model, payload: await options.onPayload({ max_tokens: 128_000, messages: [] }) });
  return reply('<summary>Summary</summary>');
 } });
 ctx.sessionManager.getLeafId = () => 'u1';
 hooks.context_with_system({ messages: [] }, ctx);
 hooks.before_provider_request({ payload: { model: 'claude-opus-5-5', max_tokens: 4_900, messages: [{ role: 'user', content: 'Go' }] } }, ctx);
 const { compaction } = await hooks.session_before_compact(event(branch), ctx);
 assert.equal(compaction.details.request, 'cache');
 assert.equal(requests[0].model.contextWindow, 1_000_000, 'Pi fits the output to the window Opus accepts, not to the budget');
 assert.equal(requests[0].payload.max_tokens, 128_000, "the summary's own cap, not the reused turn's");
});

test('a reply that is not a complete summary cancels the compaction and holds it, instead of saving it or falling back', async () => {
 const branch = chain([message('u1', { role: 'user', content: 'Go' }), message('a1', { role: 'assistant', content: [{ type: 'text', text: 'Done' }], provider: 'anthropic', usage, stopReason: 'stop' })]);
 for (const [answer, why] of [[{ ...reply('<summary>Half'), stopReason: 'length' }, /cut off at the model's output limit/],
  [{ role: 'assistant', stopReason: 'toolUse', content: [call('t', 'read', { path: 'a' })], usage }, /called a tool instead/]]) {
  const { hooks } = harness();
  const { ctx, requests } = context(branch, answer, '/');
  const started = Date.now();
  assert.deepEqual(await hooks.session_before_compact(event(branch), ctx), { cancel: true });
  assert.match(requests.at(-1).notify, why);
  assert.match(compactionFailure('s1', started), why);
 }
 assert.equal(extractSummary('<analysis>a</analysis>\nNo tags, still a summary'), 'No tags, still a summary');
});

test('automatic briefs count the operations a codemode program ran, not the wrapper as well', () => {
 const turn = (names, status = 'ok') => [
  { role: 'assistant', content: [call('t', 'codemode', { code: '…' })], stopReason: 'toolUse' },
  { ...result('t', 'done'), nestedCalls: { calls: names.map((name, i) => ({ id: 't/' + i, name, status })), complete: true } },
  reply('Finished'),
 ];
 assert.equal(substantialTurn(turn(['write'])), true);
 assert.equal(substantialTurn(turn(['read', 'edit'])), true);
 assert.equal(substantialTurn(turn(['edit'], 'error')), false);
 assert.equal(substantialTurn(turn(Array(7).fill('read'))), false);
 assert.equal(substantialTurn(turn(Array(8).fill('read'))), true);
 assert.equal(substantialTurn(turn(['write']).slice(0, -1)), false);
});

test('after a Codex checkpoint the conversation is told its earlier history is searchable, once, when it can search', () => {
 // Summaries lose details the full history has; nothing told a compacted conversation it could still look them up.
 for (const tools of [['read', 'conversation_search'], ['read']]) {
  const { hooks, sent } = harness({ tools });
  hooks.session_compact({ reason: 'threshold', fromExtension: true, compactionEntry: { details: {} } }, { sessionManager: { getSessionId: () => '01a11efb-961f-7166-8384-2911659fc2a9' } });
  if (!tools.includes('conversation_search')) { assert.deepEqual(sent, []); continue; }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.customType, HISTORY_NOTE);
  assert.equal(sent[0].message.display, false);
  assert.deepEqual(sent[0].options, { triggerTurn: false }, 'the note never wakes the conversation');
  assert.match(sent[0].message.content, /conversation_search with session "01a11efb-961f-7166-8384-2911659fc2a9"/);
 }
});
