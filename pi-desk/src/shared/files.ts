export const FILE_CHUNK_BYTES = 256 * 1024;
export const FILE_DOWNLOAD_LIMIT = 128 * 1024 * 1024;
export const FILE_IMAGE_LIMIT = 16 * 1024 * 1024;
/** Office files: Word, Excel and PowerPoint documents, current and older formats. Agents read their pages (host/office-pages.ts); Work draws the current formats itself (client/office-pages.tsx). */
export const OFFICE_PAGES = /\.(docx|docm|doc|rtf|odt|xlsx|xlsm|xls|ods|pptx|pptm|ppt|odp)$/i;
export interface FileReference { id: string; name: string; line?: number }
export interface FileInfo extends FileReference {
	path: string; size: number; version: string; kind: "text" | "image" | "binary" | "folder"; mimeType: string;
}
export interface FileTextPage { text: string; offset: number; next: number | null; line?: number }
export interface FileChunk { base64: string; offset: number; next: number | null }
export type FileCommand = { kind: "file"; id: string } & (
	| { operation: "info" }
	| { operation: "text"; version: string; offset?: number; line?: number }
	| { operation: "chunk"; version: string; offset: number }
	| { operation: "open"; version: string }
	| { operation: "reveal"; version: string }
	/** What a page the agent shows has kept (shared/pages.ts), and changes to it; sent, the answer Jordan sent from it. */
	| { operation: "state" }
	| { operation: "save"; changes: Record<string, unknown>; sent?: string }
);
