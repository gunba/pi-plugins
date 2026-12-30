import { homedir } from "node:os";
import { resolve } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { address, dashboards, ending, findDashboard, frameRefusal, logFile, removeDashboard, running, saveDashboard, serving, startDashboard, stopDashboard, type Dashboard } from "./store.ts";

const Parameters = Type.Object({
	action: Type.Enum(["add", "start", "stop", "remove", "list"] as const, { type: "string" }),
	name: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: "What the list calls it, such as Tax benchmark." })),
	command: Type.Optional(Type.String({ minLength: 1, description: "add: the shell command that serves it and keeps running, such as python3 -u dashboard.py --port 8771." })),
	port: Type.Optional(Type.Integer({ minimum: 1024, maximum: 65535, description: "add: the port of 127.0.0.1 it serves on." })),
	folder: Type.Optional(Type.String({ minLength: 1, description: "add: where the command runs. Default: your working folder." })),
	about: Type.Optional(Type.String({ maxLength: 200, description: "add: what it shows, in one plain sentence." })),
	path: Type.Optional(Type.String({ maxLength: 500, description: "add: the page to open, when it isn't /." })),
}, { additionalProperties: false });

export default function dashboardTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "dashboard", label: "Dashboard",
		description: "Any web page or app you serve on this computer for Jordan goes in Desk's Dashboards, where he opens, starts and stops it. "
			+ "Desk runs its command, and starts it again after a crash or a restart of the computer: don't make a service or background command for it. "
			+ "add makes one, or changes the one of that name, and starts it. start also restarts one that runs, for when you changed its code. "
			+ "list gives each one's address, state and log. It opens in a frame inside Desk: links to other sites need target=_blank, and alert, confirm and prompt don't work there. "
			+ "He also opens it on his phone, where Desk passes its requests on: make it fit a narrow screen, and have it ask for news with fetch, as EventSource and WebSocket don't work there.",
		parameters: Parameters,
		executionMode: "sequential",
		async execute(_id, params, _signal, _update, ctx) {
			const agentDir = getAgentDir(), result = (value: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {}, structuredContent: JSON.parse(JSON.stringify(value)) });
			const shown = ({ key, name, about, command, cwd, on, ...rest }: Dashboard) => ({ name, state: running(agentDir, key) ? "running" : on ? "failed" : "stopped",
				address: address(rest), ...(about ? { about } : {}), command, folder: cwd, log: logFile(agentDir, key) });
			if (params.action === "list") return result({ dashboards: dashboards(agentDir).map(item => {
				const view = shown(item);
				return view.state === "failed" ? { ...view, error: ending(agentDir, item.key) } : view;
			}) });
			if (!params.name) throw Error(`${params.action} needs the dashboard's name.`);
			const { key } = params.action === "add" ? await saveDashboard(agentDir, { name: params.name.replace(/\s+/g, " ").trim(), command: params.command, port: params.port,
				about: params.about, path: params.path, session: ctx.sessionManager.getSessionId(),
				cwd: params.folder && resolve(ctx.cwd, params.folder.replace(/^~(?=[\\/]|$)/, homedir())) }, ctx.cwd)
				: findDashboard(agentDir, params.name);
			if (params.action === "remove") { await removeDashboard(agentDir, key); return result({ name: params.name, state: "removed" }); }
			if (params.action === "stop") await stopDashboard(agentDir, key);
			else { await startDashboard(agentDir, key); await serving(agentDir, key); }
			const dashboard = findDashboard(agentDir, key), refusal = params.action === "stop" ? undefined : await frameRefusal(dashboard);
			return result({ ...shown(dashboard), ...(refusal ? { warning: `Browsers won't show it inside Desk, because its server sends "${refusal}". Leave that out, then start it again.` } : {}) });
		},
		renderCall: (params, theme) => new Text(theme.fg("toolTitle", "Dashboard ") + [params.action, params.name].filter(Boolean).join(" · "), 0, 0),
	});
}
