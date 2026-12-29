import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

/** The file that holds what Jordan did on a page (its desk.save): one for each page a conversation shows, by the page's path. */
export function pageStateFile(agentDir: string, session: string, path: string): string {
	const page = process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
	return join(agentDir, "pages", session, `${createHash("sha256").update(page).digest("hex").slice(0, 16)}.json`);
}
