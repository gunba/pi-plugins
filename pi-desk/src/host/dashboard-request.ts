import { request as httpRequest } from "node:http";
import type { DashboardAnswer, DashboardRequest } from "../shared/dashboards.ts";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
/** An answer travels to the browser as one message (secure-channel.ts allows 32 MB, and base64 adds a third). */
const MOST = 20 * 1024 * 1024;
const QUIET_MS = 60_000;
/** Set here for the dashboard's own address, or about the connection rather than the request. */
const OWN = new Set(["host", "origin", "referer", "cookie", "connection", "accept-encoding", "content-length", "transfer-encoding", "keep-alive", "upgrade", "proxy-authorization", "te", "trailer", "expect"]);
/** The browser gets the whole body, decoded, inside Desk's page. */
const DROPPED = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "set-cookie", "x-frame-options", "strict-transport-security", "alt-svc"]);

/**
 * Passes a request from a dashboard's page on another device to the dashboard, as if its page on this computer had
 * made it: a server that checks Host or Origin sees its own address. Redirects are answered, not followed.
 */
export function requestDashboard(port: number, { method, path, headers, body }: DashboardRequest): Promise<DashboardAnswer> {
	const own = `http://127.0.0.1:${port}`;
	if (!METHODS.has(method)) throw new Error("Unknown request method.");
	if (!path.startsWith("/") || new URL(path, own).origin !== own) throw new Error("A dashboard's page can only ask its own server.");
	const bytes = body === undefined ? undefined : Buffer.from(body, "base64");
	const sent: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) if (typeof value === "string" && !OWN.has(name.toLowerCase()) && !/^(?:sec|proxy)-/i.test(name)) sent[name] = value;
	return new Promise((resolve, reject) => {
		const outgoing = httpRequest({ host: "127.0.0.1", port, method, path, agent: false, timeout: QUIET_MS, headers: { ...sent, host: `127.0.0.1:${port}`,
			...(method === "GET" || method === "HEAD" ? {} : { origin: own, "content-length": String(bytes?.length ?? 0) }) } }, response => {
			if (/^text\/event-stream/i.test(response.headers["content-type"] ?? "")) {
				outgoing.destroy(); reject(new Error("A live stream (EventSource) only works on the dashboard's own computer.")); return;
			}
			const parts: Buffer[] = [];
			let size = 0;
			response.on("data", (part: Buffer) => {
				size += part.length;
				if (size > MOST) { outgoing.destroy(); reject(new Error("This file is too large to open on another device.")); return; }
				parts.push(part);
			});
			response.on("error", reject);
			response.on("end", () => {
				const kept: Record<string, string> = {};
				for (const [name, value] of Object.entries(response.headers)) if (value !== undefined && !DROPPED.has(name)) kept[name] = Array.isArray(value) ? value.join(", ") : value;
				// Desk decides who may frame it.
				const policy = kept["content-security-policy"]?.split(";").filter(rule => !/^\s*frame-ancestors\b/i.test(rule)).join(";").trim();
				if (policy) kept["content-security-policy"] = policy; else delete kept["content-security-policy"];
				// A redirect to its own address stays on the page's.
				if (kept.location?.startsWith(own)) kept.location = kept.location.slice(own.length) || "/";
				resolve({ status: response.statusCode ?? 502, headers: kept, body: Buffer.concat(parts).toString("base64") });
			});
		});
		outgoing.on("timeout", () => outgoing.destroy(new Error("The dashboard didn't answer.")));
		outgoing.on("error", reject);
		outgoing.end(bytes);
	});
}
