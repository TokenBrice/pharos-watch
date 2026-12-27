/**
 * Reader copy for digest data notes and degraded inputs. Stored rows keep the
 * `code: detail` strings, which stay available as diagnostics in the API.
 */
const NOTE_CODE = /^[a-z0-9]+-[a-z0-9-]+$/;

const NOTE_COPY: Record<string, (detail: string) => string | null> = {
  "supply-7d-baseline-partial": (detail) => {
    const counts = /^(\d+) of (\d+) /.exec(detail);
    return counts && `The 7-day supply change covers ${counts[1]} of ${counts[2]} core coins.`;
  },
  "psi-daily-snapshot-fallback": () =>
    "The stability index comes from its daily snapshot because the latest 30-minute sample is missing or stale.",
  "mint-burn-window-unavailable": () => "The exact time window of the mint and burn gauge is not available.",
  "mint-burn-gauge-valuation-partial-band-stable": (detail) => {
    const count = /^(\d+) /.exec(detail)?.[1];
    return count == null ? null
      : `The mint and burn gauge leaves out ${count} coin${count === "1" ? "" : "s"} because the US dollar valuation of their flows is incomplete. Its band would be the same with them.`;
  },
};

/** One stored note as a reader sentence. Unknown codes lose the code and keep their detail. */
export function formatDigestDataNote(note: string): string {
  const [code = "", ...rest] = note.trim().split(":");
  if (!NOTE_CODE.test(code)) return note;
  const detail = rest.join(":").trim();
  const text = NOTE_COPY[code]?.(detail) ?? (detail || code.replaceAll("-", " "));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** First matching prefix wins, so list specific families first. */
const DEGRADED_INPUT_LABELS: readonly (readonly [prefix: string, label: string])[] = [
  ["mint-burn-ftq", "flight to quality"],
  ["mint-burn", "mint and burn flows"],
  ["blacklist", "blacklist events"],
  ["dews", "stress scores"],
  ["psi", "stability index"],
  ["yield", "yields"],
  ["liquidity", "DEX liquidity"],
  ["dex", "DEX liquidity"],
  ["grade", "Safety Scores"],
  ["safety", "Safety Scores"],
  ["report-card", "Safety Scores"],
  ["redemption", "redemption routes"],
  ["resolved-depeg", "resolved depegs"],
  ["depeg", "depegs"],
  ["supply", "supply history"],
  ["stablecoins", "market data"],
];

/** Degraded input codes as distinct reader labels, in stored order. */
export function formatDegradedInputs(codes: readonly string[]): string[] {
  return [...new Set(codes.map((code) => {
    const missingMonday = /^weekly-daily-edition-missing:(\d{4}-\d{2}-\d{2})$/.exec(code);
    if (missingMonday) return `Monday daily edition unavailable (${missingMonday[1]})`;
    return DEGRADED_INPUT_LABELS.find(([prefix]) => code.startsWith(prefix))?.[1] ?? code.replace(/[-:_]+/g, " ");
  }))];
}
