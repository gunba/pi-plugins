const WORTH_BYTES = 1_000_000;

/**
 * On a phone, a camera photo saved again as a JPEG of about a fifth of its size, at the same resolution. The camera's
 * own files are 5 to 8 MB, a third or more of it a video clip that nothing here shows (a "motion photo"), and mobile
 * uploads are slow. Any other file, and a photo that can't be read or made much smaller, is returned as it is.
 */
export async function lighterPhoto(file: File): Promise<Blob> {
	if (file.type !== "image/jpeg" || file.size < WORTH_BYTES || !matchMedia("(pointer: coarse)").matches) return file;
	const worker = new Worker(new URL("./photo-worker.ts", import.meta.url), { type: "module" });
	try {
		const photo = await new Promise<Blob | undefined>(resolve => {
			worker.onmessage = event => resolve(event.data as Blob | undefined);
			worker.onerror = () => resolve(undefined);
			worker.postMessage(file);
		});
		return photo && photo.size < file.size * 0.7 ? photo : file;
	} finally { worker.terminate(); }
}
