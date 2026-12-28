import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import { gmailServer, type GmailServer } from "../../../pi-agents/email.ts";
import { atomicJson } from "../../manage/store.ts";
import { RELEASE } from "../shared/release.ts";

/** The most emails one agent sends in a day: a watch that emails at every check would bury Jordan's inbox. */
const DAILY = 30, DAY = 86_400_000;
/** Gmail's step that sends from the account to itself (manage/gmail-send.mjs). */
const SEND = "send_to_self";
interface Sent { at: number; agent: string; subject: string; id: string }

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const linkable = (url: string) => /^(?:https?:|mailto:)/i.test(url);
const CODE = "font-family:Consolas,Menlo,monospace;font-size:13px;background:#f3f3f3;";
const SIZES = [22, 19, 17, 15, 14, 14];

/** An agent's Markdown as an email's HTML and its plain text, which mail apps show where they don't show HTML. */
export function renderEmail(markdown: string): { html: string; text: string } {
	const root = fromMarkdown(markdown.replace(/\r\n?/g, "\n"));
	const html = (node: Nodes): string => {
		const inner = () => "children" in node ? (node.children as Nodes[]).map(html).join("") : "";
		switch (node.type) {
			case "root": return node.children.map(html).join("\n");
			case "paragraph": return `<p style="margin:0 0 12px">${inner()}</p>`;
			case "heading": return `<h${node.depth} style="margin:18px 0 8px;font-size:${SIZES[node.depth - 1]}px">${inner()}</h${node.depth}>`;
			case "text": return escape(node.value).replace(/\n/g, "<br>");
			case "emphasis": return `<em>${inner()}</em>`;
			case "strong": return `<strong>${inner()}</strong>`;
			case "inlineCode": return `<code style="${CODE}padding:1px 4px;border-radius:3px">${escape(node.value)}</code>`;
			case "code": return `<pre style="${CODE}padding:10px;border-radius:4px;white-space:pre-wrap;margin:0 0 12px">${escape(node.value)}</pre>`;
			case "link": return linkable(node.url) ? `<a href="${escape(node.url)}">${inner()}</a>` : inner();
			case "image": return linkable(node.url) ? `<a href="${escape(node.url)}">${escape(node.alt || node.url)}</a>` : escape(node.alt ?? "");
			case "list": {
				const tag = node.ordered ? "ol" : "ul", start = node.ordered && node.start && node.start !== 1 ? ` start="${node.start}"` : "";
				return `<${tag}${start} style="margin:0 0 12px;padding-left:24px">${node.children.map(html).join("")}</${tag}>`;
			}
			// A list item's paragraphs without their margins, so that a tight list stays tight.
			case "listItem": return `<li style="margin:0 0 4px">${node.children.map(child => child.type === "paragraph" ? child.children.map(html).join("") : html(child)).join("<br>")}</li>`;
			case "blockquote": return `<blockquote style="margin:0 0 12px;padding-left:12px;border-left:3px solid #ccc;color:#555">${inner()}</blockquote>`;
			case "thematicBreak": return `<hr style="border:none;border-top:1px solid #ddd;margin:16px 0">`;
			case "break": return "<br>";
			case "html": return escape(node.value);
			default: return "value" in node && typeof node.value === "string" ? escape(node.value) : inner();
		}
	};
	const inline = (node: Nodes): string => {
		const inner = () => "children" in node ? (node.children as Nodes[]).map(inline).join("") : "";
		if (node.type === "text" || node.type === "inlineCode") return node.value;
		if (node.type === "break") return "\n";
		if (node.type === "image") return node.alt ? `${node.alt} (${node.url})` : node.url;
		if (node.type === "link") { const label = inner(); return label === node.url || `mailto:${label}` === node.url ? label : `${label} (${node.url})`; }
		return "value" in node && typeof node.value === "string" ? node.value : inner();
	};
	const indent = (text: string, by: string) => text.split("\n").map((line, index) => (index ? " ".repeat(by.length) : by) + line).join("\n");
	const block = (node: Nodes): string => {
		switch (node.type) {
			case "root": return node.children.map(block).join("\n\n");
			case "code": return node.value.split("\n").map(line => "    " + line).join("\n");
			case "blockquote": return node.children.map(block).join("\n\n").split("\n").map(line => "> " + line).join("\n");
			case "thematicBreak": return "----";
			case "list": return node.children.map((item, index) => indent(item.children.map(block).join("\n"),
				node.ordered ? `${(node.start ?? 1) + index}. ` : "- ")).join(node.spread ? "\n\n" : "\n");
			default: return inline(node);
		}
	};
	return { html: `<!doctype html><html><body><div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#202124;max-width:760px">${html(root)}</div></body></html>`, text: block(root) };
}

/**
 * Calls one tool of an MCP server over standard input and output, then ends the server: Desk starts the Gmail
 * connection for each email, which keeps its own sign-in and token refresh.
 */
