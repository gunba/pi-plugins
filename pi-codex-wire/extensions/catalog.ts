import { object, type JsonObject } from "./diagnostics.ts";
import { createHash } from "node:crypto";
import type { Identity } from "./identity.ts";
import { recordCodexCapacity } from "../../pi-context-window/config.ts";
import { recordAudioInput } from "./audio.ts";
import { recordPersistent } from "./persistent.ts";
import { nativeCodexIntro } from "./prompt.ts";

const fields = ["slug", "use_responses_lite", "supports_reasoning_summaries", "supports_reasoning_summary_parameter",
  "default_reasoning_summary", "default_reasoning_level", "supported_reasoning_levels", "support_verbosity", "default_verbosity",
  "multi_agent_reasoning_effort", "supports_image_detail_original", "service_tiers", "default_service_tier", "input_modalities"];

/** Codex 0.159.1 models-manager/src/{manager,model_info}.rs.
 * Metadata lookup is not an entitlement check and never changes the model ID.
 */
export function resolveModelMetadata(id: string, entries: JsonObject[]): JsonObject {
  const longestPrefix = (name: string) => {
    let best: JsonObject | undefined;
    for (const candidate of entries) {
      const slug = candidate.slug;
      if (typeof slug === "string" && name.startsWith(slug) &&
        (!best || slug.length > (best.slug as string).length)) best = candidate;
    }
    return best;
  };
  const namespaced = /^[a-zA-Z0-9_-]+\/([^/]*)$/.exec(id);
  const match = longestPrefix(id) ?? (namespaced ? longestPrefix(namespaced[1]) : undefined);
  if (match) return { ...structuredClone(match), slug: id, used_fallback_model_metadata: false };
  return {
    slug: id, used_fallback_model_metadata: true,
    default_reasoning_level: null, supported_reasoning_levels: [],
    supports_reasoning_summary_parameter: true, default_reasoning_summary: "auto",
    support_verbosity: false, default_verbosity: null,
    supports_image_detail_original: false,
    service_tiers: [], default_service_tier: null, use_responses_lite: false,
  };
}

/** The Codex model catalog answered with an HTTP error. */
export class CatalogUnavailable extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Codex model catalog unavailable (HTTP ${status}); no inference was sent`);
    this.status = status;
  }
}

/** Retain capabilities and the native introduction, not the full model instructions. */
export class Catalog {
  private readonly snapshots = new Map<string, JsonObject[]>();
  private readonly identity: Identity;
  constructor(identity: Identity) { this.identity = Object.freeze({ ...identity }); }

  async model(id: string, responsesUrl: string, original: Headers, signal?: AbortSignal,
    fetcher: typeof fetch = globalThis.fetch): Promise<JsonObject> {
    signal?.throwIfAborted();
    const url = new URL(responsesUrl);
    url.pathname = url.pathname.replace(/\/responses$/, "/models");
    url.search = `?client_version=${this.identity.version}`;
    const key = createHash("sha256").update(JSON.stringify([url.href,
      original.get("chatgpt-account-id"), original.get("authorization")])).digest("hex");
    let entries = this.snapshots.get(key);
    if (!entries) {
      const headers = new Headers();
      for (const name of ["authorization", "chatgpt-account-id"]) {
        const value = original.get(name); if (value) headers.set(name, value);
      }
      headers.set("originator", this.identity.originator); headers.set("user-agent", this.identity.userAgent);
      headers.set("version", this.identity.version);
      const timeout = AbortSignal.timeout(15_000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await fetcher(url, { headers, signal: requestSignal });
      if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new CatalogUnavailable(response.status); }
      const payload = object(await response.json());
      requestSignal.throwIfAborted();
      if (!Array.isArray(payload.models)) throw new Error("Invalid Codex model catalog; no inference was sent");
      const fetched = payload.models.map(value => {
        const model = object(value);
        if (typeof model.slug !== "string" || !model.slug) throw new Error("Invalid Codex model catalog; no inference was sent");
        // Context settings cap each model's budget at the most Codex accepts.
        recordCodexCapacity(model.slug, model.max_context_window);
        recordAudioInput(model.slug, model.input_modalities);
        recordPersistent(model.slug, model.supported_reasoning_levels, model.model_messages);
        return { ...Object.fromEntries(fields.filter(key => key in model).map(key => [key, model[key]])),
          codex_intro: nativeCodexIntro(model) };
      });
      // Concurrent requests have independent cancellation. First successful completion
      // freezes this credential/endpoint scope; another scope can never overwrite it.
      entries = this.snapshots.get(key) ?? fetched;
      this.snapshots.set(key, entries);
      if (this.snapshots.size > 16) this.snapshots.delete(this.snapshots.keys().next().value!);
    }
    return resolveModelMetadata(id, entries);
  }
}
