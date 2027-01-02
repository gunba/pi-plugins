/** The entry Desk saves when it moves a conversation to its model's direct upgrade (host/model-upgrade.ts); the transcript shows it. */
export const MODEL_UPGRADE_ENTRY = "pi-desk/model-upgrade";
type Named = { provider: string; id: string; name: string };
export interface ModelUpgrade { from: Named; to: Named }
/** The entry that keeps a conversation on a model ("provider/id") picked although its direct upgrade was there. */
export const KEPT_MODEL_ENTRY = "pi-desk/kept-model";
