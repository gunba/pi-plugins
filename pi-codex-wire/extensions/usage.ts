import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { computeSessionStats, SESSION_USAGE_CHANGED, type SessionStats } from "../../pi-session-usage/index.ts";
import { ALLOWANCE_EVENT } from "./allowance.ts";
import { getPresentation, type Presentation, type UiDetails } from "../../pi-ui/index.ts";

type HeaderMap = Record<string, unknown>;
type JsonRecord = Record<string, unknown>;
export type UsageWindow = {
  label: string;
  windowMinutes?: number;
  usedPercent?: number;
  resetAtMs?: number;
  resetAfterSeconds?: number;
};
export type UsageSource = "codex" | "claude" | "gemini" | "antigravity";
type UsageSnapshot = {
  source: UsageSource;
  updatedAtMs: number;
  planType?: string;
  activeLimit?: string;
  primary?: UsageWindow;
  secondary?: UsageWindow;
  /** Each model's share of the allowance used so far, in percent (Gemini). */
  shares?: { model: string; percent: number }[];
};
type UsageSnapshots = Partial<Record<UsageSource, UsageSnapshot>>;

type SessionStatsCache = {
  manager: unknown;
  entryCount: number;
  stats: SessionStats;
};

const STATUS_KEY = "codex-usage";
const DISABLE_STATUS_ENV = "PI_CODEX_USAGE_STATUS";
const SOURCE_LABELS: Record<UsageSource, string> = { codex: "Codex", claude: "Claude", gemini: "Gemini", antigravity: "Antigravity" };
const USAGE_SOURCES: readonly UsageSource[] = ["codex", "claude", "gemini", "antigravity"];
/**
 * Google's readout of the Google AI Ultra plan's monthly allowance for third-party apps, which Google asks eligible apps
 * (Pi among them) to show. No response header carries it, so it is fetched after Gemini turns.
 */
const GEMINI_USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";
/** A conversation fetches the Gemini readout at most this often, and not when another did so more recently. */
const GEMINI_POLL_MS = 60_000;
/**
 * Gemini through Antigravity's server (antigravity-acp) draws on Antigravity's own allowance, separate from the plan's
 * allowance for third-party apps. The provider (pi-antigravity-acp-provider) answers `{ reply }` on this channel with it.
 */
const ANTIGRAVITY_QUOTA_REQUEST = "antigravity-acp:quota:request";
/**
 * Antigravity reports its quota only when asked, and each answer starts a separate Antigravity server: about 4 s on
 * Linux, and 10 to 27 s on Windows, where Defender scans the 140 MB the server unpacks each time. A computer asks after
 * a reply at most this often, and its conversations share the answer through the snapshot file.
 */
const ANTIGRAVITY_QUOTA_INTERVAL_MS = (process.platform === "win32" ? 15 : 5) * 60_000;

// Factories can share this module across reloads. Never share captured contexts,
// timers or per-session preferences between extension instances.
type UsageState = {
  directory: string;
  snapshotFiles: Partial<Record<UsageSource, string>>;
  snapshots: UsageSnapshots;
  events: ExtensionAPI["events"];
  context?: ExtensionContext;
  enabled: boolean;
  timer?: ReturnType<typeof setInterval>;
  statsCache?: SessionStatsCache;
  disposed: boolean;
  presentation?: Presentation;
  /** When this conversation last fetched the Gemini readout, and the fetch under way. */
  geminiPolledAt?: number;
  geminiFetch?: AbortController;
  antigravityAskedAt?: number;
  dispose(): void;
};
const statusOwners = new WeakMap<ExtensionAPI["events"], UsageState>();

function toHeaderRecord(headers: HeaderMap | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    out[key.toLowerCase()] = String(value);
  }
  return out;
}

function numberHeader(headers: Record<string, string>, key: string): number | undefined {
  const raw = headers[key];
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stringHeader(headers: Record<string, string>, key: string): string | undefined {
  const raw = headers[key];
  return raw && raw.trim() ? raw.trim() : undefined;
}

function parseResetAtValue(value: unknown): number | undefined {
  let raw = "";
  if (typeof value === "number") raw = String(value);
  else if (typeof value === "string") raw = value.trim();
  if (!raw) return undefined;

  const numeric = Number(raw);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0) return undefined;
    // Provider reset timestamps have appeared as epoch seconds and milliseconds.
    return numeric >= 1_000_000_000_000 ? numeric : numeric * 1000;
  }

  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function resetAtHeader(headers: Record<string, string>, key: string): number | undefined {
  return parseResetAtValue(headers[key]);
}

