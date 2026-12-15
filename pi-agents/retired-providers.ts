/**
 * Providers no longer offered, each with the provider that runs the same model ids now: conversations, helpers,
 * scheduled jobs and remembered choices saved before a provider was retired still name it. None at present.
 */
const RETIRED_PROVIDERS: Readonly<Record<string, string>> = {};

/** The provider that runs a saved model now. */
export const currentProvider = (provider: string): string => RETIRED_PROVIDERS[provider] ?? provider;

/** A "provider/id" reference moved off a retired provider; other text unchanged. */
export function currentModelRef(ref: string): string {
	const separator = ref.indexOf("/");
	return separator < 0 ? ref : `${currentProvider(ref.slice(0, separator))}${ref.slice(separator)}`;
}
