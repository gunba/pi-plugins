import { useSyncExternalStore } from "react";

/**
 * How the sidebar lists conversations on this device: in the groups Home keeps ("groups"), or under the computer each
 * runs on ("computers"). Until chosen, by computer on a phone, where the list is a drawer.
 */
export type SidebarMode = "groups" | "computers";
const KEY = "pi-desk:sidebar-list";
const listeners = new Set<() => void>();
// Storage can be refused (a private window, a full quota); the choice then lasts until the page reloads.
let fallback: SidebarMode | undefined;

export function sidebarMode(): SidebarMode {
	let saved: string | null | undefined = fallback;
	try { saved ??= localStorage.getItem(KEY); } catch { /* Not chosen. */ }
	return saved === "groups" || saved === "computers" ? saved : innerWidth > 760 ? "groups" : "computers";
}
export function chooseSidebarMode(value: SidebarMode): void {
	try { localStorage.setItem(KEY, value); fallback = undefined; } catch { fallback = value; }
	for (const listener of listeners) listener();
}
// Another window of Desk on this device changed it, or cleared storage.
if (typeof addEventListener === "function") addEventListener("storage", event => {
	if (event.key === KEY || event.key === null) for (const listener of listeners) listener();
});

export function useSidebarMode(): SidebarMode {
	return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, sidebarMode, () => "computers");
}
