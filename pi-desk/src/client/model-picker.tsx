import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useAnchoredPopover } from "./anchored-popover.ts";
import type { SessionSnapshot, WorkerCommand } from "../shared/protocol.ts";
import { Icon, ProviderIcon } from "./icons.tsx";
import { useConfirmation } from "./confirmation.tsx";
import { supersededModels } from "../shared/model-families.ts";
type ModelContext = Extract<WorkerCommand, { kind: "model" }>["context"];

type Model = SessionSnapshot["models"][number];
const modelKey = (model: Model) => `${model.provider}:${model.id}`;
const providerNames: Record<string, string> = {
	anthropic: "Anthropic", "openai-codex": "OpenAI Codex", openai: "OpenAI API",
	google: "Gemini API key", "google-gemini-cli": "Google Gemini", "google-ai-ultra": "Gemini (Google AI plan)", "antigravity-acp": "Gemini (Antigravity)", "github-copilot": "GitHub Copilot",
};
/**
 * Pi's "google" provider runs Gemini on an API key, billed per token, and a free key is refused for newer models
 * ("limit: 0" for Gemini 4); Pi's Google AI plan sign-in (google-ai-ultra) and Antigravity's server (antigravity-acp)
 * run the same models within the subscription, each on its own allowance, so both are listed. Where they offer a model
 * the API key's copy is not listed, and a choice of it, even one whose provider is no longer signed in, becomes the
 * first plan copy in this order. Undefined when no copy of the model is in models.
 */
