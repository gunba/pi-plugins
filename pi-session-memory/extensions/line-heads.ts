import { Buffer } from "node:buffer";

export const INDEX_CHUNK = 1 << 20;
const HEAD_BYTES = 600;

/**
 * Track byte ranges without carrying a whole JSONL record between chunks. The head
 * borrows either the caller's buffer or scratch space until the next iteration.
 * Only a closed file can treat its unterminated tail as a complete record.
 */
export class LineHeads {
	private readonly scratch = Buffer.alloc(HEAD_BYTES);
	position: number;
	start: number;

	constructor(offset = 0) { this.position = this.start = offset; }

	*scan(chunk: Buffer, final = false) {
		let from = 0;
		while (from < chunk.length) {
			const newline = chunk.indexOf(10, from), end = newline < 0 ? chunk.length : newline;
			const previous = this.position - this.start, length = previous + end - from;
			const part = chunk.subarray(from, Math.min(end, from + Math.max(0, HEAD_BYTES - previous)));
			if (previous || newline < 0) {
				if (part.length) part.copy(this.scratch, previous);
			}
			this.position += end - from;
			if (newline < 0 && !final) return;
			const offset = this.start;
			if (newline >= 0) this.position++;
			this.start = this.position;
			yield { offset, length, head: previous || newline < 0 ? this.scratch.subarray(0, length) : part };
			from = end + 1;
		}
	}
}
