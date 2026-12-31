/** Saves a photo again for photos.ts. In a worker because Chrome puts off encoding on the page until the page is idle, up to seven seconds. */

/** The longest side kept. The models are sent at most 2000 pixels; the rest lets an agent look closer. */
const LONGEST = 4096;

/**
 * The part of a JPEG that records when, where and with what it was taken (Exif), marked as upright, since the browser
 * turns the pixels when it draws the photo.
 */
async function takenWith(photo: Blob): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const bytes = new Uint8Array(await photo.slice(0, 256 * 1024).arrayBuffer()), view = new DataView(bytes.buffer);
	for (let at = 2; at + 10 < bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda; at += 2 + view.getUint16(at + 2)) {
		if (bytes[at + 1] !== 0xe1 || view.getUint32(at + 4) !== 0x45786966 /* "Exif" */) continue;
		const end = at + 2 + view.getUint16(at + 2);
		if (end > bytes.length) return undefined;
		const part = bytes.slice(at, end), exif = new DataView(part.buffer), tiff = 10, little = exif.getUint16(tiff) === 0x4949;
		const directory = tiff + exif.getUint32(tiff + 4, little);
		for (let left = exif.getUint16(directory, little), entry = directory + 2; left > 0; left--, entry += 12)
			if (exif.getUint16(entry, little) === 0x0112) exif.setUint16(entry + 8, 1, little);
		return part;
	}
	return undefined;
}

async function lighter(photo: Blob): Promise<Blob> {
	const bitmap = await createImageBitmap(photo), scale = Math.min(1, LONGEST / Math.max(bitmap.width, bitmap.height));
	const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale)), context = canvas.getContext("2d")!;
	context.imageSmoothingQuality = "high";
	context.drawImage(bitmap, 0, 0, canvas.width, canvas.height); bitmap.close();
	const saved = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 }), taken = await takenWith(photo).catch(() => undefined);
	return taken ? new Blob([saved.slice(0, 2), taken, saved.slice(2)], { type: "image/jpeg" }) : saved;
}

addEventListener("message", event => {
	// Nothing for a photo that can't be read, such as one cut off half-way: it is sent as it is, and the host says what is wrong.
	void lighter((event as MessageEvent<Blob>).data).then(photo => postMessage(photo), () => postMessage(undefined));
});
