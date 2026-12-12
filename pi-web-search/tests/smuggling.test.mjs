import assert from "node:assert/strict";
import test from "node:test";
import { knownNumbers, learnedText, smuggledFigures } from "../extensions/smuggling.ts";
import { search } from "../extensions/web-search.ts";

const user = content => ({ type: "message", message: { role: "user", content } });
const reply = text => ({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
const known = branch => knownNumbers(learnedText(branch));
const figures = (said, ...queries) => smuggledFigures({ goal: "Find the data", queries }, known([user(said)])).map(item => item.figure);

test("a figure the model guessed is refused; one it was given or read is searched", () => {
	assert.deepEqual(figures("What is the 95th percentile of hourly rates charged by therapists in Seattle?",
		"Seattle therapist $250 per hour", "therapist fee survey Seattle"), ["$250"]);
	const branch = [user("Is $180 high for therapy?"), reply("Maybe $250."),
		{ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "Rates run from $120, to $1,200." }] } },
		{ type: "message", message: { role: "bashExecution", command: "grep fee notes.txt", output: "fee: $310" } }];
	assert.deepEqual(smuggledFigures({ goal: "therapy fees", queries: ["$180 therapy", "$120 session", "$1200 session", "$310 fee", "$250 therapist"] }, known(branch))
		.map(item => item.figure), ["$250"]);
});

test("amounts are compared by value, scaled, in ranges and in other currencies", () => {
	assert.deepEqual(figures("My budget is $250k", "renovation $250,000"), []);
	assert.deepEqual(figures("Revenue is $1.5M", "SaaS $1,500,000 valuation"), []);
	assert.deepEqual(figures("Valuation is $2,000,000,000", "startup $2B funding"), []);
	assert.deepEqual(figures("Find 2 examples of seed rounds", "seed round $2 million"), ["$2 million"]);
	assert.deepEqual(figures("Check line 250", "staff engineer $250k salary"), ["$250k"]);
	assert.deepEqual(figures("Between $500,000 and $1,500,000", "homes $500k-$1.5m"), []);
	assert.deepEqual(figures("Between $500 and $2,000", "laptops $500 to $2k"), []);
	assert.deepEqual(figures("Rates near $200", "therapist $200-300 Seattle", "USD 250 therapy", "120 AUD session", "€ 80 session"), ["$200-300", "USD 250", "120 AUD", "€ 80"]);
	assert.deepEqual(figures("How do bash positional parameters work?", "bash $1 $2 positional"), []);
});

test("digits inside words, hashes and units don't count as figures the model was given", () => {
	assert.deepEqual(figures("Timeout is 250ms; disk 400mb; id abc300def", "therapist $250", "$400 session", "$300 rate"), ["$250", "$400", "$300"]);
	// A copied conversation keeps the parent's user messages in its checkpoint, beside encrypted state.
	const fork = { type: "custom_message", content: "Parent context summary", details: { sourceDetails: { checkpoint: { output: [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Budget $900" }] }, { type: "compaction", encrypted_content: "x250y 777" }] } } } };
	assert.deepEqual(smuggledFigures({ goal: "laptops", queries: ["laptop $900", "laptop $777"] }, known([fork])).map(item => item.figure), ["$777"]);
});

test("a refused figure runs when searched again in a later step, not alongside the first", async () => {
	const calls = [], branch = [user("What do Seattle therapists charge?")];
	const mcp = { call: async (_name, args) => { calls.push(args.search_queries); return JSON.stringify({ results: [] }); } };
	const ctx = { sessionManager: { getSessionId: () => "smuggling", getBranch: () => branch }, model: { id: "model" } };
	const params = { goal: "Seattle therapist fees", queries: ["Seattle therapist $250 per hour"] };
	await assert.rejects(search(params, undefined, ctx, undefined, mcp), /^Error: Not searched: leave \$250 out/);
	await assert.rejects(search(params, undefined, ctx, undefined, mcp), /Not searched/);
	// The refusal, saved as the search's result, names the figure.
	branch.push({ type: "message", message: { role: "toolResult", toolName: "web_search", isError: true, content: [{ type: "text", text: "Not searched: leave $250 out" }] } });
	await assert.rejects(search(params, undefined, ctx, undefined, mcp), /Not searched/);
	branch.push(reply("I'll search for it anyway."));
	await search(params, undefined, ctx, undefined, mcp);
	assert.deepEqual(calls, [["Seattle therapist $250 per hour"]]);
});
