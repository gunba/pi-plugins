import { mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * The program that starts Desk's host and conversations: Node, on Linux through a link named pi-desk in Desk's data
 * folder. CachyOS's ananicy-cpp keeps every process named node at the lowest priority, where Desk's host waited five
 * times as long as it ran. Its children start at its priority, so agents' commands lower their own (pi-watch/runner.mjs).
 */
export function ownNode(directory: string): string {
	if (process.platform !== "linux") return process.execPath;
	const link = join(directory, "pi-desk");
	try {
		try { if (readlinkSync(link) === process.execPath) return link; } catch { /* not made yet */ }
		mkdirSync(directory, { recursive: true });
		symlinkSync(process.execPath, `${link}.${process.pid}`);
		renameSync(`${link}.${process.pid}`, link);
		return link;
	} catch { return process.execPath; /* Desk still runs, at whatever priority node gets. */ }
}
