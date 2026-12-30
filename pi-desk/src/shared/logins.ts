export type ProviderAuthType = "oauth" | "api_key";
/** A provider Pi can sign into, and its login on this computer if there is one. */
export interface LoginProvider {
	id: string; name: string; types: ProviderAuthType[]; subscription?: boolean;
	signedIn?: { type: ProviderAuthType; identity?: string };
}
export interface SignIn {
	id: string; provider: string; type: ProviderAuthType; created: string;
	state: "starting" | "waiting" | "completed" | "failed" | "cancelled";
	message?: string; error?: string;
	/** A provider's notice that stays shown for the rest of the sign-in, such as the terms its plan follows. */
	notice?: string;
	links?: { label: string; url: string }[];
	device?: { code: string; expires?: number };
	prompt?: { id: string; kind: "select" | "text" | "manual_code" | "secret"; message: string; placeholder?: string; options?: { id: string; label: string; description?: string }[] };
}
/** A stored sign-in that its provider refuses, though it may state a later expiry: since when, and what the provider said. */
export interface RefusedSignIn { provider: string; name: string; at: number; error: string }
export interface LoginsSnapshot { providers: LoginProvider[]; signIns: SignIn[] }