function recordValue(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function labelForWindow(minutes: number | undefined, fallback: string): string {
  if (minutes === 300) return "5h";
  if (minutes === 10_080) return "7d";
  if (minutes && minutes % 60 === 0 && minutes < 24 * 60) return `${minutes / 60}h`;
  if (minutes && minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}d`;
  return fallback;
}

// Wire converts transport observations to allowlisted x-codex-* counters.

function parseCodexWindow(headers: Record<string, string>, prefix: "primary" | "secondary", fallback: string, nowMs: number): UsageWindow | undefined {
  const windowMinutes = numberHeader(headers, `x-codex-${prefix}-window-minutes`);
  const usedPercent = numberHeader(headers, `x-codex-${prefix}-used-percent`);
  const resetAtMs = resetAtHeader(headers, `x-codex-${prefix}-reset-at`);
  const resetAfterSeconds = numberHeader(headers, `x-codex-${prefix}-reset-after-seconds`);

  if (usedPercent === undefined && resetAtMs === undefined && resetAfterSeconds === undefined) return undefined;

  return {
    label: labelForWindow(windowMinutes, fallback),
    windowMinutes,
    usedPercent: clampPercent(usedPercent),
    resetAtMs: resetAtMs ?? (resetAfterSeconds !== undefined ? nowMs + resetAfterSeconds * 1000 : undefined),
    resetAfterSeconds,
  };
}

function parseCodexUsageHeaders(headers: HeaderMap | undefined): UsageSnapshot | undefined {
  const h = toHeaderRecord(headers);
  const nowMs = Date.now();
  const primary = parseCodexWindow(h, "primary", "5h", nowMs);
  const secondary = parseCodexWindow(h, "secondary", "7d", nowMs);
  if (!primary && !secondary) return undefined;

  return {
    source: "codex",
    updatedAtMs: nowMs,
    planType: stringHeader(h, "x-codex-plan-type"),
    activeLimit: stringHeader(h, "x-codex-active-limit"),
    primary,
    secondary,
  };
}

function parseClaudeUsageHeaders(headers: HeaderMap | undefined): UsageSnapshot | undefined {
  const h = toHeaderRecord(headers);
  const window = (label: "5h" | "7d"): UsageWindow | undefined => {
    const utilization = numberHeader(h, `anthropic-ratelimit-unified-${label}-utilization`);
    const usedPercent = utilization !== undefined && utilization >= 0 ? clampPercent(utilization * 100) : undefined;
    const resetAtMs = resetAtHeader(h, `anthropic-ratelimit-unified-${label}-reset`);
    if (usedPercent === undefined && resetAtMs === undefined) return;
    return { label, windowMinutes: label === "5h" ? 300 : 10_080, usedPercent, resetAtMs };
  };
  const primary = window("5h"), secondary = window("7d");
  return primary || secondary ? { source: "claude", updatedAtMs: Date.now(), primary, secondary } : undefined;
}

/**
 * Google's usage readout: { remainingPercentage, resetTime, modelUsages: [{ modelId, usedPercentage }] }. Its JSON leaves
 * out zero values, so a readout without remainingPercentage has none left, and a model without usedPercentage has used none.
 */
export function parseGeminiUsage(body: unknown, nowMs = Date.now()): UsageSnapshot | undefined {
  const data = recordValue(body);
  if (!data) return undefined;
  const resetAtMs = parseResetAtValue(data.resetTime);
  const shares = (Array.isArray(data.modelUsages) ? data.modelUsages : []).flatMap(item => {
    const usage = recordValue(item), percent = usage?.usedPercentage ?? 0;
    return usage && typeof usage.modelId === "string" && usage.modelId && typeof percent === "number" && Number.isFinite(percent)
      ? [{ model: usage.modelId.slice(0, 100), percent: clampPercent(percent)! }] : [];
  }).sort((a, b) => b.percent - a.percent);
  // An omitted percentage is zero only in a readout that says something else.
  if (data.remainingPercentage === undefined && resetAtMs === undefined && !shares.length) return undefined;
  const remaining = data.remainingPercentage ?? 0;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  return { source: "gemini", updatedAtMs: nowMs, primary: { label: "Month", usedPercent: clampPercent(100 - remaining), ...(resetAtMs ? { resetAtMs } : {}) },
    ...(shares.length ? { shares } : {}) };
}

type AntigravityQuota = { at?: unknown; groups?: { displayName?: unknown; buckets?: { window?: unknown; remainingFraction?: unknown; resetTime?: unknown }[] }[] };

/** The Gemini models' 5-hour and weekly windows from Antigravity's quota. */
export function parseAntigravityQuota(quota: AntigravityQuota | undefined, nowMs = Date.now()): UsageSnapshot | undefined {
  const groups = Array.isArray(quota?.groups) ? quota.groups : [];
  const group = groups.find(group => /gemini/i.test(String(group?.displayName))) ?? groups[0];
  const window = (name: string, minutes: number): UsageWindow | undefined => {
    const bucket = Array.isArray(group?.buckets) ? group.buckets.find(bucket => bucket?.window === name) : undefined;
    if (typeof bucket?.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) return;
    const resetAtMs = typeof bucket.resetTime === "string" ? Date.parse(bucket.resetTime) : NaN;
    return { label: labelForWindow(minutes, name), windowMinutes: minutes, usedPercent: clampPercent((1 - bucket.remainingFraction) * 100),
      ...(Number.isFinite(resetAtMs) ? { resetAtMs } : {}) };
  };
  const primary = window("5h", 300), secondary = window("weekly", 10_080);
  const at = typeof quota?.at === "number" && Number.isFinite(quota.at) ? quota.at : nowMs;
  return primary || secondary ? { source: "antigravity", updatedAtMs: at, primary, secondary } : undefined;
}

export function parseUsageHeaders(headers: HeaderMap | undefined, source: UsageSource = "codex"): UsageSnapshot | undefined {
  return source === "claude" ? parseClaudeUsageHeaders(headers) : parseCodexUsageHeaders(headers);
}

function clampPercent(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function isUsageSource(value: unknown): value is UsageSource {
  return USAGE_SOURCES.includes(value as UsageSource);
}

function freshWindow(window: UsageWindow | undefined, nowMs: number): UsageWindow | undefined {
  if (!window) return undefined;
  return typeof window.resetAtMs === "number" && Number.isFinite(window.resetAtMs) && window.resetAtMs <= nowMs ? undefined : window;
}

function freshSnapshot(snapshot: UsageSnapshot, nowMs: number): UsageSnapshot | undefined {
  const primary = freshWindow(snapshot.primary, nowMs);
  const secondary = freshWindow(snapshot.secondary, nowMs);
  if (!primary && !secondary) return undefined;
  return primary === snapshot.primary && secondary === snapshot.secondary ? snapshot : { ...snapshot, primary, secondary };
}

function pruneExpiredSnapshots(state: UsageState, nowMs = Date.now(), persist = false): void {
  const changed: UsageSource[] = [];
  for (const source of USAGE_SOURCES) {
    const snapshot = state.snapshots[source];
    if (!snapshot) continue;
    const fresh = freshSnapshot(snapshot, nowMs);
    if (fresh) {
      if (fresh !== snapshot) {
        state.snapshots[source] = fresh;
        changed.push(source);
      }
    } else {
      delete state.snapshots[source];
      changed.push(source);
    }
  }
  if (changed.length && persist) persistSnapshots(state, changed);
}

function readPersistedSnapshots(snapshotFile: string): UsageSnapshots {
  try {
    const parsed = JSON.parse(readFileSync(snapshotFile, "utf8")) as JsonRecord;
    if (!parsed || typeof parsed !== "object") return {};
    const result: UsageSnapshots = {};
    for (const source of USAGE_SOURCES) {
      const candidate = parsed[source] as UsageSnapshot | undefined;
      if (candidate && isUsageSource(candidate.source) && candidate.source === source && typeof candidate.updatedAtMs === "number") {
        const fresh = freshSnapshot(candidate, Date.now());
        if (fresh) result[source] = fresh;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function persistSnapshots(state: UsageState, sources: readonly UsageSource[]): void {
  try {
    mkdirSync(state.directory, { recursive: true });
    for (const source of sources) {
      const file = state.snapshotFiles[source];
      // Conversations in other processes read these files; a reader must never see one half written.
      if (!file) continue;
      writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify({ [source]: state.snapshots[source] }, null, 2)}\n`, { mode: 0o600 });
      renameSync(`${file}.${process.pid}.tmp`, file);
    }
  } catch {
    // The footer should keep working even when the state directory is unwritable.
  }
}

