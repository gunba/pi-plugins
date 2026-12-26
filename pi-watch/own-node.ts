import { mkdirSync, readlinkSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * Node, for a process that lives long: on Linux through a link in `directory` with a name of its own. CachyOS's
 * ananicy-cpp keeps every process named node at the lowest priority, where Desk's host waited five times as long as it
 * ran, and what such a process starts inherits that. Desk's host and conversations run as pi-desk, and the process that
 * runs watched commands (runner.mjs) as pi-watch.
 */
export function ownNode(directory: string, name: "pi-desk" | "pi-watch"): string {
	if (process.platform !== "linux") return process.execPath;
	const link = join(directory, name);
	try {
		try { if (readlinkSync(link) === process.execPath) return link; } catch { /* not made yet */ }
		mkdirSync(directory, { recursive: true });
		symlinkSync(process.execPath, `${link}.${process.pid}`);
		renameSync(`${link}.${process.pid}`, link);
		return link;
	} catch { return process.execPath; /* It still runs, at whatever priority node gets. */ }
}
