import type { PointerEvent as ReactPointerEvent } from "react";

/**
 * Panes whose width the user sets by dragging an edge: the CSS variable each sets, where it is kept, the edge dragged
 * (a pane on the right is dragged by its left edge), its narrowest width and widest share of the window, and the
 * width it leaves its neighbours within its parent.
 */
const panes = {
	"--work-pane": { key: "pi-desk:work-pane-width", edge: "left", min: 320, max: 0.7, rest: 0 },
	"--side-panel": { key: "pi-desk:side-panel-width", edge: "left", min: 320, max: 0.7, rest: 0 },
	"--home-side": { key: "pi-desk:home-side-width", edge: "left", min: 300, max: 0.5, rest: 480 },
	"--home-chat": { key: "pi-desk:home-chat-width", edge: "left", min: 320, max: 0.7, rest: 240 },
	"--sidebar-width": { key: "pi-desk:sidebar-width", edge: "right", min: 200, max: 0.45, rest: 0 },
	"--inbox-width": { key: "pi-desk:inbox-width", edge: "right", min: 260, max: 0.4, rest: 0 },
} as const;
export type PaneWidth = keyof typeof panes;

/** Apply the saved widths. They go on the root element's style, which overrides the stylesheet's :root defaults. */
export function restorePaneWidths(): void {
	for (const [variable, { key }] of Object.entries(panes)) {
		const width = localStorage.getItem(key);
		if (width) document.documentElement.style.setProperty(variable, width);
	}
}

/** Start dragging `pane`'s edge; the width follows the pointer within the pane's limits and is saved on release. */
export function dragPaneWidth(event: ReactPointerEvent, pane: Element | null | undefined, variable: PaneWidth): void {
	if (!pane || event.button !== 0) return;
	event.preventDefault();
	const { key, edge, min, max, rest } = panes[variable];
	const startX = event.clientX, startWidth = pane.getBoundingClientRect().width, sign = edge === "left" ? -1 : 1;
	const widest = Math.min(window.innerWidth * max, rest ? (pane.parentElement?.clientWidth ?? Infinity) - rest : Infinity);
	const move = (moved: PointerEvent) => {
		const next = Math.min(Math.max(min, startWidth + sign * (moved.clientX - startX)), widest);
		document.documentElement.style.setProperty(variable, `${Math.round(next)}px`);
	};
	// A page in a frame would take the pointer's moves while it is over the page (style.css).
	const root = document.documentElement.classList; root.add("dragging-pane");
	const up = () => {
		root.remove("dragging-pane");
		removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
		const width = document.documentElement.style.getPropertyValue(variable);
		if (width) localStorage.setItem(key, width);
	};
	addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
}

/** Back to the stylesheet's width, for a double-click on the edge. */
export function resetPaneWidth(variable: PaneWidth): void {
	document.documentElement.style.removeProperty(variable);
	localStorage.removeItem(panes[variable].key);
}
