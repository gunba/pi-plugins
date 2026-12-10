/**
 * Providers no longer offered, each with the provider that runs the same model ids now. Gemini on a Google plan ran
 * through Google's Antigravity server (antigravity-acp) before Pi's own plan sign-in (google-ai-ultra) replaced it;
 * conversations, helpers, scheduled jobs and remembered choices saved before then still name the old provider.
 */
const RETIRED_PROVIDERS: Readonly<Record<string, string>> = { "antigravity-acp": "google-ai-ultra" };

/** The provider that runs a saved model now. */
export const currentProvider = (provider: string): string => RETIRED_PROVIDERS[provider] ?? provider;

/** A "provider/id" reference moved off a retired provider; other text unchanged. */
export function currentModelRef(ref: string): string {
	const separator = ref.indexOf("/");
	return separator < 0 ? ref : `${currentProvider(ref.slice(0, separator))}${ref.slice(separator)}`;
}
