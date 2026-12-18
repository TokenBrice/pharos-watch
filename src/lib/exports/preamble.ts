/**
 * Deterministic source-data "as-of" header prepended to every CSV/NDJSON/Markdown
 * export so a saved file can be cited and replayed against a known methodology
 * version. See docs/exports.md#export-contract.
 */
export interface ExportPreamble {
  /** Short endpoint label, e.g. "stablecoins", "report-cards". */
  endpoint: string;
  /** ISO 8601 UTC timestamp (e.g. `2026-05-16T12:00:00.000Z`). */
  asOfISO: string;
  /** Optional response-assessment clock anchoring the exported source observations. */
  sourceAssessedISO?: string;
  /** Full canonical page URL the export was triggered from. */
  sourceUrl: string;
  /** Methodology label, e.g. "safety-score v7.25". */
  methodologyLabel: string;
  /** Participating upstream generations; null explicitly preserves unknown source time. */
  sourceGenerations?: Record<string, string | null>;
}

const SITE_LABEL = "Pharos pharos.watch";

function preambleLine(p: ExportPreamble): string {
  const sourceAssessed = p.sourceAssessedISO ? ` | Source assessed: ${p.sourceAssessedISO}` : "";
  const generations = p.sourceGenerations
    ? ` | Sources: ${Object.entries(p.sourceGenerations).map(([source, generation]) => `${source}=${generation ?? "unknown"}`).join("; ")}`
    : "";
  return `${SITE_LABEL} | Endpoint: ${p.endpoint} | As of: ${p.asOfISO}${sourceAssessed} | URL: ${p.sourceUrl} | Methodology: ${p.methodologyLabel}${generations}`;
}

/** CSV preamble: a single `# `-prefixed comment line; paste-into-Excel safe. */
export function formatPreambleCsv(p: ExportPreamble): string {
  return `# ${preambleLine(p)}`;
}

/** NDJSON preamble: one `{"_meta": ...}` row consumers can skip. */
export function formatPreambleNdjson(p: ExportPreamble): string {
  return JSON.stringify({
    _meta: {
      endpoint: p.endpoint,
      asOfISO: p.asOfISO,
      sourceAssessedISO: p.sourceAssessedISO,
      sourceUrl: p.sourceUrl,
      methodologyLabel: p.methodologyLabel,
      ...(p.sourceGenerations ? { sourceGenerations: p.sourceGenerations } : {}),
    },
  });
}

/** Markdown preamble: one `> ` blockquote line above the table. */
export function formatPreambleMarkdown(p: ExportPreamble): string {
  return `> ${preambleLine(p)}`;
}
