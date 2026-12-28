import { readFileSync } from "node:fs";
import { join } from "node:path";

/** What a computer announces when it can send agents' emails to Jordan (pi-desk host email.ts). */
export const EMAIL = "email";
export interface GmailServer { command: string; args?: string[]; cwd?: string; env?: Record<string, string> }
/** The Gmail connection that Pi has on this computer, mcp.json's "gmail" server, through which Desk sends email. */
export function gmailServer(agentDir: string): GmailServer | undefined {
	try {
		const server = (JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")) as { mcpServers?: Record<string, GmailServer> }).mcpServers?.gmail;
		return typeof server?.command === "string" ? server : undefined;
	} catch { return undefined; }
}
