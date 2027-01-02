import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PhoneNotices } from "../src/host/phone-notices.ts";

test("Home stopping on an error goes to the phone once, until a turn goes through again", async t => {
	const directory = mkdtempSync(join(tmpdir(), "pi-phone-notices-")), file = join(directory, "home.jsonl"), sent = [];
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	// Waits for the reading of each turn's end itself: a fixed time was too short on a busy computer.
	let read;
	const start = () => {
		const notices = new PhoneNotices({ directory: () => directory, computer: () => "computer", send: async notice => { sent.push(notice); } }), stopped = notices.stopped.bind(notices);
		notices.stopped = view => read = stopped(view);
		return notices;
	};
	let notices = start();
	const view = { key: "home-key", name: "Home", home: true, state: "ready", cwd: directory, file, wakes: Date.now() + 60_000 };
	const turn = async message => {
		writeFileSync(file, `{"type":"session"}\n${JSON.stringify({ type: "message", message: { role: "assistant", provider: "openai-codex", content: [], ...message } })}\n`);
		notices.observe({ type: "worker", key: view.key, message: { type: "event", event: { type: "agent_settled" } } });
		notices.observe({ type: "session", session: { ...view, snapshot: { activity: "idle" } } });
		await read;
	};
	const refused = { stopReason: "error", errorMessage: "Codex error: Invalid prompt: your prompt was flagged as potentially violating our usage policy." };

	await turn(refused);
	assert.deepEqual(sent.map(({ title, body, session }) => [title, body, session]), [["Home stopped", refused.errorMessage, "home"]]);
	await turn(refused);
	notices = start();
	await turn(refused);
	assert.equal(sent.length, 1, "said once, also after Desk restarts");

	await turn({ stopReason: "stop" });
	await turn({ stopReason: "error", errorMessage: "You have hit your ChatGPT usage limit (pro plan). Try again in ~195 min." });
	assert.equal(sent.length, 1, "a usage limit resets by itself");
	await turn(refused);
	assert.equal(sent.length, 2);
});
