import { createContext, useContext, useState, type ReactNode, type ComponentPropsWithoutRef } from "react";

export const DisclosureStates = createContext<Map<string, boolean> | undefined>(undefined);

/** Whether the disclosure `id` is open, remembered across virtual row remounts, and a setter that remembers it. */
export function useDisclosure(id: string, initialOpen = false): [boolean, (open: boolean) => void] {
	const states = useContext(DisclosureStates);
	const [open, setOpen] = useState(() => states?.get(id) ?? initialOpen);
	return [open, expanded => {
		setOpen(expanded);
		if (states) {
			states.delete(id); states.set(id, expanded);
			while (states.size > 512) states.delete(states.keys().next().value!);
		}
	}];
}

/** Closed content does no Markdown, image or layout work. State survives virtual row remounts. */
export function Disclosure({ id, summary, children, initialOpen = false, ...props }: {
	id: string; summary: ReactNode; children: ReactNode; initialOpen?: boolean;
} & Omit<ComponentPropsWithoutRef<"details">, "id" | "open" | "onToggle">) {
	const [open, remember] = useDisclosure(id, initialOpen);
	return <details {...props} data-disclosure={id} open={open} onToggle={event => remember(event.currentTarget.open)}>
		<summary>{summary}</summary>
		{open && children}
	</details>;
}
