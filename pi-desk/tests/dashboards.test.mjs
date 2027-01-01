import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { running, saveDashboard, serving, startDashboard, stopDashboard } from "../../pi-dashboards/store.ts";
import { Dashboards } from "../src/host/dashboards.ts";

const freePort = () => new Promise(resolve => {
	const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); });
});

test("an agent's restart of a dashboard starts it once, while Desk starts what should run", async t => {
	const directory = mkdtempSync(join(tmpdir(), "pi-desk-dashboards-")), port = await freePort();
	// It notes each start, and takes a moment to end.
	const page = `require("node:fs").appendFileSync("starts", "x");
		require("node:http").createServer((_, response) => response.end()).listen(${port}, "127.0.0.1");
		process.once("SIGTERM", () => setTimeout(process.exit, 200));`;
	const { key } = await saveDashboard(directory, { name: "Page", command: `"${process.execPath}" -e '${page}'`, port }, directory);
	let desk;
	t.after(async () => {
		desk?.close(); await stopDashboard(directory, key);
		await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	await startDashboard(directory, key); await serving(directory, key);
	// Desk waits before it repeats a start of its own; one that it finds running, it would start again at once.
	desk = new Dashboards(directory, () => {}); desk.start();
	await startDashboard(directory, key); await serving(directory, key);
	assert.equal(readFileSync(join(directory, "starts"), "utf8"), "xx");
	assert.ok(running(directory, key)?.pid, "Desk knows its process");
});