async function callTool(server: GmailServer, agentDir: string, name: string, args: Record<string, unknown>): Promise<string> {
	const child = spawn(server.command, server.args ?? [], { cwd: server.cwd ? server.cwd.replace(/^~(?=[\\/]|$)/, homedir()) : agentDir,
		env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
	const fail = (error: Error) => { for (const waiting of pending.values()) waiting.reject(error); pending.clear(); };
	let buffer = "", next = 0;
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		buffer += chunk;
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			const line = buffer.slice(0, end).trim();
			buffer = buffer.slice(end + 1);
			let message: { id?: unknown; result?: unknown; error?: { message?: string } };
			try { message = JSON.parse(line); } catch { continue; }
			const waiting = typeof message.id === "number" ? pending.get(message.id) : undefined;
			if (!waiting) continue;
			pending.delete(message.id as number);
			if (message.error) waiting.reject(Error(message.error.message ?? "The Gmail connection refused the request."));
			else waiting.resolve(message.result);
		}
	});
	child.stdin.on("error", () => {});
	child.on("error", error => fail(error));
	child.on("exit", code => fail(Error(`The Gmail connection stopped (${code ?? "signal"}).`)));
	const write = (message: Record<string, unknown>) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
	const request = <T>(method: string, params: unknown) => new Promise<T>((resolve, reject) => {
		const id = ++next;
		pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
		write({ id, method, params });
	});
	const timer = setTimeout(() => fail(Error("The Gmail connection didn't answer within 90 seconds.")), 90_000);
	try {
		await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "pi-desk", version: RELEASE.version } });
		write({ method: "notifications/initialized" });
		const listed = await request<{ tools?: { name?: string }[] }>("tools/list", {});
		if (!listed.tools?.some(tool => tool.name === name))
			throw Error("This computer's Gmail connection can't send email for Desk yet: its server must load pi-desk/manage/gmail-send.mjs (see pi-desk/HOME.md). Nothing was sent.");
		const result = await request<{ content?: { type?: string; text?: string }[]; isError?: boolean }>("tools/call", { name, arguments: args })
			.catch((error: Error) => { throw Error(`${error.message} Whether the email went is unconfirmed: check Gmail's Sent before sending it again.`); });
		const text = (result.content ?? []).filter(part => part.type === "text").map(part => part.text ?? "").join("\n");
		if (result.isError) throw Error(text || "Gmail did not confirm delivery. Check Sent before sending again.");
		return text;
	} finally { clearTimeout(timer); child.stdin.end(); child.kill(); }
}

let queue: Promise<unknown> = Promise.resolve();
/**
 * Emails Jordan, from his Gmail account to itself, for an agent here or on another computer: its Markdown with a line
 * saying which agent sent it, from which computer. Emails go one at a time, and each is recorded in emails.json in
 * Desk's data folder for a week, which sets the daily limit. Resolves to Gmail's message ID and the address.
 */
export function sendEmail(options: { agentDir: string; directory: string; agent: string; name: string; computer: string; subject: string; markdown: string }): Promise<{ id: string; to: string }> {
	const job = queue.then(async () => {
		const server = gmailServer(options.agentDir);
		if (!server) throw Error("Pi has no Gmail connection on this computer. Nothing was sent.");
		const file = join(options.directory, "emails.json"), now = Date.now();
		let sent: Sent[] = [];
		try { sent = (JSON.parse(readFileSync(file, "utf8")) as { sent?: Sent[] }).sent?.filter(item => item.at > now - 7 * DAY) ?? []; } catch { /* None yet. */ }
		const today = sent.filter(item => item.agent === options.agent && item.at > now - DAY);
		if (today.length >= DAILY) throw Error(`Desk sends at most ${DAILY} emails a day for one agent, and ${options.name} has sent ${DAILY} since ${new Date(today[0]!.at).toISOString()}. Put more into each email. Nothing was sent.`);
		const { html, text } = renderEmail(options.markdown);
		const by = `Sent by ${options.name} on ${options.computer}, through Pi Desk.`;
		const reply = await callTool(server, options.agentDir, SEND, { subject: options.subject, text: `${text}\n\n-- \n${by}`,
			html: html.replace("</div></body>", `<p style="margin:24px 0 0;padding-top:8px;border-top:1px solid #ddd;color:#777;font-size:12px">${escape(by)}</p></div></body>`) });
		let value: { id?: unknown; to?: unknown };
		try { value = JSON.parse(reply); } catch { value = {}; }
		if (typeof value.id !== "string" || typeof value.to !== "string") throw Error("Gmail did not return the sent email's ID. Check Sent before sending again.");
		atomicJson(file, { sent: [...sent, { at: now, agent: options.agent, subject: options.subject, id: value.id }] });
		return { id: value.id, to: value.to };
	});
	queue = job.catch(() => {});
	return job;
}
