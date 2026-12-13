import { useSyncExternalStore } from "react";

/**
 * How conversations show tool use on this device: every call on its own line ("each"), or each run of calls and
 * thinking between things said as one line that shows the latest call ("runs").
 */
export type ToolUse = "each" | "runs";
const KEY = "pi-desk:tool-use";
const listeners = new Set<() => void>();
// Storage can be refused (a private window, a full quota); the choice then lasts until the page reloads.
let fallback: ToolUse | undefined;

export function toolUse(): ToolUse {
	if (fallback) return fallback;
	try { return localStorage.getItem(KEY) === "runs" ? "runs" : "each"; } catch { return "each"; }
}
export function chooseToolUse(value: ToolUse): void {
	try { localStorage.setItem(KEY, value); fallback = undefined; } catch { fallback = value; }
	for (const listener of listeners) listener();
}
// Another window of Desk on this device changed it, or cleared storage.
if (typeof addEventListener === "function") addEventListener("storage", event => {
	if (event.key === KEY || event.key === null) for (const listener of listeners) listener();
});

export function useToolUse(): ToolUse {
	return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, toolUse, () => "each");
}