const usageDirectory = () => process.env.PI_CODEX_USAGE_DIR || join(getAgentDir(), "codex-wire");
const snapshotFile = (directory: string, source: UsageSource) => join(directory, `${source === "codex" ? "usage" : `usage-${source}`}.json`);

/** The allowance windows of a source last recorded on this computer, by any conversation, that haven't reset yet. */
export function savedUsageWindows(source: UsageSource): UsageWindow[] {
  const snapshot = readPersistedSnapshots(snapshotFile(usageDirectory(), source))[source];
  return [snapshot?.primary, snapshot?.secondary].filter((window): window is UsageWindow => !!window);
}

function snapshotForSource(state: UsageState, source: UsageSource | undefined, nowMs = Date.now()): UsageSnapshot | undefined {
  pruneExpiredSnapshots(state, nowMs, true);
  return source ? state.snapshots[source] : undefined;
}

// API-key and gateway limits are not subscription allowance windows.
export function currentUsageSource(model: ExtensionContext["model"] | undefined, oauth = false): UsageSource | undefined {
  if (model?.api === "openai-codex-responses") return "codex";
  // The provider is the plan's sign-in; a Gemini API key is the "google" provider.
  if (model?.provider === "google-ai-ultra") return "gemini";
  if (oauth && model?.provider === "anthropic" && model.api === "anthropic-messages") {
    try { if (new URL(model.baseUrl).origin === "https://api.anthropic.com") return "claude"; } catch { /* No known subscription endpoint. */ }
  }
  // Signed in with Google through Antigravity's server.
  if (oauth && model?.provider === "antigravity-acp") return "antigravity";
}

