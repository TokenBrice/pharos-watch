import { logWorkerEventArgs } from "../../../lib/structured-log";
import { DigestResponseSchema } from "../../../lib/schemas";
import { toErrorMessage } from "@shared/lib/error-utils";
import { normalizeStringArray } from "./digest-intelligence-utils";
import { WORKER_TRACKED_STABLECOINS } from "@shared/lib/stablecoins/worker-runtime-registry";
import {
  EDITORIAL_STYLE_HASH,
  EDITORIAL_STYLE_VERSION,
  scanEditorialText,
  type EditorialFinding,
} from "@shared/lib/editorial-style";
import {
  DEFAULT_DIGEST_STYLE_GATE_MODE,
  type DigestStyleGateMode,
} from "../../../lib/digest-style-gate";

export const TRACKED_SYMBOLS_UPPER = new Set(
  (WORKER_TRACKED_STABLECOINS ?? []).map((coin) => coin.symbol.toUpperCase()),
);

export interface ParsedDigestResponse {
  digestTitle: string;
  digestText: string;
  digestExtended: string;
  digestMeta: string | null;
  strippedDashCount: number;
  /**
   * Captured from model-owned fields before trimming or legacy punctuation
   * repair. Optional keeps hand-built validation fixtures source-compatible.
   */
  editorialFindings?: readonly EditorialFinding[];
  usedRawTextFallback: boolean;
}

export interface DigestModelResponseParseOptions {
  register?: "daily" | "weekly";
  styleGateMode?: DigestStyleGateMode;
  metaFactory?: (options: {
    parsedMeta: Record<string, unknown> | null;
    usedRawTextFallback: boolean;
  }) => Record<string, unknown> | null;
}

// Legacy shadow-mode repair. Enforce mode preserves the original copy so hard
// findings retry or block rather than being silently rewritten.
function stripForbiddenDashes(value: string): string {
  return value.replace(/[\u2012-\u2015]/g, ",");
}

function stripRepeatedTitlePrefix(title: string, text: string): string {
  if (!title) return text;
  if (!text.toLowerCase().startsWith(title.toLowerCase())) return text;
  const remainder = text.slice(title.length);
  // Never slice through a decimal or alphanumeric continuation (e.g. "A7A5 tops $1" vs "A7A5 tops $1.01").
  if (remainder.length > 0 && /^(?:[A-Za-z0-9%$]|\.\d)/.test(remainder)) {
    return text;
  }
  const stripped = remainder.replace(/^[\s\n:;,.-]+/, "").trim();
  return stripped || text;
}

export const ALLOWED_LEADS = [
  "psi-streak",
  "psi-regime",
  "psi-band-change",
  "psi-divergence",
  "depeg",
  "resolved-depeg",
  "chronic-depeg",
  "dews-band-change",
  "dews-alert-breadth",
  "dews-warning",
  "ftq",
  "mint-burn",
  "gauge-flip",
  "gauge-divergence",
  "supply-reversal",
  "supply-acceleration",
  "supply-deceleration",
  "chain-migration",
  "grade-transition",
  "blacklist-contrast",
  "reserve-event",
  "yield-anomaly",
  "liquidity-shift",
  "macro-observation",
  "market-structure",
  "issuer-concentration",
  "regime-divergence",
  "other",
] as const;

export const ALLOWED_TONES = [
  "bemused",
  "clinical",
  "urgent",
  "dry",
  "analytical",
  "calm",
  "skeptical",
  "sardonic",
  "observant",
  "forensic",
  "resigned",
  "other",
] as const;

function normalizeToken(value: unknown, allowed: readonly string[]): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (!normalized) return undefined;
  return allowed.includes(normalized) ? normalized : "other";
}

function normalizeCoins(value: unknown): string[] | undefined {
  const cleaned = normalizeStringArray(value, 4)
    ?.map((coin) => coin.toUpperCase().replace(/^\$/, ""))
    .filter((coin) =>
      /^[A-Z0-9]{2,16}$/.test(coin)
      || (coin.length === 1 && (TRACKED_SYMBOLS_UPPER.has(coin) || coin === "U" || coin === "M")),
    );
  return cleaned && cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}

