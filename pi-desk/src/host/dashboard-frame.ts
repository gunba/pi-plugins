/**
 * What shows a dashboard on a device other than its computer, such as a phone. A dashboard is a site of its own, which
 * loads its files from addresses like /app.js, and it answers only on its computer. So Desk frames this page, which
 * the relay serves at its own origin, where nothing of Desk's is stored; the page frames the dashboard at the address it
 * has at home, and a service worker answers each request of the dashboard's by asking the page, which asks Desk. Desk's
 * app (client/remote-dashboard.tsx) sends it over its encrypted connection to the computer, whose Desk asks the
 * dashboard (dashboard-request.ts).
 *
 * Its scripts hold no key and can only ask the one dashboard that Desk opened. A worker can't answer a WebSocket.
 */
export const DASHBOARD_FRAME = "/.desk/dashboard.html";

/** In the page: passes the worker's questions to Desk, and Desk's answers back. */
const page = (app: string) => `
const app = ${JSON.stringify(app)}, workers = navigator.serviceWorker, waiting = new Map();
let count = 0, registration;
const say = message => parent.postMessage(message, app);
// Two windows can each show a dashboard: a page the frame goes to belongs to the window last used.
const claim = () => new Promise(done => {
	const channel = new MessageChannel();
	channel.port1.onmessage = done;
	registration.active.postMessage({ type: "claim" }, [channel.port2]);
});
workers.addEventListener("message", event => {
	if (event.data?.type !== "request") return;
	waiting.set(++count, event.ports[0]);
	say({ type: "request", id: count, request: event.data.request });
});
workers.startMessages();
addEventListener("message", async event => {
	if (event.source !== parent || event.origin !== app) return;
	const message = event.data;
	if (message?.type === "answer") {
		waiting.get(message.id)?.postMessage(message, message.body ? [message.body] : []);
		waiting.delete(message.id);
	} else if (message?.type === "open") {
		const frame = document.querySelector("iframe");
		await claim();
		frame.onload = () => {
			say({ type: "shown" });
			frame.contentWindow.addEventListener("pointerdown", claim, true);
			frame.contentWindow.addEventListener("keydown", claim, true);
		};
		frame.src = new URL(message.path, location.origin).href;
	}
});
(async () => {
	registration = await workers.register("/.desk/worker.js", { scope: "/", updateViaCache: "none" });
	const worker = registration.installing ?? registration.waiting ?? registration.active;
	if (worker.state !== "activated") await new Promise((done, failed) => worker.addEventListener("statechange", () =>
		worker.state === "activated" ? done() : worker.state === "redundant" && failed(new Error("It was replaced."))));
	say({ type: "ready" });
})().catch(error => say({ type: "failed", error: String(error?.message ?? error) }));
`;

/** The worker. The browser ends it whenever it is idle, so what it must remember is kept in a cache. */
const worker = `
const known = new Map(), NOTES = "desk-dashboard-frames";
const note = async (name, value) => { known.set(name, value); await (await caches.open(NOTES)).put("/" + name, new Response(value)); };
const noted = async name => known.get(name) ?? (await (await caches.open(NOTES)).match("/" + name))?.text();
addEventListener("install", () => skipWaiting());
addEventListener("activate", event => event.waitUntil(clients.claim()));
addEventListener("message", event => {
	if (event.data?.type !== "claim") return;
	const { id } = event.source, port = event.ports[0];
	event.waitUntil((async () => {
		// Frames that are gone need no note.
		if (!known.size) for (const old of await (await caches.open(NOTES)).keys())
			if (!await clients.get(new URL(old.url).pathname.slice(1))) await (await caches.open(NOTES)).delete(old);
		await note("latest", id); port.postMessage(true);
	})());
});
addEventListener("fetch", event => {
	const url = new URL(event.request.url);
	if (url.origin !== location.origin || url.pathname.startsWith("/.desk/") || event.request.destination === "document") return;
	event.respondWith(answer(event, url));
});
const refuse = text => new Response(text, { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
async function answer(event, url) {
	const { request } = event, going = request.mode === "navigate";
	const owner = !going && event.clientId && await noted(event.clientId) || await noted("latest");
	const page = owner && await clients.get(owner);
	if (!page) return refuse("Open this dashboard again in Desk.");
	if (event.resultingClientId) await note(event.resultingClientId, owner);
	const bodiless = request.method === "GET" || request.method === "HEAD", body = bodiless ? undefined : await request.arrayBuffer();
	const channel = new MessageChannel();
	const result = await new Promise(done => {
		channel.port1.onmessage = message => done(message.data);
		page.postMessage({ type: "request", request: { method: request.method, path: url.pathname + url.search, headers: Object.fromEntries(request.headers), body } }, [channel.port2, ...body ? [body] : []]);
	});
	if (result.error) return refuse(result.error);
	const { status, headers } = result;
	if ([301, 302, 303, 307, 308].includes(status) && headers.location) return Response.redirect(new URL(headers.location, url), status);
	return new Response(request.method === "HEAD" || [204, 205, 304].includes(status) ? null : result.body, { status, headers });
}
`;

/** The page's files, served to Desk's app at `app` alone. */
export function dashboardFrame(path: string, app: string): { headers: Record<string, string>; body: string } | undefined {
	const common = { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" };
	const script = { ...common, "Content-Type": "text/javascript; charset=utf-8" };
	if (path === DASHBOARD_FRAME) return { headers: { ...common, "Content-Type": "text/html; charset=utf-8",
		"Content-Security-Policy": `default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors ${app}; base-uri 'none'; form-action 'none'` },
		body: `<!doctype html><html lang="en"><meta charset="utf-8"><title>Dashboard</title><style>html, body, iframe { width: 100%; height: 100%; margin: 0; border: 0; display: block; overflow: hidden }</style><iframe title="Dashboard" allow="clipboard-read; clipboard-write; fullscreen"></iframe><script src="/.desk/dashboard.js"></script></html>` };
	if (path === "/.desk/dashboard.js") return { headers: script, body: page(app) };
	if (path === "/.desk/worker.js") return { headers: { ...script, "Service-Worker-Allowed": "/" }, body: worker };
	return undefined;
}
