import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { audioRejections, imageDamage, imageRejections, withoutUnreadableImages } from "../extensions/image-check.ts";
import { sentMessages } from "../extensions/sent-messages.ts";

function png(width = 32, height = 32) {
	const chunk = (type, body) => { const head = Buffer.alloc(8); head.writeUInt32BE(body.length); head.write(type, 4, "latin1");
		const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), body])) >>> 0); return Buffer.concat([head, body, crc]); };
	const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
	const rows = Buffer.concat(Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, y * 7)])));
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

test("damaged images are found by their structure", () => {
	const good = png();
	assert.equal(imageDamage(good), undefined);
	// The screenshot that stopped a conversation had foreign bytes inside an IDAT chunk.
	const bad = Buffer.from(good); bad[60] ^= 0xff;
	assert.match(imageDamage(bad), /PNG chunk IDAT at byte \d+ is corrupt/);
	assert.match(imageDamage(good.subarray(0, good.length - 12)), /ends before its IEND/);
});

test("a JPEG is whole when its picture is, whatever a phone put behind it", () => {
	const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, 0, body.length + 2]), body]);
	const start = Buffer.from([0xff, 0xd8]), end = Buffer.from([0xff, 0xd9]);
	// A thumbnail in the header has an end marker of its own. In the picture's data, neither 0xff00 nor a restart marker ends it.
	const thumbnail = Buffer.concat([start, segment(0xda, Buffer.alloc(10)), Buffer.from([1, 2, 3]), end]);
	const picture = Buffer.concat([start, segment(0xe1, thumbnail), segment(0xda, Buffer.alloc(10)), Buffer.from([7, 0xff, 0, 8, 0xff, 0xd0, 9]), end]);
	const video = Buffer.alloc(200, "ftypmp42");
	for (const behind of [Buffer.alloc(0), Buffer.alloc(16), Buffer.concat([picture, video])])
		assert.equal(imageDamage(Buffer.concat([picture, behind])), undefined);
	for (let length = 2; length < picture.length; length++)
		assert.equal(imageDamage(picture.subarray(0, length)), "JPEG ends before its end marker", `cut after ${length} bytes`);
});

test("requests leave out damaged images and those in a turn the provider rejected, without touching others", () => {
	const good = png().toString("base64"), bad = Buffer.from(png()); bad[60] ^= 0xff;
	const image = data => ({ type: "image", data, mimeType: "image/png" });
	const messages = [
		{ role: "user", timestamp: 1, content: [{ type: "text", text: "first" }, image(good)] },
		{ role: "assistant", timestamp: 2, stopReason: "stop", content: [] },
		{ role: "user", timestamp: 3, content: [image(bad.toString("base64"))] },
		{ role: "assistant", timestamp: 4, stopReason: "stop", content: [] },
		{ role: "user", timestamp: 5, content: [image(good)] },
		{ role: "assistant", timestamp: 6, stopReason: "error", errorMessage: "400 invalid_request_error: Could not process image", content: [] },
	];
	const rejected = imageRejections(messages.map(message => ({ type: "message", message })));
	assert.deepEqual(rejected, [6]);
	const result = withoutUnreadableImages(messages, rejected, false, []);
	assert.equal(result[0], messages[0], "a readable earlier image is kept as is");
	assert.match(result[2].content[0].text, /could not be read and was left out: PNG chunk IDAT/);
	assert.match(result[4].content[0].text, /provider could not process it/);
	assert.equal(withoutUnreadableImages(messages.slice(0, 2), [], false, []), undefined, "nothing to change returns undefined");
});