function normalizeParsedMeta(meta: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!meta) return null;
  const out: Record<string, unknown> = {};
  const leadSignalId = typeof meta.leadSignalId === "string" ? meta.leadSignalId.trim() : "";
  if (leadSignalId) out.leadSignalId = leadSignalId;
  const lead = normalizeToken(meta.lead, ALLOWED_LEADS);
  if (lead) out.lead = lead;
  const tone = normalizeToken(meta.tone, ALLOWED_TONES);
  if (tone) out.tone = tone;
  const coins = normalizeCoins(meta.coins);
  if (coins) out.coins = coins;
  const usedCandidateIds = normalizeStringArray(meta.usedCandidateIds, 6);
  if (usedCandidateIds) out.usedCandidateIds = usedCandidateIds;
  const suppressedCandidateIds = normalizeStringArray(meta.suppressedCandidateIds, 6);
  if (suppressedCandidateIds) out.suppressedCandidateIds = suppressedCandidateIds;
  return Object.keys(out).length > 0 ? out : null;
}

export function extractDigestJson(rawText: string): unknown {
  const jsonText = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();

  try {
    return JSON.parse(jsonText);
  } catch {
    const braceStart = jsonText.indexOf("{");
    if (braceStart === -1) {
      return null;
    }

    try {
      return JSON.parse(jsonText.slice(braceStart));
    } catch {
      const lastBrace = jsonText.lastIndexOf("}");
      if (lastBrace > braceStart) {
        try {
          return JSON.parse(jsonText.slice(braceStart, lastBrace + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

export function parseDigestModelResponse(
  rawText: string,
  options: DigestModelResponseParseOptions = {},
): ParsedDigestResponse {
  const parsedJson = extractDigestJson(rawText);
  const register = options.register ?? "daily";
  const styleGateMode = options.styleGateMode ?? DEFAULT_DIGEST_STYLE_GATE_MODE;

  let digestTitle: string;
  let digestText: string;
  let digestExtended: string;
  let usedRawTextFallback = false;
  let parsedMeta: Record<string, unknown> | null = null;
  let editorialFindings: EditorialFinding[] = [];

  try {
    if (!parsedJson) {
      throw new Error("no valid JSON found");
    }
    const parsed = DigestResponseSchema.parse(parsedJson);
    // Scan the exact model-owned strings before trimming or any legacy repair.
    editorialFindings = [
      ...scanEditorialText(parsed.title, { register, field: "title" }),
      ...scanEditorialText(parsed.text, { register, field: "text" }),
      ...scanEditorialText(parsed.extended, { register, field: "extended" }),
    ];
    digestTitle = parsed.title.trim();
    digestText = parsed.text.trim();
    digestExtended = parsed.extended.trim();
    if (!digestText) {
      throw new Error("empty text field");
    }
    parsedMeta = normalizeParsedMeta(parsed.meta ? parsed.meta as Record<string, unknown> : null);
  } catch (err) {
    logWorkerEventArgs("handler", "warn", `[daily-digest] Failed to parse digest model response, using raw text fallback: ${toErrorMessage(err)}`);
    digestTitle = "";
    digestText = rawText.trim();
    digestExtended = "";
    editorialFindings = scanEditorialText(digestText, { register, field: "text" });
    usedRawTextFallback = true;
  }

  const resolvedMeta = options.metaFactory
    ? options.metaFactory({ parsedMeta, usedRawTextFallback })
    : parsedMeta;
  const digestMeta = JSON.stringify({
    ...(resolvedMeta ?? {}),
    editorialStyleVersion: EDITORIAL_STYLE_VERSION,
    editorialStyleHash: EDITORIAL_STYLE_HASH,
    styleGateMode,
  });

  const strippedDashCount = styleGateMode === "shadow"
    ? [digestTitle, digestText, digestExtended].join("").match(/[\u2012-\u2015]/g)?.length ?? 0
    : 0;
  if (styleGateMode === "shadow") {
    digestTitle = stripForbiddenDashes(digestTitle);
    digestText = stripForbiddenDashes(digestText);
    digestExtended = stripForbiddenDashes(digestExtended);
  }
  digestText = stripRepeatedTitlePrefix(digestTitle, digestText);

  return {
    digestTitle,
    digestText,
    digestExtended,
    digestMeta,
    strippedDashCount,
    editorialFindings,
    usedRawTextFallback,
  };
}