function contextUsageSource(ctx: ExtensionContext): UsageSource | undefined {
  const model = ctx.model;
  return currentUsageSource(model, !!model && ["anthropic", "antigravity-acp"].includes(model.provider) && ctx.modelRegistry.isUsingOAuth(model));
}

/**
 * Asks the Antigravity provider for its quota, unless this computer has a recent answer or this process just asked
 * (`force` asks anyway). With `ask` false only a saved answer is shown.
 */
function requestAntigravityQuota(state: UsageState, ask = true, force = false): Promise<void> {
  const now = Date.now(), file = state.snapshotFiles.antigravity;
  if (state.disposed || !state.enabled || !file || !force && now - (state.antigravityAskedAt ?? 0) < ANTIGRAVITY_QUOTA_INTERVAL_MS) return Promise.resolve();
  const saved = readPersistedSnapshots(file).antigravity;
  if (!force && saved && now - saved.updatedAtMs < ANTIGRAVITY_QUOTA_INTERVAL_MS) {
    if (saved.updatedAtMs > (state.snapshots.antigravity?.updatedAtMs ?? 0)) { state.snapshots.antigravity = saved; refreshUsageStatus(state); }
    return Promise.resolve();
  }
  if (!ask) return Promise.resolve();
  state.antigravityAskedAt = now;
  // Settles with the provider's one answer; none comes when the provider isn't loaded.
  return new Promise(done => {
    let answered = false;
    state.events.emit(ANTIGRAVITY_QUOTA_REQUEST, { reply: (result: unknown) => {
      if (answered) return;
      answered = true;
      const answer = recordValue(result), snapshot = answer?.ok === true ? parseAntigravityQuota(recordValue(answer.quota) as AntigravityQuota) : undefined;
      if (snapshot && !state.disposed) recordSnapshot(snapshot, state);
      done();
    } });
    setTimeout(done, 60_000).unref?.();
  });
}

/** Brings the allowance of the conversation's own Gemini route up to date: the plan's readout, or Antigravity's quota. */
function updateGemini(ctx: ExtensionContext, state: UsageState, ask = true): void {
  const source = contextUsageSource(ctx);
  if (source === "gemini") void pollGemini(ctx, state);
  else if (source === "antigravity") void requestAntigravityQuota(state, ask);
}

