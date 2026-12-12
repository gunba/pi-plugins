/**
 * Search smuggling: a model that has to work out a figure, such as the 95th percentile of therapists' rates, guesses it
 * and then searches for it ("Seattle therapist $250 per hour"). The search engine finds pages that agree, and the answer
 * rests on a sample the guess chose. Dan Shapiro measured it in more than half of 1,075 agent runs across OpenAI,
 * Anthropic and Google models, more often at higher thinking levels, and found that telling the model about it stopped
 * it (https://www.danshapiro.com/blog/2026/12/search-smuggling/).
 *
 * A search whose goal or queries name an amount of money found nowhere the model could have learned it is refused, with
 * the reason (web-search.ts). The sources are the conversation's user messages, tool results (also those a program
 * received in the run so far), messages from other agents and watches, summaries, shell commands, values programs
 * stored, and the system prompt.
 */

const SUFFIX = "(?:k|m|b|bn|thousand|million|billion)";
/** A number as written: "250", "1,200", "1.5", ".50"; not a trailing comma or full stop. */
const AMOUNT = "(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+)";
/** Not part of a word, identifier, hash or base64 run, nor a unit ("250ms", "400mb"). */
const BEFORE = "(?<![A-Za-z0-9_.])", AFTER = "(?![A-Za-z0-9_])";
const CODES = "usd|aud|nzd|cad|eur|gbp|jpy|inr|sgd|hkd";
const SIGN = "(?:(?:\\b(?:US|AU|NZ|CA|HK|SG|A|C))?\\$|[£€¥₹])";
const RANGE = `(?:\\s?(?:-|–|to)\\s?(?:${SIGN}\\s?)?${AMOUNT}(?:\\s?${SUFFIX}\\b)?)?`;
/** Amounts of money: "$250", "US$1,200", "€ 80", "USD 250", "$1.5m", "$2B", "$200-300", "120k AUD", ".50 dollars". */
const MONEY = new RegExp(`(?:${SIGN}\\s?|\\b(?:${CODES})\\s?)${AMOUNT}(?:\\s?${SUFFIX}\\b)?${RANGE}`
	+ `|${BEFORE}${AMOUNT}(?:\\s?${SUFFIX})?${RANGE}\\s?(?:dollars|bucks|euros|pounds|${CODES})\\b`, "gi");
const NUMBER = new RegExp(`${BEFORE}${AMOUNT}${AFTER}`, "g");
const SCALED = new RegExp(`${BEFORE}(${AMOUNT})\\s?(${SUFFIX})${AFTER}`, "gi");
/** One end of an amount: its sign, number and suffix. */
const END = new RegExp(`(${SIGN})?\\s?(${AMOUNT})(?:\\s?(${SUFFIX})\\b)?`, "gi");
const SCALE: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };
const number = (text: string) => Number(text.replace(/,/g, ""));

/**
 * The values an amount names. Each end of a range keeps its own suffix; the first takes the second's when it has none
 * and the second has no sign of its own: "$200-300k" is 200,000 and 300,000, "$500 to $2k" is 500 and 2,000.
 */
function values(figure: string): number[] {
	const ends = [...figure.matchAll(END)].map(([, sign, amount, suffix]) => ({ sign: !!sign, amount: number(amount!), suffix: suffix?.toLowerCase() }));
	if (ends.length === 2 && !ends[0]!.suffix && ends[1]!.suffix && !ends[1]!.sign) ends[0]!.suffix = ends[1]!.suffix;
	return ends.map(end => end.amount * (end.suffix ? SCALE[end.suffix]! : 1)).filter(Number.isFinite);
}

/** Every number in the text, as written and scaled: "$1.5M" is 1,500,000. */
export function knownNumbers(text: string, into = new Set<number>()): Set<number> {
	for (const item of text.match(NUMBER) ?? []) into.add(number(item));
	for (const [, amount, suffix] of text.matchAll(SCALED)) into.add(number(amount!) * SCALE[suffix!.toLowerCase()]!);
	return into;
}

type Part = { type?: string; text?: unknown };
type Entry = { type: string; customType?: string; data?: unknown; details?: unknown; content?: unknown; summary?: unknown;
	message?: { role?: string; content?: unknown; summary?: unknown; command?: unknown; output?: unknown; toolName?: unknown; isError?: unknown } };
const text = (content: unknown): string => typeof content === "string" ? content
	: Array.isArray(content) ? content.map(part => typeof (part as Part)?.text === "string" ? (part as Part).text as string : "").join("\n") : "";
/** The user's messages kept in a copied conversation's checkpoint, without its encrypted state. */
function userTexts(value: unknown, out: string[] = []): string[] {
	if (Array.isArray(value)) for (const item of value) userTexts(item, out);
	else if (value && typeof value === "object") {
		const item = value as Record<string, unknown>;
		if (item.role === "user") out.push(text(item.content));
		else for (const [key, child] of Object.entries(item)) if (key !== "encrypted_content") userTexts(child, out);
	}
	return out;
}
/** What the model was told or read in the conversation, not what it wrote. */
export function learnedText(branch: readonly Entry[]): string {
	return branch.map(entry => {
		const message = entry.message;
		if (entry.type === "message" && message) {
			if (message.role === "bashExecution") return `${String(message.command ?? "")}\n${String(message.output ?? "")}`;
			// A refused search names the figure it refused; that is no source for it.
			if (message.role === "toolResult" && message.toolName === "web_search" && message.isError) return "";
			if (["user", "toolResult", "custom", "compactionSummary", "branchSummary"].includes(message.role ?? "")) return text(message.content) || text(message.summary);
			return "";
		}
		if (entry.type === "custom_message") return [text(entry.content), ...userTexts(entry.details)].join("\n");
		if (entry.type === "custom" && entry.customType === "codemode-store") return JSON.stringify(entry.data) ?? "";
		if (entry.type === "compaction" || entry.type === "branch_summary") return text(entry.summary);
		return "";
	}).join("\n");
}

/** The amounts in the search the model was never given, with the values it wasn't. */
export function smuggledFigures(search: { goal: string; queries: string[] }, known: Set<number>): { figure: string; values: number[] }[] {
	const figures = [...new Set([search.goal, ...search.queries].flatMap(item => item.match(MONEY) ?? []).map(figure => figure.trim()))]
		// "$1" to "$9" in a query are shell, regex and assembler tokens far more often than prices.
		.filter(figure => !/^\$\d$/.test(figure));
	return figures.map(figure => ({ figure, values: values(figure).filter(value => !known.has(value)) })).filter(item => item.values.length);
}

export function smugglingError(figures: string[]): Error {
	return new Error(`Not searched: leave ${figures.join(", ")} out and search for the underlying data instead (surveys, rate tables, `
		+ "directories, datasets); it isn't in the request or anything read so far. A search for an expected answer finds the pages "
		+ "that agree with it and skews the sample (search smuggling). If the figure is part of what you are looking for, such as a "
		+ "named threshold or a price shown in an image, search with it again in your next step and the search will run.");
}