test("recordings reach only models that listen, and are left out after a rejection that names audio", () => {
	const recording = { type: "image", data: "UklGRg==", mimeType: "audio/wav" };
	const picture = { type: "image", data: png().toString("base64"), mimeType: "image/png" };
	const messages = [
		{ role: "toolResult", timestamp: 1, content: [{ type: "text", text: "Recording a.wav" }, recording] },
		{ role: "assistant", timestamp: 2, stopReason: "stop", content: [], provider: "openai-codex", model: "gpt-6.3-astra" },
		{ role: "toolResult", timestamp: 3, content: [recording, picture] },
		{ role: "assistant", timestamp: 4, stopReason: "error", errorMessage: "400 Invalid audio: could not decode input_audio", content: [], provider: "openai-codex", model: "gpt-6.3-astra" },
	];
	const branch = messages.map(message => ({ type: "message", message }));
	assert.deepEqual([audioRejections(branch), imageRejections(branch)], [[4], []]);
	assert.equal(withoutUnreadableImages(messages, [], true, []), undefined, "a model that listens gets every recording");
	const deaf = withoutUnreadableImages(messages, [], false, []);
	assert.deepEqual([deaf[0].content[1], deaf[2].content[0]], Array(2).fill({ type: "text", text: "[A recording was left out: this model can't listen to audio.]" }));
	assert.equal(deaf[2].content[1], picture, "images stay");
	const rejected = withoutUnreadableImages(messages, [], true, audioRejections(branch));
	assert.equal(rejected[0], messages[0], "a recording the provider took earlier stays");
	assert.deepEqual(rejected[2].content, [{ type: "text", text: "[A recording was left out: the model's provider could not process it.]" }, picture]);
});

test("compaction sends a recording to a model that listens, as its turns did, and a note to one that doesn't", () => {
	const recording = { type: "image", data: "SUQz", mimeType: "audio/mpeg" };
	const messages = [{ role: "toolResult", timestamp: 1, content: [recording] }];
	const branch = messages.map(message => ({ type: "message", message }));
	assert.equal(sentMessages(messages, branch, { provider: "openai-codex", id: "gpt-6.3-astra" }), messages);
	assert.deepEqual(sentMessages(messages, branch, { provider: "openai-codex", id: "gpt-6.2-astra" })[0].content,
		[{ type: "text", text: "[A recording was left out: this model can't listen to audio.]" }]);
});

test("compaction sends each message with the time the conversation's requests showed", () => {
	// Without the stamps, Codex compaction's request differed from the conversation's from its first message.
	const at = Date.UTC(2026, 11, 12, 4, 0);
	const messages = [{ role: "user", timestamp: at - 60_000, content: "Before the clock" }, { role: "user", timestamp: at, content: [{ type: "text", text: "Hello" }] }];
	const branch = [{ type: "custom", customType: "pi-clock", data: { from: at, zone: "Australia/Perth" } }, ...messages.map(message => ({ type: "message", message }))];
	assert.deepEqual(sentMessages(messages, branch, { provider: "openai-codex", id: "gpt-6.3-astra" }).map(message => message.content),
		["Before the clock", [{ type: "text", text: "[Sat 12 Dec 2026, 12:00 AWST]" }, { type: "text", text: "Hello" }]]);
});

test("a rejected recording is found past an aborted reply and past replies from models that never heard it", () => {
	const recording = { type: "image", data: "SUQz", mimeType: "audio/mpeg" };
	const astra = { provider: "openai-codex", model: "gpt-6.3-astra" }, claude = { provider: "anthropic", model: "claude-opus-5-5" };
	const left = "[A recording was left out: the model's provider could not process it.]";
	const messages = [
		{ role: "toolResult", timestamp: 100, content: [recording] },
		{ role: "assistant", timestamp: 200, stopReason: "aborted", content: [], ...astra },
		{ role: "assistant", timestamp: 300, stopReason: "stop", content: [], ...claude },
		{ role: "assistant", timestamp: 400, stopReason: "error", errorMessage: "We couldn't read the audio input.", content: [], ...astra },
	];
	const branch = messages.map(message => ({ type: "message", message }));
	assert.deepEqual(withoutUnreadableImages(messages, [], true, audioRejections(branch))[0].content, [{ type: "text", text: left }]);
	const heard = [messages[0], { role: "assistant", timestamp: 150, stopReason: "stop", content: [], ...astra }, ...messages.slice(1)];
	assert.equal(withoutUnreadableImages(heard, [], true, audioRejections(heard.map(message => ({ type: "message", message })))), undefined,
		"a recording a listening model took earlier is not blamed for a later rejection");
});
