import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { atomicJson } from "../../manage/store.ts";

/** Default loopback port matching git's per-host proxy configuration. */
export const GITHUB_PROXY_PORT = 8877;
const FILE = "github-proxy.json";
const HOST_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface GitHubProxyState { enabled: boolean; listening: boolean; port: number; error?: string }

export interface GitHubProxyOptions {
	port?: number;
	/** Delay before retrying a failed bind (e.g. EADDRINUSE while an old proxy exits). */
	retryMs?: number;
	/** Override upstream connection (used in tests). */
	dial?: (host: string, port: number) => Socket;
}

/** Loopback CONNECT targets allowed through the built-in proxy: GitHub HTTPS hosts only. */
export function allowedGitHubHost(raw: string): boolean {
	const host = raw.trim().toLowerCase();
	if (!host || host.length > 253 || !HOST_NAME.test(host)) return false;
	return host === "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com");
}

function parseAuthority(authority: string | undefined): { host: string; port: number } | undefined {
	if (!authority) return;
	const colon = authority.lastIndexOf(":");
	if (colon <= 0 || colon === authority.length - 1) return;
	const host = authority.slice(0, colon), port = Number(authority.slice(colon + 1));
	if (!Number.isInteger(port) || port < 1 || port > 65535) return;
	return { host, port };
}

function readEnabled(directory: string): boolean {
	try { return JSON.parse(readFileSync(join(directory, FILE), "utf8"))?.enabled === true; }
	catch { return false; }
}

/**
 * Loopback-only HTTP CONNECT relay for GitHub HTTPS traffic, running in-process inside the Desk host.
 * Lets git and Desk's own updater reach GitHub through Node when corporate policy blocks git.exe directly.
 */
export class GitHubProxy {
	private readonly directory: string;
	private readonly changed: () => void;
	private readonly dial: (host: string, port: number) => Socket;
	private readonly sockets = new Set<Duplex>();
	private server?: Server;
	private enabled = false;
	private listening = false;
	private port: number;
	private retryMs: number;
	private retryTimer?: ReturnType<typeof setTimeout>;
	private error?: string;
	private serial: Promise<void> = Promise.resolve();
	private closed = false;

	constructor(directory: string, changed: () => void, options?: GitHubProxyOptions) {
		this.directory = directory;
		this.changed = changed;
		this.port = options?.port ?? GITHUB_PROXY_PORT;
		this.retryMs = options?.retryMs ?? 10_000;
		this.dial = options?.dial ?? ((host, port) => connect({ host, port }));
	}

	get view(): GitHubProxyState {
		return { enabled: this.enabled, listening: this.listening, port: this.port, ...(this.error ? { error: this.error } : {}) };
	}

	async start(): Promise<void> {
		this.enabled = readEnabled(this.directory);
		if (this.enabled) await this.run(() => this.listen());
	}

	async setEnabled(enabled: boolean): Promise<GitHubProxyState> {
		if (this.closed) return this.view;
		await this.run(async () => {
			this.enabled = enabled;
			atomicJson(join(this.directory, FILE), { enabled });
			if (enabled) await this.listen();
			else await this.stopServer();
			this.changed();
		});
		return this.view;
	}

	async close(): Promise<void> {
		this.closed = true;
		this.clearRetry();
		await this.run(() => this.stopServer());
	}

	private clearRetry(): void {
		if (!this.retryTimer) return;
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
	}

	private scheduleRetry(): void {
		if (this.closed || !this.enabled || this.listening || this.retryTimer || this.retryMs <= 0) return;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			if (!this.closed && this.enabled && !this.listening) void this.run(() => this.listen());
		}, this.retryMs);
		this.retryTimer.unref();
	}

	private run(work: () => Promise<void>): Promise<void> {
		const next = this.serial.then(work, work);
		this.serial = next.catch(() => {});
		return next;
	}

	private async listen(): Promise<void> {
		if (this.closed) return;
		if (this.server && this.listening) return;
		await this.stopServer();
		const server = createServer((_req: IncomingMessage, res) => {
			res.writeHead(405, { Connection: "close", Allow: "CONNECT" });
			res.end();
		});
		server.on("connect", (req, client, head) => this.handleConnect(req, client, head));
		server.on("clientError", (_error, socket) => {
			if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
		});
		this.error = undefined;
		try {
			await new Promise<void>((resolve, reject) => {
				const onError = (error: NodeJS.ErrnoException) => reject(error);
				server.once("error", onError);
				server.listen(this.port, "127.0.0.1", () => {
					server.off("error", onError);
					resolve();
				});
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			this.error = code === "EADDRINUSE"
				? `Port ${this.port} is already in use by another program.`
				: `Could not listen on 127.0.0.1:${this.port}${code ? ` (${code})` : ""}.`;
			this.listening = false;
			server.close();
			this.scheduleRetry();
			this.changed();
			return;
		}
		this.clearRetry();
		const address = server.address();
		if (address && typeof address === "object") this.port = address.port;
		server.on("error", error => {
			const code = (error as NodeJS.ErrnoException)?.code;
			this.error = `Proxy listener error${code ? ` (${code})` : ""}.`;
			this.listening = false;
			this.scheduleRetry();
			this.changed();
		});
		this.server = server;
		this.listening = true;
		this.changed();
	}

	private async stopServer(): Promise<void> {
		this.clearRetry();
		const server = this.server;
		this.server = undefined;
		this.listening = false;
		this.error = undefined;
		for (const socket of this.sockets) socket.destroy();
		this.sockets.clear();
		if (!server) return;
		await new Promise<void>(resolve => {
			server.close(() => resolve());
			server.closeAllConnections?.();
		});
	}

	private track(socket: Duplex): void {
		this.sockets.add(socket);
		socket.once("close", () => this.sockets.delete(socket));
	}

	private handleConnect(req: IncomingMessage, client: Duplex, head: Buffer): void {
		this.track(client);
		const target = parseAuthority(req.url);
		if (!target || target.port !== 443 || !allowedGitHubHost(target.host)) {
			client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		const upstream = this.dial(target.host, target.port);
		this.track(upstream);
		(client as Socket).setNoDelay?.(true);
		upstream.setNoDelay?.(true);
		let established = false;
		const fail = () => {
			if (!established && client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
			else client.destroy();
			upstream.destroy();
		};
		upstream.once("connect", () => {
			established = true;
			if (!client.writable) { upstream.destroy(); return; }
			client.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: Pi-Desk\r\n\r\n");
			if (head.length) upstream.write(head);
			upstream.pipe(client);
			client.pipe(upstream);
		});
		upstream.on("error", fail);
		client.on("error", () => upstream.destroy());
		client.once("close", () => upstream.destroy());
		upstream.once("close", () => client.destroy());
	}
}
