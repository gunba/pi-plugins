import { useLayoutEffect } from "react";
import type { SessionView } from "../shared/protocol.ts";
import type { UiDetails } from "../../../pi-ui/index.ts";
import { deskKeeps } from "../shared/attention.ts";
import { showConversation } from "./connection.ts";
export function CloseSummary({ session }: { session: SessionView }) {
	// Closed from its row, its computer has sent no more than the row.
	useLayoutEffect(() => showConversation(session.key), [session.key]);
	const queue = session.snapshot?.queue;
	// Desk keeps a question asked without waiting while the conversation stays in the sidebar (deskKeeps).
	const questions = session.ui?.interactions ?? [], kept = questions.filter(deskKeeps).length;
	const summaries = (session.ui?.views ?? []).filter(view => !view.scope && view.surface !== "settings" && view.kind === "details")
		.flatMap(view => {
			const summary = (view.data as UiDetails | null)?.summary;
			return typeof summary === "string" && summary ? [{ id: view.id, title: view.title, summary }] : [];
		});
	return <>
		{/* The dialog's choices say whether it stays in the sidebar, so this describes only what closing does. */}
		<p>Closing stops its Pi process{session.watching || session.wakes ? "" : " and background work"}. Its history is kept, and Resume conversation reopens it.</p>
		<ul>
			{session.state === "starting" && <li>Pi is still loading; close waits for startup and cleanup to finish.</li>}
			{session.snapshot?.activity === "running" && <li>The current run will be stopped.</li>}
			{questions.length > kept ? <li>{questions.length - kept} unanswered question(s) will be cancelled.</li> : null}
			{kept ? <li>{kept} question(s) asked without waiting stay open if it stays in the sidebar, and answering one reopens it.</li> : null}
			{queue && queue.steering.count + queue.followUp.count > 0 && <li>{queue.steering.count + queue.followUp.count} messages queued in Pi will be discarded.</li>}
			{session.inputs?.some(input => input.state === "queued" || input.state === "sending") && <li>Unresolved host messages will be kept for review, not automatically resent.</li>}
			{session.controls?.filter(control => control.state === "running").map(control => <li key={control.id}>{control.kind} is still in progress.</li>)}
		</ul>
		{summaries.length > 0 && <details><summary>Work reported by this conversation</summary>
			{summaries.map(item => <p key={item.id}><strong>{item.title}</strong><br />{item.summary}</p>)}
		</details>}
	</>;
}
