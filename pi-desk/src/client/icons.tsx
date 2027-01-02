import { type ReactNode, useId } from "react";

const paths: Record<string, ReactNode> = {
	search: <><circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" /></>,
	bell: <path d="M6 10a6 6 0 0 1 12 0c0 4 2 5 2 7H4c0-2 2-3 2-7m4 10a3 3 0 0 0 4 0" />,
	appearance: <><circle cx="12" cy="12" r="9" /><path fill="currentColor" d="M12 3a9 9 0 0 0 0 18Z" /></>,
	key: <><circle cx="16" cy="8" r="5" /><path d="M12 12 3 21m4-4 3 3m-6-1 2 2" /></>,
	back: <path d="M20 12H4m7-7-7 7 7 7" />,
	// Lucide "settings" (ISC licence).
	settings: <><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" /><circle cx="12" cy="12" r="3" /></>,
	chat: <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-5 3V6a2 2 0 0 1 1-2Z" />,
	folder: <path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
	download: <><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5" /></>,
	preview: <><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>,
	eye: <><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>,
	computer: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
	tools: <path d="m14 6 4 4 3-3a6 6 0 0 1-8 7l-7 7-3-3 7-7a6 6 0 0 1 7-8Z" />,
	sound: <><path d="M4 9v6h4l5 4V5L8 9Z" /><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" /></>,
	"sound-off": <><path d="M4 9v6h4l5 4V5L8 9Z" /><path d="m17 9 5 5m0-5-5 5" /></>,
	mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
	// Lucide "mic-off", "audio-lines" and "phone" (ISC licence), the last turned to lie down.
	"mic-off": <path d="M12 19v3M15 9.34V5a3 3 0 0 0-5.68-1.33M16.95 16.95A7 7 0 0 1 5 12v-2M18.89 13.23A7 7 0 0 0 19 12v-2M2 2l20 20M9 9v3a3 3 0 0 0 5.12 2.12" />,
	voice: <path d="M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3" />,
	"hang-up": <path transform="rotate(135 12 12)" d="M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384" />,
	copy: <><rect x="8" y="8" width="13" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
	activity: <path d="M2 12h5l3-8 4 16 3-8h5" />,
	clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
	thinking: <><path d="M12 18V6a3 3 0 0 0-6-1 4 4 0 0 0-3 6 4 4 0 0 0 3 7 3 3 0 0 0 6 0Zm0-12a3 3 0 0 1 6-1 4 4 0 0 1 3 6 4 4 0 0 1-3 7 3 3 0 0 1-6 0" /><path d="M6 5v3m12-3v3M6 18v-3m12 3v-3M3 11h3m15 0h-3" /></>,
	party: <><circle cx="9" cy="7" r="3" /><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 4a3 3 0 0 1 0 6m2 4a5 5 0 0 1 3 4v3" /></>,
	terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m6 8 4 4-4 4m7 0h5" /></>,
	plug: <><path d="M9 3v5m6-5v5M7 8h10v3a5 5 0 0 1-10 0Zm5 8v5" /></>,
	usage: <><path d="M12 3v9h9A9 9 0 1 1 12 3Z" /><path d="M16 3a7 7 0 0 1 5 5h-5Z" /></>,
	code: <><path d="m8 8-4 4 4 4m8-8 4 4-4 4m-3-11-2 14" /></>,
	learn: <><path d="M21.42 10.92a1 1 0 0 0-.02-1.84L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.83l8.57 3.91a2 2 0 0 0 1.66 0Z" /><path d="M22 10v6M6 12.5V16a6 3 0 0 0 12 0v-3.5" /></>,
	sliders: <><path d="M4 7h4m4 0h8M4 17h8m4 0h4" /><circle cx="10" cy="7" r="2" /><circle cx="14" cy="17" r="2" /></>,
	"panel-right": <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /><path d="M17.5 8h1M17.5 11h1" /></>,
	layers: <><path d="m12 3 10 5-10 5L2 8Zm-9 10 9 5 9-5M3 18l9 4 9-4" /></>,
	// Lucide "inbox" (ISC licence).
	inbox: <><path d="M22 12h-6l-2 3h-4l-2-3H2" /><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" /></>,
	// Lucide "house" (ISC licence).
	home: <><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" /><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>,
	context: <><rect x="3" y="5" width="18" height="14" rx="2" /><path d="M8 5v14m5-8h4m-4 4h4" /></>,
	globe: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
	account: <><circle cx="12" cy="8" r="4" /><path d="M4 21v-2a8 8 0 0 1 16 0v2" /></>,
	info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6m0-10v.01" /></>,
	rewind: <><path d="M3 12a9 9 0 1 0 2.8-6.5" /><path d="M3 4v5h5" /></>,
	// Lucide "rotate-cw" and "circle-arrow-up" (ISC licence).
	refresh: <><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" /><path d="M21 3v5h-5" /></>,
	update: <><circle cx="12" cy="12" r="10" /><path d="m16 12-4-4-4 4M12 16V8" /></>,
	switch: <path d="M4 7h16m-4-4 4 4-4 4M20 17H4m4-4-4 4 4 4" />,
	star: <path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4L2.8 9.7l6.4-.9L12 3Z" />,
	trash: <><path d="M4 7h16M9 3h6l1 4M6 7l1 14h10l1-14M10 11v6m4-6v6" /></>,
	edit: <><path d="m4 16 12-12 4 4L8 20H4Zm10-10 4 4" /></>,
	check: <path d="m5 12 4 4L19 6" />,
	chevron: <path d="m6 9 6 6 6-6" />,
	close: <path d="m6 6 12 12M18 6 6 18" />,
	warning: <><path d="m12 3 10 18H2Z" /><path d="M12 9v5m0 3v.1" /></>,
	more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
	plus: <path d="M12 5v14M5 12h14" />,
	send: <path d="M12 18V6m-5 5 5-5 5 5" />,
	"send-now": <path d="m13 2-9 12h7l-1 8 10-13h-7l1-7Z" />,
	expand: <path d="M14 3h7v7m0-7-8 8M10 21H3v-7m0 7 8-8" />,
	plan: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="m7 8 1 1 2-2m3 1h4m-10 7 1 1 2-2m3 1h4" /></>,
	// Lucide "book-open" (ISC licence).
	book: <><path d="M12 7v14" /><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z" /></>,
	pause: <path d="M8 5v14m8-14v14" />,
	stop: <rect x="6" y="6" width="12" height="12" rx="1.5" />,
	// Lucide "layout-dashboard" (ISC licence).
	dashboards: <><rect x="3" y="3" width="7" height="9" rx="1" /><rect x="14" y="3" width="7" height="5" rx="1" /><rect x="14" y="12" width="7" height="9" rx="1" /><rect x="3" y="16" width="7" height="5" rx="1" /></>,
	play: <path d="m8 4 12 8-12 8Z" />,
	steer: <><path d="M5 20V9a4 4 0 0 1 4-4h10m-4-4 4 4-4 4" /><path d="M5 14h9a4 4 0 0 1 4 4v2" /></>,
	queue: <><path d="M4 6h16M4 12h10M4 18h10m3-6 5 3-5 3" /></>,
};
export function Icon({ name, className = "" }: { name: string; className?: string }) {
	return <svg className={`ui-icon ${className}`} viewBox="0 0 24 24" aria-hidden="true"
		fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{paths[name] ?? paths.settings}</svg>;
}
/** Gemini's sparkle as Google draws it since 2025 (shape and colours after Lobe Icons' "gemini-color", MIT licence). */
const SPARKLE = "M20.6 10.8a14.1 14.1 0 0 1-4.4-3 14.1 14.1 0 0 1-3.7-6.4.5.5 0 0 0-1 0 14.1 14.1 0 0 1-3.7 6.4 14.2 14.2 0 0 1-4.4 3c-.7.3-1.3.5-2 .7a.5.5 0 0 0 0 1c.7.2 1.3.4 2 .7a14.1 14.1 0 0 1 4.4 3 14.1 14.1 0 0 1 3.7 6.4.5.5 0 0 0 1 0c.2-.7.4-1.4.7-2a14.1 14.1 0 0 1 3-4.4 14.1 14.1 0 0 1 6.4-3.7.5.5 0 0 0 0-1c-.7-.2-1.3-.4-2-.7Z";
function GeminiMark() {
	// Ids are per icon: a gradient defined in a hidden copy would not paint the visible ones.
	const id = useId(), tints: [string, number, number, number, number, number][] = [["#08B962", 7, 15.5, 11, 12, 1], ["#F94543", 8, 5.5, 11.5, 11, 1], ["#FABC12", 3.5, 13.5, 17.5, 12, 0.46]];
	return <svg viewBox="0 0 24 24">
		<defs>{tints.map(([color, x1, y1, x2, y2, end], index) => <linearGradient key={color} id={`${id}-${index}`} gradientUnits="userSpaceOnUse" x1={x1} y1={y1} x2={x2} y2={y2}>
			<stop stopColor={color} /><stop offset={end} stopColor={color} stopOpacity="0" /></linearGradient>)}</defs>
		<path d={SPARKLE} fill="#3186FF" />
		{tints.map((_, index) => <path key={index} d={SPARKLE} fill={`url(#${id}-${index})`} />)}
	</svg>;
}

export function ProviderIcon({ id, title }: { id: string; title: string }) {
	// Google's providers and Antigravity's ("antigravity-acp") serve Gemini models.
	const brand = id.startsWith("openai") ? "openai" : /^(google|antigravity)/.test(id) ? "gemini" : id.startsWith("anthropic") ? "anthropic" : "other";
	return <span className={`provider-icon provider-${brand}`} aria-hidden="true">
		{/* The mark runs from x 1 to 25: a 24-wide view cut its last stroke. */}
		{brand === "anthropic" ? <svg viewBox="0 0 26 24" fill="currentColor"><path d="M8 4h3l7 16h-3.5l-1.4-3.5H6L4.5 20H1Zm-.9 9.7h4.8L9.5 7.8ZM15 4h3l7 16h-3.2Z" /></svg>
			: brand === "gemini" ? <GeminiMark />
			: brand === "openai" ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
				{[0, 60, 120, 180, 240, 300].map(angle => <path key={angle} transform={`rotate(${angle} 12 12)`} d="M12 5c0-4 7-4 8-1s-1 5-4 7l-4 2V8l4-2" />)}
			</svg> : <span>{title.slice(0, 2).toUpperCase()}</span>}
	</span>;
}
