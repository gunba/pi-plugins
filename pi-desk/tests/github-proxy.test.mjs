import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer as createNetServer } from "node:net";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedGitHubHost, GitHubProxy } from "../src/host/github-proxy.ts";
import { reachableProxy } from "../manage/release-network.ts";

test("allowedGitHubHost accepts GitHub domains only", () => {
	for (const host of ["github.com", "GITHUB.COM", "api.github.com", "codeload.github.com", "gist.github.com", "raw.githubusercontent.com", "release-assets.githubusercontent.com"]) {
		assert.equal(allowedGitHubHost(host), true, host);
	}
	for (const host of ["", "example.com", "evilgithub.com", "github.com.evil.com", "githubusercontent.com", "127.0.0.1", "140.82.121.4", "a..github.com"]) {
		assert.equal(allowedGitHubHost(host), false, host);
	}
});

test("GitHubProxy relays allowed CONNECT targets, blocks others, persists state, and reports port conflicts", async () => {
	const directory = mkdtempSync(join(tmpdir(), "desk-gh-proxy-"));
	// Echo TCP server pretending to be upstream GitHub:443 via injected dial.
	const upstream = createNetServer(socket => socket.pipe(socket));
	await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
	const upstreamPort = upstream.address().port;

	let changes = 0;
	const proxy = new GitHubProxy(directory, () => { changes++; }, {
		port: 0,
		dial: () => connect({ host: "127.0.0.1", port: upstreamPort }),
	});
	try {
		await proxy.start();
		assert.deepEqual(proxy.view, { enabled: false, listening: false, port: 0 });

		const enabled = await proxy.setEnabled(true);
		assert.equal(enabled.enabled, true);
		assert.equal(enabled.listening, true);
		assert.ok(enabled.port > 0);
		assert.equal(enabled.error, undefined);
		assert.ok(changes >= 1);

		// Allowed CONNECT to github.com:443 tunnels bytes bidirectionally.
		const tunnelled = await new Promise((resolve, reject) => {
			const req = httpRequest({ host: "127.0.0.1", port: enabled.port, method: "CONNECT", path: "github.com:443" });
			req.once("connect", (res, socket) => {
				assert.equal(res.statusCode, 200);
				socket.write("hello-github");
				socket.once("data", chunk => { socket.destroy(); resolve(chunk.toString("utf8")); });
			});
			req.once("error", reject);
			req.end();
		});
		assert.equal(tunnelled, "hello-github");

		// Disallowed host -> 403.
		const blockedHost = await new Promise((resolve, reject) => {
			const req = httpRequest({ host: "127.0.0.1", port: enabled.port, method: "CONNECT", path: "example.com:443" });
			req.once("connect", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
			req.once("error", reject);
			req.end();
		});
		assert.equal(blockedHost, 403);

		// Disallowed port -> 403.
		const blockedPort = await new Promise((resolve, reject) => {
			const req = httpRequest({ host: "127.0.0.1", port: enabled.port, method: "CONNECT", path: "github.com:80" });
			req.once("connect", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
			req.once("error", reject);
			req.end();
		});
		assert.equal(blockedPort, 403);

		// Plain HTTP GET -> 405.
		const blockedMethod = await new Promise((resolve, reject) => {
			const req = httpRequest({ host: "127.0.0.1", port: enabled.port, method: "GET", path: "/" }, res => {
				res.resume();
				resolve(res.statusCode);
			});
			req.once("error", reject);
			req.end();
		});
		assert.equal(blockedMethod, 405);

		// Conflict on the same port surfaces a clear error without throwing, and auto-recovers once freed.
		const conflictDir = mkdtempSync(join(tmpdir(), "desk-gh-conflict-"));
		const blocker = createNetServer();
		await new Promise(resolve => blocker.listen(0, "127.0.0.1", resolve));
		const occupiedPort = blocker.address().port;
		let recovered;
		const recoveredPromise = new Promise(resolve => { recovered = resolve; });
		const second = new GitHubProxy(conflictDir, () => {
			if (second.view.listening) recovered();
		}, { port: occupiedPort, retryMs: 50 });
		try {
			const state = await second.setEnabled(true);
			assert.equal(state.enabled, true);
			assert.equal(state.listening, false);
			assert.match(state.error ?? "", /already in use/);
			await new Promise(resolve => blocker.close(resolve));
			await Promise.race([
				recoveredPromise,
				new Promise((_, reject) => setTimeout(() => reject(new Error("GitHubProxy did not retry and bind after port freed")), 2000)),
			]);
			assert.equal(second.view.listening, true);
			assert.equal(second.view.error, undefined);
		} finally {
			await second.close();
			blocker.close();
			rmSync(conflictDir, { recursive: true, force: true });
		}

		// Persists enabled across restart.
		await proxy.close();
		const restarted = new GitHubProxy(directory, () => {}, { port: 0 });
		try {
			await restarted.start();
			assert.equal(restarted.view.enabled, true);
			assert.equal(restarted.view.listening, true);
			await restarted.setEnabled(false);
			assert.equal(restarted.view.enabled, false);
			assert.equal(restarted.view.listening, false);
		} finally {
			await restarted.close();
		}
	} finally {
		await proxy.close();
		await new Promise(resolve => upstream.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("reachableProxy keeps listening loopback and non-loopback proxies, and drops dead loopback proxies", async () => {
	const listener = createNetServer();
	await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
	const activePort = listener.address().port;

	const dead = createNetServer();
	await new Promise(resolve => dead.listen(0, "127.0.0.1", resolve));
	const closedPort = dead.address().port;
	await new Promise(resolve => dead.close(resolve));

	try {
		assert.equal(await reachableProxy(`http://127.0.0.1:${activePort}`), `http://127.0.0.1:${activePort}`);
		assert.equal(await reachableProxy(`http://127.0.0.1:${closedPort}`), undefined);
		assert.equal(await reachableProxy("http://proxy.corp.example:8080"), "http://proxy.corp.example:8080");
		assert.equal(await reachableProxy(undefined), undefined);
	} finally {
		await new Promise(resolve => listener.close(resolve));
	}
});
