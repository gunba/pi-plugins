import { useEffect, useSyncExternalStore } from "react";
import { api } from "./connection.ts";

/**
 * The icons that a computer draws for groups and dashboards (host pictures.ts), by name. They are also kept in this
 * browser, so a page shows them at once, and wherever one is shown, it changes as soon as a new one has loaded.
 */
const icons = new Map<string, string | undefined>(), listeners = new Set<() => void>();
const stored = (name: string) => `pi-desk:${name}`;
function loaded(name: string): string | undefined {
  if (!icons.has(name)) {
    let icon: string | null = null;
    try { icon = localStorage.getItem(stored(name)); } catch { /* Storage can be refused: it loads as if new. */ }
    icons.set(name, icon ?? undefined);
  }
  return icons.get(name);
}
function keep(name: string, icon: string): void {
  if (loaded(name) === icon) return;
  icons.set(name, icon);
  try { localStorage.setItem(stored(name), icon); } catch { /* Refused or full: it lasts as long as the page. */ }
  for (const listener of listeners) listener();
}
export const useLoadedIcon = (name: string): string | undefined =>
  useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => loaded(name));

const DRAWING_MS = 4_000, DRAWING_POLLS = 150, RETRY_MS = [5_000, 15_000, 60_000, 5 * 60_000];
/**
 * An icon once a computer has it, asked for at `path`. `computers` are the connected ones to ask, separated by spaces:
 * the first draws the icon if there is none, or the next when it can't. When none answers with one, they are asked again
 * later: a computer still counts as connected while its connection drops for a moment, so `computers` needn't change
 * when it is back. Undefined, none is asked. `asked` changes when a new icon was asked for.
 */
export function useDrawnIcon(name: string, path: string, computers: string | undefined, asked = 0): string | undefined {
  useEffect(() => {
    if (computers === undefined) return;
    const ids = computers.split(" ");
    let timer: ReturnType<typeof setTimeout> | undefined, left = false, at = 0, tries = 0, rounds = 0;
    const ask = (): void => void api<{ icon?: string; drawing?: boolean }>(path, undefined, ids[at] || undefined).catch(() => ({}))
      .then((result: { icon?: string; drawing?: boolean }) => {
        if (left) return;
        if (result.icon) keep(name, result.icon);
        if (result.drawing && ++tries < DRAWING_POLLS) timer = setTimeout(ask, DRAWING_MS);
        else if (!result.icon) {
          if (++at < ids.length) { ask(); return; }
          at = 0;
          timer = setTimeout(ask, RETRY_MS[Math.min(rounds++, RETRY_MS.length - 1)]);
        }
      });
    ask();
    return () => { left = true; clearTimeout(timer); };
  }, [name, path, computers, asked]);
  return useLoadedIcon(name);
}

export const iconStyle = (icon: string | undefined) => icon ? { backgroundImage: `url("${icon}")` } : undefined;
/** What stands in for an icon that isn't drawn yet. */
export const initial = (name: string) => name.slice(0, 1).toUpperCase();
