import type { ReactNode } from "react";
import { Icon } from "./icons.tsx";

/** A labelled row: the label on the left, the content filling the rest. */
export function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
	return <div className="settings-row"><div className="settings-row-label">{label}{hint && <details className="row-help">
		<summary aria-label={`About ${label}`} title={hint}><Icon name="info" /></summary><span>{hint}</span></details>}</div><div className="settings-row-value">{children}</div></div>;
}
