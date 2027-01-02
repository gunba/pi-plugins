import { useEffect, useState } from "react";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { api } from "./connection.ts";
import type { WorkspaceSession } from "./workspace.ts";
import { ModelPicker, planCopy } from "./model-picker.tsx";
import { currentProvider } from "../../../pi-agents/retired-providers.ts";
import { useAnchoredPopover } from "./anchored-popover.ts";
import { Icon } from "./icons.tsx";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const levelName = (level: string) => level === "xhigh" ? "Extra high" : level ? level[0]!.toUpperCase() + level.slice(1) : "Model default";
/** keep: the model was picked although a newer version replaces it at no loss, so it stays. */
export interface ModelChoice { model: string; reasoning: string; keep?: boolean }
const key = (computer: string | undefined) => `pi-desk:new-conversation-model:${computer ?? "local"}`;

/** The last model chosen for new conversations on this computer, so it need not be picked again. */
export function rememberedModel(computer: string | undefined): ModelChoice {
	try { const value = JSON.parse(localStorage.getItem(key(computer)) ?? "{}"); return { model: String(value.model ?? ""), reasoning: String(value.reasoning ?? ""), ...(value.keep === true ? { keep: true } : {}) }; }
	catch { return { model: "", reasoning: "" }; }
}
export function rememberModel(computer: string | undefined, choice: ModelChoice): void { localStorage.setItem(key(computer), JSON.stringify(choice)); }

function ReasoningMenu({ value, change, disabled, id = "new-conversation-reasoning" }: { value: string; change: (value: string) => void; disabled: boolean; id?: string }) {
	const popover = useAnchoredPopover(id, disabled, 200);
	return <>
		<button ref={popover.trigger} type="button" className="field-picker" disabled={disabled} popoverTarget={popover.id}
			aria-haspopup="listbox" aria-expanded={popover.open} aria-label={`Reasoning: ${levelName(value)}`}>
			<span>{levelName(value)}</span>
			<svg className="model-picker-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
		</button>
		<div ref={popover.panel} id={popover.id} popover="auto" className="model-menu" role="listbox" aria-label="Reasoning level"
			onBeforeToggle={popover.beforeToggle} onToggle={popover.toggle} onKeyDown={popover.keyDown}>
			{popover.open && <div className="model-menu-list">{["", ...LEVELS].map(level => <button type="button" role="option" key={level || "default"}
				className="model-menu-option" aria-selected={level === value} data-autofocus={level === value || undefined}
				onClick={() => { popover.close(); change(level); }}>
				<span>{levelName(level)}</span>{level === value && <Icon name="check" />}</button>)}</div>}
		</div>
	</>;
}

/**
 * The model and reasoning a conversation that isn't running resumes with. Changing them opens it to apply the change
 * (change), after which Desk puts it back to sleep. Switching provider needs it open, to carry its context over.
 */
export function ResumeModel({ sessions, session, disabled, change }: {
	sessions: WorkspaceSession[]; session: WorkspaceSession; disabled: boolean; change: (value: Partial<ModelChoice>) => void;
}) {
	const source = sessions.find(item => item.computer === session.computer && item.snapshot?.models.length)?.snapshot, saved = session.lastModel;
	if (!source || !saved) return null;
	// Desk resumes one saved on a retired provider on the provider that runs its model now.
	const last = { ...saved, provider: currentProvider(saved.provider) };
	const chosen = source.models.find(model => model.provider === last.provider && model.id === last.id);
	return <div className="resume-model">
		<ModelPicker disabled={disabled} select={model => change({ model: `${model.provider}/${model.id}` })}
			snapshot={{ id: `resume:${session.key}`, leaf: null, empty: false, activity: "idle", models: source.models,
				modelSwitchConstraint: { provider: last.provider, portable: false, reason: "Open it to switch provider." },
				model: { ...(chosen ?? last), images: false } }} />
		<ReasoningMenu id={`resume-reasoning:${session.key}`} value={last.thinking ?? ""} disabled={disabled} change={reasoning => { if (reasoning) change({ reasoning }); }} />
	</div>;
}

/**
 * The models a conversation started now on the computer can use, asked of it each time the choice is shown. A running
 * conversation's list dates from its own start: one from before a sign-in lacks that provider. Undefined until the
 * computer answers, and for a Desk too old to answer; settled once it has answered or failed.
 */
function useComputerModels(computer: string | undefined): { models?: SessionSnapshot["models"]; settled: boolean } {
	const [answer, setAnswer] = useState<{ computer: string | undefined; models?: SessionSnapshot["models"] }>();
	useEffect(() => {
		let alive = true;
		api<{ models: SessionSnapshot["models"] }>("/models", undefined, computer)
			.then(value => { if (alive) setAnswer({ computer, models: value.models }); }, () => { if (alive) setAnswer({ computer }); });
		return () => { alive = false; };
	}, [computer]);
	return answer && answer.computer === computer ? { models: answer.models, settled: true } : { settled: false };
}

/** Model and reasoning for a new conversation, chosen with the same picker as the composer. */
export function NewConversationModel({ sessions, computer, value, change, disabled }: {
	sessions: WorkspaceSession[]; computer?: string; value: ModelChoice; change: (value: ModelChoice) => void; disabled: boolean;
}) {
	const { models: current, settled } = useComputerModels(computer);
	const source = sessions.find(session => (computer === undefined || session.computer === computer) && session.snapshot?.models.length)?.snapshot;
	const models = current?.length ? current : source?.models;
	const [provider = "", id = ""] = value.model.split(/\/(.*)/s), fallback = source?.defaultModel;
	const ref = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;
	const offered = planCopy(models ?? [], { provider, id }) ?? planCopy(models ?? [], fallback);
	const chosen = (!value.keep && offered?.upgrade && models?.find(model => ref(model) === offered.upgrade)) || offered;
	const chosenRef = chosen ? ref(chosen) : "";
	// A remembered or default choice of a model the plan also offers is moved to the plan's copy, and one that a newer
	// version replaces to that version, which is what gets created; with no choice, Pi's default would otherwise be
	// created rather than the model shown. A running conversation's list may predate a sign-in, so nothing moves until
	// the computer's own list has answered.
	const asked = value.model || (fallback ? `${fallback.provider}/${fallback.id}` : "");
	// A remembered choice that no offered model matches, such as one whose provider is not signed in here, is dropped,
	// so that Pi's default is created rather than a model the computer would refuse.
	useEffect(() => {
		if (!settled || !asked || asked === chosenRef) return;
		if (chosenRef) change({ ...value, model: chosenRef });
		else if (value.model && models?.length) change({ ...value, model: "" });
	}, [settled, asked, chosenRef, !!models?.length]);
	if (!models?.length) return null;
	return <div className="new-model-fields">
		<div className="new-model-field"><span>Model</span>
			<ModelPicker disabled={disabled} select={model => change({ model: ref(model), reasoning: value.reasoning, ...(model.upgrade ? { keep: true } : {}) })}
				// Nothing to carry over yet, so any model can be chosen without a provider-switch warning.
				snapshot={{ id: `new:${computer ?? "local"}`, leaf: null, empty: true, activity: "idle", models,
					modelSwitchConstraint: null, model: chosen ? { ...chosen, images: false } : undefined }} />
		</div>
		<div className="new-model-field"><span>Reasoning</span>
			<ReasoningMenu value={value.reasoning} disabled={disabled} change={reasoning => change({ ...value, reasoning })} />
		</div>
	</div>;
}