const PLAN_COPIES: Record<string, string[]> = { google: ["google-ai-ultra", "antigravity-acp"] };
export function planCopy(models: readonly Model[], model: Pick<Model, "provider" | "id"> | undefined): Model | undefined {
	if (!model) return undefined;
	for (const provider of [...PLAN_COPIES[model.provider] ?? [], model.provider]) {
		const copy = models.find(candidate => candidate.provider === provider && candidate.id === model.id);
		if (copy) return copy;
	}
}
export function ModelPicker({ snapshot, disabled, select, accounts, history, refresh }: {
	snapshot: Pick<SessionSnapshot, "id" | "leaf" | "empty" | "activity" | "model" | "models" | "modelSwitchConstraint">; disabled: boolean; select: (model: Model, context?: ModelContext) => void;
	/** Omitted where the sign-in and history links do not apply, such as a conversation not yet created. */
	accounts?: (provider: string) => void; history?: () => void;
	/** Asks for newly released models when the menu opens; the list updates when they arrive. */
	refresh?: () => void;
}) {
	const [query, setQuery] = useState(""), [active, setActive] = useState(""), [showOlder, setShowOlder] = useState(false);
	const older = useMemo(() => supersededModels(snapshot.models), [snapshot.models]);
	const selected = snapshot.model, constraint = snapshot.modelSwitchConstraint;
	const popover = useAnchoredPopover(`${snapshot.id}/${selected?.provider}/${selected?.id}`, disabled);
	const { id: menuId, trigger, panel: menu, open, close } = popover;
	useEffect(() => { if (open) refresh?.(); }, [open]);
	const contextAware = constraint !== undefined;
	const provider = selected?.provider ?? "", label = providerNames[provider] ?? provider;
	const compactName = provider === "anthropic" ? selected?.name.replace(/^Claude\s+/i, "") : selected?.name;
	const reason = (model: Model): string | undefined => {
		if (selected && model.provider !== provider && !contextAware) return "Restart this conversation when idle to switch providers.";
		if (constraint && constraint.provider !== model.provider) {
			if (!constraint.portable) return constraint.reason;
			if (snapshot.activity !== "idle") return "Finish current work before switching providers.";
		}
	};
	// A model gives way to its plan copy only where the copy can be chosen, and the conversation's own stays listed.
	const listed = (model: Model) => {
		const copy = planCopy(snapshot.models, model);
		return !copy || copy === model || (!!selected && modelKey(model) === modelKey(selected)) || (!!reason(copy) && !reason(model));
	};
	// Older models are found by searching, or shown on asking; the conversation's own model is always listed.
	const searching = !!query.trim();
	const shown = (model: Model) => showOlder || searching || !older.has(modelKey(model)) || (!!selected && modelKey(model) === modelKey(selected));
	const olderCount = open ? snapshot.models.filter(model => listed(model) && older.has(modelKey(model)) && !(selected && modelKey(model) === modelKey(selected))).length : 0;
	const filtered = open ? snapshot.models.filter(model => listed(model) && shown(model)).filter(model => `${model.name} ${model.id} ${providerNames[model.provider] ?? model.provider}`.toLowerCase().includes(query.trim().toLowerCase())) : [];
	const groups = new Map<string, Model[]>();
	for (const model of filtered) {
		const group = groups.get(model.provider) ?? [];
		group.push(model); groups.set(model.provider, group);
	}
	const available = filtered.filter(model => !reason(model));
	const current = available.find(model => modelKey(model) === active) ?? available.find(model => selected && modelKey(model) === modelKey(selected)) ?? available[0];
	const optionId = (model: Model) => `${menuId}-${encodeURIComponent(modelKey(model))}`;
	useLayoutEffect(() => {
		if (!open || !current) return;
		const list = menu.current?.querySelector<HTMLElement>(".model-menu-list"), option = document.getElementById(optionId(current));
		if (!list || !option) return;
		const bounds = list.getBoundingClientRect(), row = option.getBoundingClientRect();
		if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
		else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
	}, [open, query, current && modelKey(current)]);
	const confirmation = useConfirmation(`${snapshot.id}/${snapshot.leaf}/${provider}/${selected?.id}`);
	const choose = async (model: Model) => {
		if (disabled || reason(model)) return;
		close();
		if (selected && modelKey(model) === modelKey(selected)) return;
		// Nothing to carry over or summarize in an empty conversation.
		if (model.provider === provider || !selected || snapshot.empty) { select(model); return; }
		const portable = !!constraint && constraint.provider !== model.provider;
		if (portable && (!constraint.portable || !snapshot.leaf)) return;
		const accepted = await confirmation.request({ title: "Switch model provider?",
			context: `${selected.name} → ${model.name}`, accept: "Switch model",
			body: <>
				<p>{portable ? "Codex keeps this conversation’s earlier part in an encrypted checkpoint the new model can’t read. The new model gets the messages after it, and recalls earlier details from the conversation’s history when it needs them."
					: "Pi will carry the current text, tool results and supported attachments into the new model. Provider-specific reasoning state and cache do not transfer."}</p>
				{!portable && model.provider === "antigravity-acp" && <p>Antigravity takes in only about 180 KB of a conversation at once. If this one is longer, Antigravity summarises it first, which takes a few minutes.</p>}
				<p>The original history stays saved. Tools will not be replayed. Helpers already started keep their own model.</p>
				{!portable && snapshot.activity === "running" && <p>Current work will stop and continue with the new model.</p>}
			</> });
		if (accepted) select(model, portable ? { mode: "portable", leaf: snapshot.leaf! } : undefined);
	};
	return <div className="model-picker-group">
		<button ref={trigger} type="button" className="model-picker" disabled={disabled} popoverTarget={menuId}
			aria-label={`Choose model${selected ? `: ${selected.name}` : ""}`} aria-haspopup="dialog" aria-expanded={open}
			title={selected ? `${label} · ${selected.id}` : "Choose a model"}>
			<ProviderIcon id={provider} title={label} /><span>{compactName ?? "Choose model"}</span>
			<svg className="model-picker-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
		</button>
		<div ref={menu} id={menuId} popover="auto" className="model-menu" role="dialog" aria-label="Choose a model"
			onBeforeToggle={event => { popover.beforeToggle(event); if (event.newState === "open") { setQuery(""); setShowOlder(false); setActive(selected ? modelKey(selected) : ""); } }}
			onToggle={popover.toggle} onKeyDown={popover.keyDown}>
			{open && <><div className="model-menu-search"><input data-autofocus type="search" form="" role="combobox" aria-label="Find a model" placeholder="Find a model…" value={query}
				aria-expanded={open} aria-controls={`${menuId}-list`} aria-autocomplete="list" aria-activedescendant={open && current ? optionId(current) : undefined}
				onChange={event => { setQuery(event.currentTarget.value); setActive(""); }} onKeyDown={event => {
					if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault(); const index = current ? available.indexOf(current) : -1;
						const next = available[(index + (event.key === "ArrowDown" ? 1 : -1) + available.length) % available.length];
						if (next) setActive(modelKey(next));
					} else if (event.key === "Enter") { event.preventDefault(); if (current) void choose(current); }
				}} /></div>
			<div className="model-menu-list" id={`${menuId}-list`} role="listbox" aria-label="Models">
				{[...groups].map(([provider, models]) => <div role="group" aria-label={providerNames[provider] ?? provider} key={provider}>
					<div className="model-menu-provider" aria-hidden="true"><ProviderIcon id={provider} title={providerNames[provider] ?? provider} /><span>{providerNames[provider] ?? provider}</span></div>
					{models.map(model => <button type="button" role="option" id={optionId(model)} key={model.id} tabIndex={-1}
						className={`model-menu-option${current && modelKey(current) === modelKey(model) ? " is-active" : ""}`}
						aria-selected={!!selected && modelKey(model) === modelKey(selected)} aria-disabled={!!reason(model)}
						title={reason(model) ?? `${model.provider}/${model.id}`}
						onClick={() => void choose(model)} onMouseMove={() => { if (!reason(model)) setActive(modelKey(model)); }}>
						<span>{model.name}</span>{selected && modelKey(model) === modelKey(selected) && <Icon name="check" />}
					</button>)}
				</div>)}
				{!filtered.length && <p className="model-menu-empty">No matching models</p>}
			</div>
			{/* Outside the listbox, which holds only options; focus goes back to the search box so the arrow keys still work. */}
			{olderCount > 0 && !searching && <button type="button" className="quiet-action model-menu-older" onClick={() => {
				setShowOlder(!showOlder); setActive(""); menu.current?.querySelector<HTMLInputElement>(".model-menu-search input")?.focus();
			}}>{showOlder ? "Hide older models" : `Show ${olderCount} older model${olderCount === 1 ? "" : "s"}`}</button>}
			<div className="model-menu-footer">
				<div className="model-menu-account"><span>{label}</span>
					{accounts && <button type="button" disabled={!selected} onClick={() => { close(); accounts(provider); }}>Sign-in</button>}</div>
				{!contextAware && selected && snapshot.models.some(model => model.provider !== provider) && <p>Restart this conversation when idle to switch providers. Current work can keep running.</p>}
				{constraint && <p>{constraint.portable ? "Encrypted Codex context needs a summary before switching providers. Choose a model when idle to continue." : constraint.reason} {history && <button type="button" onClick={() => { close(); history(); }}>History</button>}</p>}
			</div></>}
		</div>
		{confirmation.dialog}
	</div>;
}
