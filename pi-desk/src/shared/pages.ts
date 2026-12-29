/** What a page an agent made has kept: its own state, and the last answer Jordan sent from it. */
export interface PageState { state: Record<string, unknown>; sent?: { text: string; at: number } }
/** The most a page's state may take, as JSON. */
export const PAGE_STATE_LIMIT = 256 * 1024;
/** The longest answer a page may offer to send. */
export const PAGE_ANSWER_LIMIT = 20_000;

/** The state after changes: each key given replaces that key, and null removes it. */
export function changedState(state: Record<string, unknown>, changes: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries([...Object.entries(state).filter(([key]) => !Object.hasOwn(changes, key)),
		...Object.entries(changes).filter(([, value]) => value !== null)]);
}
