import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WatchService } from "../src/host/watches.ts";
import { WatchStore } from "../../pi-watch/store.ts";

test("unreadable remote watch events wake their owner once without dropping the link", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "desk-watch-link-")), computer = randomUUID(), agent = randomUUID(), watch = randomUUID();
	const host = { agentDir, deskDirectory: join(agentDir, "desk"), closing: () => false, live: () => true, wake: () => "waking", hints: () => {},
		member: () => true, computers: () => [{ id: computer, name: "Work PC", online: true, watches: true }], self: () => randomUUID(), label: () => "agent", flush: () => {} };
	const service = new WatchService(host), store = new WatchStore(join(agentDir, "party"));
	try {
		const command = "x".repeat(2_418);
		store.insert({ id: watch, agent, home: "", runs: computer, name: "w1", state: "running", created: 1, progress: {},
			spec: { id: "w1", mode: "output", command, cwd: "", created: 1, computer: "Work PC" } });
		// An unlabelled watch's title is its whole command. Desk 0.5.344 sent it whole, the receiver refused the packet,
		// which dropped the link, and the sender sent it again each time the link came back.
		const long = randomUUID(), unreadable = randomUUID(), replies = [];
		await service.receive(computer, { type: "watch-events", events: [
			{ id: long, watch, agent, name: "w1", text: "It ended.", event: { id: "w1", title: `\`${command}\`, waking you when it ends`, status: "Ended" }, created: 2 },
			{ id: unreadable, watch, agent, name: "w1", text: "It ended.", event: { id: "w1", title: 7, status: "Ended" }, created: 3 },
		] }, async packet => { replies.push(packet); });
		assert.deepEqual(replies, [{ type: "watch-acks", ids: [long, unreadable] }]);
		const kept = store.events(agent, "pending");
		assert.deepEqual(kept.map(event => event.id), [long, unreadable]);
		assert.equal(kept[0].event.title.length, 2_000);
		assert.ok(kept[0].event.title.endsWith("…"));
		assert.match(kept[1].text, /w1.*Work PC.*could not be read/);
		assert.equal(kept[1].event, undefined);
		assert.equal(store.get(watch).state, "running");

		const retry = { id: unreadable, watch, agent, text: 42, created: 3 };
		await service.receive(computer, { type: "watch-events", events: [retry] }, async packet => replies.push(packet));
		assert.deepEqual(replies.at(-1), { type: "watch-acks", ids: [unreadable] });
		await service.receive(randomUUID(), { type: "watch-events", events: [{ ...retry, id: randomUUID() }] }, async () => {});
		const outgoing = randomUUID();
		store.addEvent({ id: outgoing, watch, agent, home: computer, name: "w2", text: "ready", created: 4, state: "pending" });
		await service.receive(randomUUID(), { type: "watch-acks", ids: [outgoing] }, async () => {});
		assert.equal(store.outgoing(computer, 1).length, 1);
		await service.receive(computer, { type: "watch-acks", ids: [unreadable, outgoing] }, async () => {});
		assert.equal(store.outgoing(computer, 1).length, 0);
		assert.deepEqual(store.events(agent, "pending").map(event => event.id), [long, unreadable]);
		const end = randomUUID();
		await service.receive(computer, { type: "watch-events", events: [{ ...retry, id: end, ended: "finished" }] }, async () => {});
		assert.equal(store.get(watch).state, "ended");
		assert.equal(store.events(agent, "pending").at(-1).ended, "finished");
	} finally {
		store.close(); await service.close();
		rmSync(agentDir, { recursive: true, force: true });
	}
});
