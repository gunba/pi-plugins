import assert from "node:assert/strict";
import test from "node:test";
import { partyComputer } from "../../pi-agents/network.ts";
import { announcementFor } from "../src/host/party-network.ts";

// 28 Dec 2026: with "email", Sydney announced 17 operations, and the other computers dropped the link with it, as they
// refused more than 16.
test("a computer announcing more than 16 operations stays linked with older and newer computers", () => {
	const self = { name: "server", platform: "linux", version: "0.5.541", operations: Array.from({ length: 17 }, (_, index) => `operation-${index}`) };
	assert.deepEqual(partyComputer(self), self);
	for (const peer of [undefined, { ...self, version: "0.5.540" }]) assert.deepEqual(announcementFor(self, peer)?.operations, self.operations.slice(0, 16));
	assert.equal(announcementFor(self, { ...self, version: "0.5.541" }), self);
	assert.equal(announcementFor(self, { ...self, version: "0.6.0" }), self);
});