function formatDurationUntil(targetMs: number | undefined, nowMs = Date.now()): string | undefined {
  if (targetMs === undefined) return undefined;
  const totalMinutes = Math.max(0, Math.ceil((targetMs - nowMs) / 60_000));
  if (totalMinutes === 0) return "now";
  const days = Math.floor(totalMinutes / 1_440);
  const hours = Math.floor((totalMinutes % 1_440) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function styleUsageWindow(window: UsageWindow | undefined, theme: ExtensionContext["ui"]["theme"], nowMs: number, relative = true): string | undefined {
  if (!window) return undefined;
  const remaining = window.usedPercent === undefined ? undefined : Math.max(0, 100 - window.usedPercent);
  // Dim by default; escalate only when the remaining budget is genuinely low.
  let pctColor: "dim" | "error" | "warning" = "dim";
  if (remaining !== undefined && remaining <= 10) pctColor = "error";
  else if (remaining !== undefined && remaining <= 25) pctColor = "warning";
  const head = theme.fg("dim", `${window.label}:`) + theme.fg(pctColor, `${remaining ?? "?"}%`);
  const reset = relative ? formatDurationUntil(window.resetAtMs, nowMs) : undefined;
  return reset ? `${head} ${theme.fg("dim", reset)}` : head;
}

function formatUsageStatus(state: UsageState, theme: ExtensionContext["ui"]["theme"], source: UsageSource | undefined, nowMs = Date.now(), relative = true): string | undefined {
  const snapshot = snapshotForSource(state, source, nowMs);
  if (!snapshot) return undefined;
  const windows = [styleUsageWindow(snapshot.primary, theme, nowMs, relative), styleUsageWindow(snapshot.secondary, theme, nowMs, relative)].filter(
    (part): part is string => Boolean(part),
  );
  if (windows.length === 0) return undefined;
  return `${theme.fg("dim", SOURCE_LABELS[snapshot.source])} ${windows.join(" ")}`;
}

function formatUsageDetails(state: UsageState, nowMs = Date.now()): string {
  pruneExpiredSnapshots(state, nowMs, true);
  const entries = USAGE_SOURCES.map((source) => state.snapshots[source])
    .filter((snapshot): snapshot is UsageSnapshot => Boolean(snapshot))
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  if (entries.length === 0) {
    return [
      "No subscription allowance snapshot yet.",
      "Allowance updates passively from Codex and Claude responses, from Google's readout after Gemini turns on the plan, and from Antigravity after its replies.",
    ].join("\n");
  }

  const lines: string[] = [];
  for (const snapshot of entries) {
    lines.push(`${SOURCE_LABELS[snapshot.source]} usage (${snapshot.source === "gemini" ? "Google's usage readout" : snapshot.source === "antigravity" ? "Antigravity's quota" : "passive response-header/event snapshot"})`);
    lines.push(`Updated: ${new Date(snapshot.updatedAtMs).toISOString()}`);
    if (snapshot.planType) lines.push(`Plan: ${snapshot.planType}`);
    if (snapshot.activeLimit) lines.push(`Active limit: ${snapshot.activeLimit}`);
    const shares = shareText(snapshot);
    if (shares) lines.push(shares);
    for (const window of [snapshot.primary, snapshot.secondary]) {
      if (!window) continue;
      const leftPercent = window.usedPercent === undefined ? "?" : String(100 - window.usedPercent);
      const reset = formatDurationUntil(window.resetAtMs, nowMs) || "unknown";
      const resetAt = window.resetAtMs ? new Date(window.resetAtMs).toISOString() : "unknown";
      lines.push(`${window.label}: ${leftPercent}% left; resets in ${reset} (${resetAt})`);
    }
    lines.push("");
  }
  for (const source of USAGE_SOURCES) if (state.snapshotFiles[source]) lines.push(`${SOURCE_LABELS[source]} state: ${state.snapshotFiles[source]}`);
  lines.push(`Network policy: Codex and Claude passive only; Gemini's readout is fetched at most once a minute, after Gemini turns; Antigravity is asked after a reply, at most every ${ANTIGRAVITY_QUOTA_INTERVAL_MS / 60_000} minutes.`);
  return lines.join("\n").trimEnd();
}

function formatMoney(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "$0";
  const abs = Math.abs(value);
  if (abs < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

function sessionEntries(ctx: ExtensionContext): { manager: unknown; entries: unknown[] } | undefined {
  const manager = ctx.sessionManager as unknown as { getEntries?: () => unknown[] };
  const entries = manager.getEntries?.();
  return entries ? { manager, entries } : undefined;
}

function cachedSessionStats(ctx: ExtensionContext, state: UsageState): SessionStats {
  const current = sessionEntries(ctx);
  if (!current) return computeSessionStats([]);
  const cache = state.statsCache;
  if (cache && cache.manager === current.manager && cache.entryCount === current.entries.length) return cache.stats;
  const stats = computeSessionStats(current.entries);
  state.statsCache = { manager: current.manager, entryCount: current.entries.length, stats };
  return stats;
}

function formatSessionCostDetails(ctx: ExtensionContext, state: UsageState): string {
  const stats = cachedSessionStats(ctx, state);
  const cachedInput = stats.totalCacheRead;
  const freshInput = stats.totalInput + stats.totalCacheWrite;
  const allInput = cachedInput + freshInput;
  if (allInput === 0 && stats.totalOutput === 0) return "No token usage recorded for this session yet.";

  const hitPercent = allInput > 0 ? Math.round((cachedInput / allInput) * 100) : 0;
  const model = ctx.model;
  const isSubscription = !!contextUsageSource(ctx);
  let modelLabel = "Model: unknown";
  if (model) {
    const provider = model.provider ? ` (${model.provider})` : "";
    const subscription = isSubscription ? " — subscription, $ is notional" : "";
    modelLabel = `Model: ${model.id}${provider}${subscription}`;
  }

  const row = (label: string, tokens: number, cost: number, extra = ""): string =>
    `${`${label}:`.padEnd(16)}${formatTokens(tokens).padStart(8)}  ${formatMoney(cost).padStart(9)}${extra}`;

  return [
    "Session tokens & cost (cumulative)",
    modelLabel,
    row("Input uncached", freshInput, stats.costInput + stats.costCacheWrite),
    row("Input cached", cachedInput, stats.costCacheRead, `  (${hitPercent}% of input)`),
    row("Output", stats.totalOutput, stats.costOutput),
    row("Total", allInput + stats.totalOutput, stats.totalCost),
  ].join("\n");
}

function updateUsageStatus(ctx: ExtensionContext, state: UsageState): void {
  if (state.disposed) return;
  const ui = ctx.ui;
  // Desk counts down to the reset itself, from the published reset time. Relative times would change the status and
  // view every minute, and each change sends the whole conversation to every connected browser.
  const status = state.enabled
    ? formatUsageStatus(state, ui.theme, contextUsageSource(ctx), Date.now(), !state.presentation)
    : undefined;
  ui.setStatus(STATUS_KEY, status);
  statusOwners.set(state.events, state);
  // Do not retain a stale ctx if any of its guarded getters or UI calls failed.
  if (state.disposed) return;
  state.context = ctx;
  publishUsage(ctx, state);
  if (status || state.presentation && snapshotForSource(state, contextUsageSource(ctx))) ensureTickTimer(state);
  else disposeTickTimer(state);
}

function publishUsage(ctx: ExtensionContext, state: UsageState): void {
  const remote = state.presentation;
  if (!remote || state.disposed) return;
  const stats = cachedSessionStats(ctx, state), source = contextUsageSource(ctx), allowance = snapshotForSource(state, source);
  const fresh = stats.totalInput + stats.totalCacheWrite, input = fresh + stats.totalCacheRead;
  const context = ctx.getContextUsage(), model = ctx.model;
  const data: UiDetails = {
    summary: "Cumulative recorded usage includes child charges once. Prices are estimates, not a subscription bill or remaining allowance.",
    fields: [
      { label: "Model", value: model ? `${model.provider}/${model.id}` : "Not selected" },
      { label: "Reasoning", value: ctx.thinkingLevel ?? "off" },
      { label: "Input uncached", value: `${formatTokens(fresh)} · ${formatMoney(stats.costInput + stats.costCacheWrite)}` },
      { label: "Input cached", value: `${formatTokens(stats.totalCacheRead)} · ${formatMoney(stats.costCacheRead)}${input ? ` · ${Math.round(stats.totalCacheRead / input * 100)}% of input` : ""}` },
      { label: "Output", value: `${formatTokens(stats.totalOutput)} · ${formatMoney(stats.costOutput)}` },
      { label: "Total", value: `${formatTokens(input + stats.totalOutput)} tokens · ${formatMoney(stats.totalCost)}` },
      { label: "Current context", value: `${context?.tokens == null ? "Not measured" : formatTokens(context.tokens)} / ${formatTokens(context?.contextWindow ?? model?.contextWindow ?? 0)}` },
      ...(allowance ? [{ label: "Allowance observed", value: new Date(allowance.updatedAtMs).toISOString() },
        ...(allowance.planType ? [{ label: "Plan", value: allowance.planType }] : []),
        ...(allowance.activeLimit ? [{ label: "Active limit", value: allowance.activeLimit }] : [])] : []),
    ],
    items: [allowance?.primary, allowance?.secondary].flatMap((window, index) => {
      if (!window) return [];
      const remaining = window.usedPercent === undefined ? undefined : 100 - window.usedPercent;
      return [{ id: `window-${index}`, title: `${window.label} ${SOURCE_LABELS[allowance!.source]} allowance`,
        subtitle: remaining === undefined ? "Remaining amount unknown" : `${remaining}% remaining`,
        body: [window.resetAtMs ? `Resets ${new Date(window.resetAtMs).toISOString()}` : "Reset time unknown", shareText(allowance!)].filter(Boolean).join(". "),
        ...(remaining === undefined ? {} : { meter: { value: remaining, max: 100, label: `${window.label} allowance remaining` } }) }];
    }),
  };
  if (!allowance) data.items = [{ id: "no-snapshot", title: source ? `No current ${SOURCE_LABELS[source]} allowance snapshot` : "Subscription allowance unavailable",
    body: source === "gemini" ? "Google's readout of the plan's monthly allowance is fetched after Gemini turns, at most once a minute."
      : source === "antigravity" ? `Antigravity's allowance is asked of its server after a reply, at most every ${ANTIGRAVITY_QUOTA_INTERVAL_MS / 60_000} minutes.`
      : source ? `Allowance arrives with normal ${SOURCE_LABELS[source]} responses. No polling or extra provider request is made.`
      : "Remaining subscription allowance is not provided by this integration for the selected model. Token and cost totals above are recorded usage, not a balance." }];
  remote.publish("pi-usage", { kind: "details", surface: "settings", title: "Usage & allowance", data,
    badges: state.enabled && source ? [allowance?.primary, allowance?.secondary].flatMap(window => {
      if (!window || window.usedPercent === undefined) return [];
      return [{
        label: window.label === "7d" ? "Weekly" : window.label === "Month" ? "Monthly" : window.label,
        value: `${100 - window.usedPercent}% left`,
        meter: { value: 100 - window.usedPercent, max: 100, ...(window.resetAtMs ? { resetsAt: window.resetAtMs } : {}) },
        description: `Reported ${SOURCE_LABELS[source]} allowance${allowance ? ` · ${new Date(allowance.updatedAtMs).toLocaleString()}` : ""}${window.resetAtMs ? ` · resets ${new Date(window.resetAtMs).toLocaleString()}` : " · reset time unknown"}${allowance?.shares ? `\n${shareText(allowance)}` : ""}`,
      }];
    }) : [],
    actions: [{ id: "refresh", label: "Refresh view" }, { id: "status", label: state.enabled ? "Hide status" : "Show status" }] }, {
    refresh: () => {
      updateUsageStatus(ctx, state);
      return contextUsageSource(ctx) === "antigravity" ? requestAntigravityQuota(state, true, true) : pollGemini(ctx, state, true);
    },
    status: () => { state.enabled = !state.enabled; updateUsageStatus(ctx, state); },
  });
}

function shareText(snapshot: UsageSnapshot): string | undefined {
  return snapshot.shares?.length ? `Share of use so far: ${snapshot.shares.map(share => `${share.model} ${share.percent}%`).join(", ")}` : undefined;
}

/**
 * Fetch Google's Gemini allowance readout with the conversation's own sign-in, unless this computer has a reading under a
 * minute old. A failure keeps the last reading; the gauge is informational.
 */
async function pollGemini(ctx: ExtensionContext, state: UsageState, force = false): Promise<void> {
  const model = ctx.model, file = state.snapshotFiles.gemini;
  if (state.disposed || !state.enabled || state.geminiFetch || !model || !file || contextUsageSource(ctx) !== "gemini") return;
  const now = Date.now();
  if (!force && now - (state.geminiPolledAt ?? 0) < GEMINI_POLL_MS) return;
  const saved = readPersistedSnapshots(file).gemini;
  if (!force && saved && now - saved.updatedAtMs < GEMINI_POLL_MS) {
    if (saved.updatedAtMs > (state.snapshots.gemini?.updatedAtMs ?? 0)) { state.snapshots.gemini = saved; refreshUsageStatus(state); }
    return;
  }
  const stop = state.geminiFetch = new AbortController();
  state.geminiPolledAt = now;
  try {
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok || state.disposed) return;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(auth.headers ?? {})) if (value !== null) headers[name] = value;
    if (auth.apiKey && !Object.keys(headers).some(name => name.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${auth.apiKey}`;
    const response = await fetch(GEMINI_USAGE_URL, { headers, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]) });
    if (!response.ok) { await response.body?.cancel(); return; }
    const snapshot = parseGeminiUsage(await response.json());
    if (snapshot && !state.disposed) recordSnapshot(snapshot, state);
  } catch {
    // Offline, signed out or a changed readout: the gauge keeps its last reading.
  } finally {
    if (state.geminiFetch === stop) state.geminiFetch = undefined;
  }
}

function refreshUsageStatus(state: UsageState): void {
  if (state.disposed || !state.context) return;
  try {
    updateUsageStatus(state.context, state);
  } catch (error) {
    // SDK invalidation/disposal need not emit shutdown. An optional footer
    // must stop, rather than throw an uncaught exception from a timer/socket.
    state.dispose();
    if (!(error instanceof Error && error.message.includes("extension ctx is stale"))) {
      console.warn("Codex usage footer disabled after a status update failed:", error);
    }
  }
}

function ensureTickTimer(state: UsageState): void {
  if (state.timer || state.disposed) return;
  state.timer = setInterval(() => refreshUsageStatus(state), 30_000);
  state.timer.unref?.();
}

function disposeTickTimer(state: UsageState): void {
  if (!state.timer) return;
  clearInterval(state.timer);
  state.timer = undefined;
}

function recordSnapshot(snapshot: UsageSnapshot, state: UsageState): void {
  if (state.disposed) return;
  const previous = state.snapshots[snapshot.source];
  state.snapshots[snapshot.source] = {
    ...snapshot,
    planType: snapshot.planType ?? previous?.planType,
    activeLimit: snapshot.activeLimit ?? previous?.activeLimit,
  };
  pruneExpiredSnapshots(state, Date.now());
  persistSnapshots(state, [snapshot.source]);
  refreshUsageStatus(state);
}

export default function codexUsage(pi: ExtensionAPI): void {
  const directory = usageDirectory();
  const state: UsageState = {
    directory,
    snapshotFiles: {},
    snapshots: {},
    events: pi.events,
    enabled: !/^(0|false|off|no|disabled)$/i.test(process.env[DISABLE_STATUS_ENV] || ""),
    disposed: false,
    dispose,
  };
  const unsubscribeWire = pi.events.on(ALLOWANCE_EVENT, data => {
    if (state.disposed) return;
    const snapshot = parseUsageHeaders(recordValue(data));
    if (snapshot) recordSnapshot(snapshot, state);
  });
  const unsubscribeUsage = pi.events.on(SESSION_USAGE_CHANGED, () => refreshUsageStatus(state));
  // Allowances belong to Pi's one login per provider.
  const loadSnapshots = () => {
    for (const source of USAGE_SOURCES) {
      if (state.snapshotFiles[source]) continue;
      const file = snapshotFile(directory, source);
      state.snapshotFiles[source] = file;
      const snapshot = readPersistedSnapshots(file)[source];
      if (snapshot) state.snapshots[source] = snapshot;
    }
  };

  function dispose(): void {
    if (state.disposed) return;
    state.disposed = true;
    disposeTickTimer(state);
    state.geminiFetch?.abort();
    state.context = undefined;
    state.statsCache = undefined;
    const presentation = state.presentation;
    state.presentation = undefined;
    if (statusOwners.get(pi.events) === state) statusOwners.delete(pi.events);
    unsubscribeWire();
    unsubscribeUsage();
    presentation?.publish("pi-usage", undefined);
  }

  pi.on("session_start", (_event, ctx) => {
    if (state.disposed) return;
    loadSnapshots();
    state.presentation = ctx.mode === "rpc" ? getPresentation(pi) : undefined;
    updateUsageStatus(ctx, state);
    updateGemini(ctx, state, false);
  });

  pi.on("before_provider_request", (_event, ctx) => {
    if (state.disposed) return;
    updateUsageStatus(ctx, state);
  });

  pi.on("after_provider_response", async (event, ctx) => {
    const model = ctx.model;
    if (state.disposed || !model || currentUsageSource(model, true) !== "claude") return;
    const snapshot = parseUsageHeaders(event.headers, "claude");
    // Desk and terminal Pi sign in from other processes, and a running conversation keeps the login type it last read
    // while its requests already use the new login. Subscription windows on a response while that record says API key,
    // or a successful response without them while it says subscription, mean the record is out of date.
    if (event.status >= 200 && event.status < 300 && !!snapshot !== ctx.modelRegistry.isUsingOAuth(model)) {
      await ctx.modelRegistry.refresh({ providers: [model.provider], allowNetwork: false });
      if (state.disposed) return;
      updateUsageStatus(ctx, state);
    }
    if (snapshot && contextUsageSource(ctx) === "claude") recordSnapshot(snapshot, state);
  });

  pi.on("model_select", (_event, ctx) => {
    updateUsageStatus(ctx, state);
    // Each Antigravity answer starts a server. On Windows a start takes several cores for up to half a minute, so the
    // question waits until a turn has settled rather than delay the conversation's own first server.
    updateGemini(ctx, state, process.platform !== "win32");
  });
  pi.on("agent_settled", (_event, ctx) => {
    updateUsageStatus(ctx, state);
    updateGemini(ctx, state);
  });
  pi.on("turn_end", (_event, ctx) => {
    updateUsageStatus(ctx, state);
    // By the end of the first model call the conversation's own Antigravity server is running, so a long first turn
    // needn't wait until it settles for the gauges.
    updateGemini(ctx, state);
  });
  pi.on("session_tree", (_event, ctx) => updateUsageStatus(ctx, state));
  pi.on("session_compact", (_event, ctx) => updateUsageStatus(ctx, state));

  pi.on("session_shutdown", (_event, ctx) => {
    if (state.disposed) return;
    const ownsStatus = statusOwners.get(pi.events) === state;
    // Release resources before touching UI: a stale/failed UI cannot skip cleanup.
    dispose();
    if (ownsStatus) ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.registerCommand("pi-usage", {
    description: "Show recorded usage, subscription allowance and reset times",
    handler: async (args, ctx) => {
      if (state.disposed) return;
      const command = args.trim().toLowerCase();
      if (command === "off") {
        state.enabled = false;
        updateUsageStatus(ctx, state);
        ctx.ui.notify("Usage status disabled for this session", "info");
        return;
      }
      if (command === "on") {
        state.enabled = true;
        updateUsageStatus(ctx, state);
        ctx.ui.notify("Usage status enabled", "info");
        return;
      }

      if (state.presentation) {
        updateUsageStatus(ctx, state);
        state.presentation.open("pi-usage");
        return;
      }
      ctx.ui.notify(
        [
          formatSessionCostDetails(ctx, state),
          "",
          formatUsageDetails(state),
          "",
          "Commands: /pi-usage | /pi-usage on | /pi-usage off",
          `Disable on startup: ${DISABLE_STATUS_ENV}=off`,
        ].join("\n"),
        "info",
      );
    },
  });
}
