import assert from 'node:assert/strict';
import test from 'node:test';
import { contextLeft } from '../extensions/context-left.ts';

/** What a tool result gets added to it when the reply that made the call used `tokens` of a 500,000 window. */
function added(tokens, compaction) {
 const hooks = {};
 contextLeft({ on: (name, fn) => hooks[name] = fn, getSettings: () => ({ compaction }) });
 const entry = { id: 'a1', parentId: null, type: 'message', message: { role: 'assistant', content: [], usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens } } };
 const ctx = { model: { provider: 'anthropic', id: 'claude-opus-5-6', contextWindow: 500_000 }, sessionManager: { getLeafEntry: () => entry, getEntry: () => undefined } };
 return hooks.tool_result({ toolCallId: 't1', toolName: 'codemode', content: [], isError: false }, ctx)?.content.at(-1).text;
}

// 22 to 26 December 2026: with a few thousand tokens showing, agents ended their turns with a release half done.
test('the tokens left are counted down to 40,000 before a summary, and to nothing when there will be none', () => {
 const summarised = { enabled: true, reserveTokens: 60_000 };
 assert.match(added(300_000, summarised), /^\n\[Context: 1(?:40|39),000 tokens left before the automatic summary\]$/);
 assert.match(added(395_000, summarised), /4[45],000 tokens left/);
 assert.equal(added(401_000, summarised), undefined);
 assert.equal(added(439_000, summarised), undefined);
 assert.match(added(499_000, { enabled: false }), /^\n\[Context: (?:1,000|0) tokens left\]$/);
});
