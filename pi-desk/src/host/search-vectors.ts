/**
 * Writes to `out` the dot product of `query` with each of `rows` vectors of `stride` signed bytes, a multiple of 16.
 * WebAssembly because V8 doesn't turn a loop into SIMD instructions: this is about 15 times as fast.
 *
 *     #include <wasm_simd128.h>
 *     void dots(const signed char *query, const signed char *data, int rows, int stride, int *out) {
 *       for (int row = 0; row < rows; row++) {
 *         v128_t sum = wasm_i32x4_splat(0);
 *         for (int d = 0; d < stride; d += 16, data += 16) {
 *           v128_t a = wasm_v128_load(query + d), b = wasm_v128_load(data);
 *           sum = wasm_i32x4_add(sum, wasm_i32x4_extadd_pairwise_i16x8(wasm_i16x8_extmul_low_i8x16(a, b)));
 *           sum = wasm_i32x4_add(sum, wasm_i32x4_extadd_pairwise_i16x8(wasm_i16x8_extmul_high_i8x16(a, b)));
 *         }
 *         out[row] = wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) + wasm_i32x4_extract_lane(sum, 2)
 *           + wasm_i32x4_extract_lane(sum, 3);
 *       }
 *     }
 *
 * Built with clang 23: clang --target=wasm32 -O3 -msimd128 -nostdlib -ffreestanding
 * -Wl,--no-entry,--import-memory,--export=dots,--strip-all
 */
const DOTS = Buffer.from("AGFzbQEAAAABCQFgBX9/f39/AAIPAQNlbnYGbWVtb3J5AgABAwIBAAcIAQRkb3RzAAAKsAIBrQIEAX8BewF/AnsCQCACQQFIDQACQCADQQFIDQBBACEFA0D9DAAAAAAAAAAA"
	+ "AAAAAAAAAAAhBkEAIQcDQCABIAdq/QAAACIIIAAgB2r9AAAAIgn9nAH9fiAG/a4BIAggCf2dAf1+/a4BIQYgB0EQaiIHIANIDQALIAQgBUECdGogBv0bACAG/RsBaiAG/RsCaiAG/RsDajYCACABIAdqIQEg"
	+ "BUEBaiIFIAJHDQAMAgsLQQAhAwJAIAJBBEkNACAEIQcgAkH8////B3EiAyEBA0AgB/0MAAAAAAAAAAAAAAAAAAAAAP0LAgAgB0EQaiEHIAFBfGoiAQ0ACyACIANGDQELIAIgA2shASAEIANBAnRqIQcDQCAH"
	+ "QQA2AgAgB0EEaiEHIAFBf2oiAQ0ACwsL", "base64");
const PAGE = 65_536;
/** Vectors scored by one call, so that their scores stay in the processor's cache. */
const BLOCK = 4096;

/**
 * Every stored embedding of the current model, in memory, so that a semantic search scores them all without reading
 * the database. Each vector is kept at 8 bits per dimension with its own scale: a quarter of the memory of the
 * float vectors, and close enough for ranking, since only the order of the best matches is used.
 *
 * Reading each vector from SQLite on every search took about 10 s for 217,000 vectors on the workspace server, and grew
 * with the history until searches exceeded their 30 s limit.
 */
export class VectorIndex {
	private readonly dimensions: number;
	/** A vector's bytes, padded to what dots() takes. */
	private readonly stride: number;
	/** The query, then a block's scores, then the vectors, which start at the second of its pages. */
	private readonly memory = new WebAssembly.Memory({ initial: 2, maximum: 65_536 });
	private readonly dots: (query: number, data: number, rows: number, stride: number, out: number) => void;
	private readonly ids: number[] = [];
	private readonly scales: number[] = [];
	private readonly rows = new Map<number, number>();

	constructor(dimensions: number) {
		this.dimensions = dimensions; this.stride = Math.ceil(dimensions / 16) * 16;
		if (this.stride + BLOCK * 4 > PAGE) throw Error("The vectors have too many dimensions.");
		this.dots = new WebAssembly.Instance(new WebAssembly.Module(DOTS), { env: { memory: this.memory } }).exports.dots as VectorIndex["dots"];
	}

	get size(): number { return this.rows.size; }

	/** Stores a vector at a place in memory in 8 bits per dimension, and returns what one step is worth. */
	private quantise(vector: Float32Array, at: number): number {
		const bytes = new Int8Array(this.memory.buffer, at, this.dimensions);
		let maximum = 0;
		for (let d = 0; d < this.dimensions; d++) maximum = Math.max(maximum, Math.abs(vector[d]!));
		const scale = maximum / 127;
		for (let d = 0; d < this.dimensions; d++) bytes[d] = scale ? Math.round(vector[d]! / scale) : 0;
		return scale;
	}

	set(id: number, vector: Float32Array): void {
		let row = this.rows.get(id);
		if (row === undefined) {
			row = this.ids.length;
			const missing = PAGE + (row + 1) * this.stride - this.memory.buffer.byteLength;
			// An eighth more each time, so that adding vectors one by one seldom grows it.
			if (missing > 0) this.memory.grow(Math.ceil(Math.max(missing, this.memory.buffer.byteLength / 8) / PAGE));
			this.rows.set(id, row);
		}
		this.ids[row] = id; this.scales[row] = this.quantise(vector, PAGE + row * this.stride);
	}

	/** A deleted row is left empty; its space is reused only by a rebuild. */
	delete(id: number): void {
		const row = this.rows.get(id);
		if (row === undefined) return;
		this.rows.delete(id); this.ids[row] = -1; this.scales[row] = 0;
	}

	/** The `limit` best matches by dot product above `minimum`, best first; `only` restricts them to those chunk IDs. */
	top(query: Float32Array, limit: number, minimum: number, only?: ReadonlySet<number>): { id: number; score: number }[] {
		const best: { id: number; score: number }[] = [], { ids, scales, stride } = this;
		const scale = this.quantise(query, 0), scores = new Int32Array(this.memory.buffer, stride, BLOCK);
		for (let start = 0; start < ids.length; start += BLOCK) {
			const count = Math.min(BLOCK, ids.length - start);
			this.dots(0, PAGE + start * stride, count, stride, stride);
			for (let index = 0; index < count; index++) {
				const score = scores[index]! * scales[start + index]! * scale;
				if (!(score >= minimum) || best.length === limit && score <= best[limit - 1]!.score) continue;
				const id = ids[start + index]!;
				if (id < 0 || only && !only.has(id)) continue;
				let low = 0, high = best.length;
				while (low < high) { const middle = (low + high) >> 1; if (best[middle]!.score >= score) low = middle + 1; else high = middle; }
				best.splice(low, 0, { id, score });
				if (best.length > limit) best.pop();
			}
		}
		return best;
	}
}
