import type { SessionView, ViewSnapshot } from "./protocol.ts";

const rows = new WeakMap<SessionView, SessionView>();
/**
 * A conversation as a row of the list. A browser gets every conversation of every computer, and what only a
 * conversation's own page shows (the contents of its views, its tools and its commands) was nine tenths of that: 1.7 of
 * 1.9 MB for 31 conversations. `partial` marks one sent this way.
 */
export function sessionRow(session: SessionView): SessionView {
	let row = rows.get(session);
	if (!row) rows.set(session, row = { ...session, partial: true,
		...(session.snapshot ? { snapshot: { ...session.snapshot, tools: [], commands: [], extensions: [] } } : {}),
		...(session.ui ? { ui: { ...session.ui, views: session.ui.views.map(viewRow) } } : {}) });
	return row;
}
/** The agents a conversation runs stay whole: its row says how many are working. */
const viewRow = (view: ViewSnapshot): ViewSnapshot => view.kind === "conversation" ? view : { ...view, data: null };

/** A conversation's views that can be opened: of a row, only its agents, until the rest arrives. */
export function openableViews(session?: SessionView): ViewSnapshot[] {
	const views = session?.ui?.views ?? [];
	return session?.partial ? views.filter(view => view.kind === "conversation") : views;
}
