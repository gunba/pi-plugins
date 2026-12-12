import { sendable } from "./image-check.ts";
import { withRecordedStubs } from "./superseded.ts";
import { persistentContext, persistentHead, persistentTexts } from "../../pi-codex-wire/extensions/persistent.ts";
import { stampedMessages } from "../../pi-system-context/extensions/clock.ts";

type Message = Parameters<typeof sendable>[0][number] & Parameters<typeof withRecordedStubs>[0][number];
type Branch = Parameters<typeof sendable>[1] & Parameters<typeof withRecordedStubs>[1];

/**
 * The messages as the conversation's requests to this model have sent them: the stubs recorded for superseded tool
 * results, and notes in place of images the provider could not read and of recordings the model can't hear. For code
 * that rebuilds a request outside Pi's request hooks, as Codex compaction does: a request with the original results,
 * images or recordings differs from the conversation's own from the first of them, and one with an unreadable image is
 * refused. Persistent mode's messages are sent as its context hook sends them (pi-codex-wire/extensions/persistent.ts),
 * and messages carry the times the clock adds (pi-system-context/extensions/clock.ts), in the order those hooks run.
 */
export function sentMessages<T extends Message>(messages: T[], branch: Branch, model: { provider: string; id: string; api?: string } | undefined): T[] {
	const sent = sendable(withRecordedStubs(messages, branch) ?? messages, branch, model);
	const persistent = (persistentContext(sent, !!persistentTexts(model), persistentHead(branch as never)) ?? sent) as T[];
	return stampedMessages(persistent, branch as never);
}
