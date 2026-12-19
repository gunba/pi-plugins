/** Pages of a saved output that Desk shows, in characters, and the most one page may hold. */
export const PAGE_CHARS = 16_000;
export const MAX_CHARS = 128_000;

/** Offsets count UTF-16 code units, as in JS strings. Never split a surrogate pair. */
export function page(text: string, offset = 0, length = PAGE_CHARS) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new Error("Invalid character offset");
  if (!Number.isSafeInteger(length) || length < 1 || length > MAX_CHARS) throw new Error(`length must be 1..${MAX_CHARS}`);
  if (offset > 0 && /[\uDC00-\uDFFF]/.test(text[offset] ?? "") && /[\uD800-\uDBFF]/.test(text[offset - 1] ?? "")) {
    throw new Error("Offset splits a Unicode character; use the returned next_offset");
  }
  let end = Math.min(text.length, offset + length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[end] ?? "")) end--;
  if (end === offset && end < text.length) end += 2;
  return { text: text.slice(offset, end), next_offset: end < text.length ? end : null, total_chars: text.length };
}

/**
 * Command output for the model, close to what a terminal shows: each line keeps only its last frame with something to
 * read after a carriage return, so a progress bar's many frames become one. A frame that only clears the line (spaces
 * or an erase code) doesn't hide the one before it. Windows line ends become plain ones. Only for text the model reads:
 * a lone carriage return can be data.
 */
export function collapseProgress(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replace(/\r\n/g, "\n").split("\n").map(line => {
    const frames = line.split("\r");
    for (let index = frames.length - 1; index >= 0; index--) if (frames[index]!.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim()) return frames[index];
    return "";
  }).join("\n");
}

/** How an image read is named: its path, and a document's page. */
export const imageSource = (path: string, page?: unknown) => page === undefined ? path : `${path}, page ${String(page)}`;

export function literalMatches(text: string, query: string): string {
  if (!query) throw new Error("Search query must not be empty");
  return text.split("\n").flatMap((line, index) => line.includes(query) ? [`${index + 1}: ${line}`] : []).join("\n");
}
