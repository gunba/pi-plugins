/**
 * What the handbook asks of the agent directory. pi-agents, which knows the agents and can ask other computers,
 * provides it in the process; Desk loads extensions as separate bundles, so it is kept on globalThis rather than in a
 * module.
 */
export interface HandbookPeers {
	/** Another agent's handbook. */
	read(agent: string, signal?: AbortSignal): Promise<string>;
	/** The group this conversation is in, or "". */
	group(): string;
	/** Gives the directory this conversation's purpose as what it does. `earlier` are purposes it had before; a description that is none of them is the user's own and stays. */
	describe(purpose: string, earlier: readonly string[]): void;
}
const KEY = Symbol.for("pi-handbook/peers");

export function provideHandbookPeers(peers: HandbookPeers | undefined): void {
	(globalThis as Record<symbol, unknown>)[KEY] = peers;
}
export function handbookPeers(): HandbookPeers | undefined {
	return (globalThis as Record<symbol, unknown>)[KEY] as HandbookPeers | undefined;
}
