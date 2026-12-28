import { randomUUID } from "node:crypto";

/** Set one explicit sender without re-encoding MIME bodies or attachments. */
export function draftWithSender(raw, from) {
	if (typeof raw !== "string" || !raw || typeof from !== "string" || !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(from)) throw Error("Invalid draft or sender.");
	const message = Buffer.from(raw, "base64url").toString("latin1"), boundary = /\r?\n\r?\n/.exec(message);
	if (!boundary) throw Error("Draft has no MIME header boundary.");
	const header = message.slice(0, boundary.index).replace(/^From:[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*\r?\n?/gmi, "").replace(/\r?\n/g, "\r\n").replace(/\r\n$/, "");
	return Buffer.from(`From: ${from}${header ? "\r\n" + header : ""}\r\n\r\n${message.slice(boundary.index + boundary[0].length)}`, "latin1").toString("base64url");
}

/** A header's text, as RFC 2047 encoded words of one line each where it isn't plain ASCII. */
function headerText(value) {
	if (/^[\x20-\x7e]*$/.test(value)) return value;
	const words = [];
	let word = "";
	for (const character of value) {
		if (Buffer.byteLength(word + character) > 39) { words.push(word); word = ""; }
		word += character;
	}
	if (word) words.push(word);
	return words.map(item => `=?UTF-8?B?${Buffer.from(item).toString("base64")}?=`).join("\r\n ");
}

/** An email from address to itself, as Gmail's raw form: its text, and its HTML, which mail apps show in its place. */
export function messageToSelf(address, subject, text, html) {
	const part = (type, body) => `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(body).toString("base64").replace(/.{76}(?=.)/g, "$&\r\n")}`;
	const boundary = `pi-desk-${randomUUID()}`;
	const head = `From: ${address}\r\nTo: ${address}\r\nSubject: ${headerText(subject.replace(/[\r\n]+/g, " "))}\r\nMIME-Version: 1.0\r\n`;
	const body = html === undefined ? part("text/plain", text) : `Content-Type: multipart/alternative;\r\n boundary="${boundary}"\r\n\r\n--${boundary}\r\n`
		+ `${part("text/plain", text)}\r\n--${boundary}\r\n${part("text/html", html)}\r\n--${boundary}--\r\n`;
	return Buffer.from(head + body).toString("base64url");
}

/**
 * Add sending to the existing Gmail MCP adapter, reusing its request/auth implementation and granted compose scope:
 * send_draft sends a draft, and send_to_self sends Desk's email tool's emails, from the account to itself.
 */
export function registerGmailSendDraft(server, gmailRequest, z) {
	server.registerTool("send_to_self", {
		title: "Email this Gmail account",
		description: "Send an email from this Gmail account to its own address. Desk's email tool sends agents' emails to Jordan with it; agents use that tool, not this.",
		inputSchema: { subject: z.string().min(1).max(300), text: z.string().min(1), html: z.string().optional() },
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
	}, async ({ subject, text, html }) => {
		let address;
		try { address = (await gmailRequest("/profile", { retry: false }))?.emailAddress; } catch { /* Reported below. */ }
		if (typeof address !== "string" || !address.includes("@"))
			return { isError: true, content: [{ type: "text", text: "Gmail could not be reached, or didn't say which account this is. Nothing was sent." }] };
		try {
			const message = await gmailRequest("/messages/send", { method: "POST", body: { raw: messageToSelf(address, subject, text, html) }, retry: false });
			if (!message || typeof message.id !== "string" || !message.id) throw Error("Gmail did not return a sent-message ID.");
			return { content: [{ type: "text", text: JSON.stringify({ sent: true, id: message.id, threadId: message.threadId, to: address }) }] };
		} catch {
			return { isError: true, content: [{ type: "text", text: "Gmail did not confirm delivery. Search Sent before sending again. No automatic retry was made." }] };
		}
	});
	server.registerTool("send_draft", {
		title: "Send Gmail draft",
		description: "Send an existing Gmail draft to its To, Cc and Bcc recipients, explicitly setting From to the authenticated Gmail address. Use only for an authorized message or scheduled job. The draft is consumed. If delivery is uncertain, search Sent before retrying; never recreate a draft just to retry a send.",
		inputSchema: { draftId: z.string().min(1).max(300).describe("ID returned by create_draft or list_drafts."), from: z.string().email().describe("Required sender; must match this Gmail account's primary address.") },
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
	}, async ({ draftId, from }) => {
		try {
			const profile = await gmailRequest("/profile", { retry: false });
			if (typeof profile?.emailAddress !== "string" || profile.emailAddress.toLowerCase() !== from.toLowerCase())
				return { isError: true, content: [{ type: "text", text: "The requested From address is not this Gmail account. Nothing was sent." }] };
			const path = `/drafts/${encodeURIComponent(draftId)}`, draft = await gmailRequest(path, { query: { format: "raw" }, retry: false });
			const raw = draftWithSender(draft?.message?.raw, from);
			await gmailRequest(path, { method: "PUT", body: { message: { raw, ...(typeof draft.message.threadId === "string" ? { threadId: draft.message.threadId } : {}) } }, retry: false });
			const message = await gmailRequest("/drafts/send", { method: "POST", body: { id: draftId }, retry: false });
			if (!message || typeof message.id !== "string" || !message.id) throw Error("Gmail did not return a sent-message ID.");
			return { content: [{ type: "text", text: JSON.stringify({ sent: true, id: message.id, threadId: message.threadId, from }) }] };
		} catch {
			return { isError: true, content: [{ type: "text", text: "Gmail did not confirm delivery. Search Sent and check whether the draft still exists before trying again. No automatic retry was made." }] };
		}
	});
}
