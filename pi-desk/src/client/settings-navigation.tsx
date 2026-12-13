import { useState } from "react";
import { Icon } from "./icons.tsx";
import { conversationTitle, type WorkspaceState } from "./workspace.ts";

const groups = [
	{ label: "This device", pages: [
		{ id: "general", title: "Appearance", icon: "appearance", terms: "Theme · Dark · Light · Text font · Tool use · Every call · One line per run · Thinking" },
		{ id: "notifications", title: "Notifications", icon: "bell", terms: "Phone · Push · Away · Your activity · Questions" },
	] },
	{ label: "Workspace", pages: [
		{ id: "conversations", title: "Conversations", icon: "chat", terms: "Model · Reasoning · Learn mode · Pinned · Banner · Live agent limit · Context budget · Compact · Instructions · Skills · Full prompt · Pi settings & files · Codex · Speed · Persistent · Prewarm · Tools · Extensions · Spend · Usage · Notices · Recent operations · Saved drafts · Move" },
		{ id: "computers", title: "Computers & updates", icon: "computer", terms: "Version · Reload · Add · Rename · Remove · Connection details · Restart · Automatic updates" },
		{ id: "access", title: "Browser access", icon: "globe", terms: "Devices · Sign out · Revoke · Account" },
	] },
	{ label: "Per computer", scoped: true, pages: [
		{ id: "accounts", title: "Model accounts", icon: "account", terms: "Sign in · Logins · Providers · Subscription · API keys · Google · OpenAI · Anthropic · ChatGPT · Gemini · Claude" },
		{ id: "services", title: "API services", icon: "key", terms: "API keys · Web search · Parallel · Model calls · ask_model · Daily limit · Service usage · TypeSafe" },
		{ id: "dictation", title: "Dictation", icon: "mic", terms: "ElevenLabs · API key · Speech · Terms to recognise · Cost estimates" },
		{ id: "connections", title: "Chrome & MCP", icon: "plug", terms: "Browser settings · Connections · Servers · Tools · Setup" },
		{ id: "sync", title: "Sync & cache", icon: "switch", terms: "Conversation copies and search · Recovery · Pi setup · Compact before cache expiry" },
	] },
	{ label: "Activity", pages: [
		{ id: "watches", title: "Watches", icon: "clock", terms: "Timers · Scheduled · Stop" },
		{ id: "efficiency", title: "Efficiency", icon: "activity", terms: "Report · Tool failures · Cache breaks · Errors · Spend" },
	] },
];

export const pages = groups.flatMap(group => group.pages);
export const aliases: Record<string, string> = {
	computer: "accounts", availability: "notifications", "web-search": "services", "tool-use": "general",
	tools: "activity", usage: "activity", appearance: "general",
};
export const settingsSections = [...pages.map(page => page.id), ...Object.keys(aliases), "conversation", "context", "activity", "config"];
export const perComputer = (id: string) => id === "efficiency" || groups.some(group => group.scoped && group.pages.some(page => page.id === id));

export function SettingsNav({ active, choose, host, inspect }: {
	active: string; choose: (id: string) => void; host: WorkspaceState; inspect: (key: string) => void;
}) {
	const [query, setQuery] = useState("");
	const search = query.trim().toLowerCase();
	const matches = (text: string) => text.toLowerCase().includes(search);
	const results = groups.map(group => ({ ...group, pages: group.pages.filter(page => matches(page.title) || matches(page.terms)) }));
	const conversations = search ? host.sessions.filter(item => !item.home && matches(conversationTitle(item))) : [];
	const open = (id: string) => { setQuery(""); choose(id); };
	return <nav className="settings-nav" aria-label="Settings">
		<div className="settings-search"><Icon name="search" />
			<input type="search" aria-label="Search settings" placeholder="Search settings" value={query}
				onChange={event => setQuery(event.target.value)} onKeyDown={event => {
					if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); }
					if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
					const first = results.find(group => group.pages.length)?.pages[0];
					if (first) open(first.id); else if (conversations.length) inspect(conversations[0].key);
				}} />
		</div>
		{results.map(group => !!group.pages.length && <div className="settings-nav-group" key={group.label}>
			<h3>{group.label}</h3>
			{group.pages.map(page => <button key={page.id} aria-current={active === page.id ? "page" : undefined} onClick={() => open(page.id)}>
				<Icon name={page.icon} /><span>{page.title}
					{!search && page.id === "general" && <small>Theme, tool use & font</small>}
					{!search && page.id === "conversations" && <small>Models, context & Pi settings</small>}
					{search && !matches(page.title) && <small>{page.terms.split(" · ").filter(matches).join(" · ")}</small>}</span><Icon name="chevron" />
			</button>)}
		</div>)}
		{!!conversations.length && <div className="settings-nav-group"><h3>Conversations</h3>
			{conversations.map(item => <button key={item.key} onClick={() => inspect(item.key)}>
				<Icon name="chat" /><span>{conversationTitle(item)}<small>{host.computers?.find(c => c.id === item.computer)?.name ?? host.name}</small></span></button>)}
		</div>}
		{!conversations.length && !results.some(group => group.pages.length) && <p className="muted" role="status">No matching settings or conversations.</p>}
	</nav>;
}
