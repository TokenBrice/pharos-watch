export interface CurationExpiryHorizon {
  date: string;
  startSec: number;
}

export interface CurationExpiryDiagnostic {
  family: string;
  assetId: string | null;
  scope: string;
  message: string;
}

export interface CurationExpiryReportSummary {
  status: "complete" | "partial";
  diagnostics: CurationExpiryDiagnostic[];
  reserveRows: readonly unknown[];
  upcoming: readonly unknown[];
  lapsed: readonly unknown[];
}

export interface ParsedCurationReplay {
  pipeline: {
    fixedInput: {
      clockSec: number;
    };
  };
}

export const ReplaySchema: {
  parse(input: unknown): ParsedCurationReplay;
};

export function parseCurationExpiryHorizon(date: string): CurationExpiryHorizon | null;
export function defaultCurationExpirySources(): unknown;
export function buildCurationExpiryReport(
  replay: ParsedCurationReplay,
  lookaheadDays: number,
  sources?: unknown,
  extractedAtSec?: number,
  horizon?: CurationExpiryHorizon | null,
): CurationExpiryReportSummary;
export function renderCurationExpiryReport(
  report: CurationExpiryReportSummary,
  options?: { byWeek?: boolean },
): string;
