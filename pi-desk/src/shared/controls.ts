import type { WorkerCommand } from "./protocol.ts";

export const CONTROL_LABELS = {
	native: "Pi command", compact: "Compact context", navigate: "Change branch", fork: "Fork conversation",
	reload: "Reload resources", model: "Change model", account: "Change account", thinking: "Change reasoning", abort: "Stop work", queue_now: "Send now", close: "Close conversation",
	context_update: "Change context", context_save: "Save instruction file",
} as const;
export type ControlKind = keyof typeof CONTROL_LABELS;
export type ControlCommand = Extract<WorkerCommand, { kind: Exclude<ControlKind, "close"> }>;
/** Closing a conversation; keep: it stays listed and sleeps, so its extensions leave their watches running. */
export type CloseCommand = { kind: "close"; keep?: boolean; idleGeneration?: string };
/** Why a close given idleGeneration was refused: work started after the host's check, and nothing was closed. */
export const NOT_IDLE = "This conversation is no longer idle.";
export interface ControlStatus {
	id: string; kind: ControlKind; generation: string; started: number; ended?: number;
	state: "running" | "completed" | "failed" | "interrupted"; error?: string;
	command?: string;
	output?: { path: string };
}
export function isControl(command: WorkerCommand): command is ControlCommand {
	return Object.hasOwn(CONTROL_LABELS, command.kind);
}
