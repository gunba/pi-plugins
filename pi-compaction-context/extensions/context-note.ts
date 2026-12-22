const NOTE = /^\n\[Context: [\d,]+ tokens left(?: before the automatic summary)?\]$/;

/** The line context-left.ts adds to a tool result, in whole thousands. */
export const contextNote = (left: number, summarised: boolean): string =>
  `\n[Context: ${(Math.floor(Math.max(0, left) / 1000) * 1000).toLocaleString("en-US")} tokens left${summarised ? " before the automatic summary" : ""}]`;

/** Whether a text block of a tool result is that line, which is for the model alone. */
export const isContextNote = (text: string): boolean => NOTE.test(text);
