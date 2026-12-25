import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { RESOLVE_MAX_CONTRACTS } from "@shared/lib/api-endpoints/queries";
import { escapeCsvField } from "@shared/lib/csv";
import {
  CLIENT_ACTIVE_STABLECOINS,
  CLIENT_TRACKED_META_BY_ID,
} from "@shared/lib/stablecoins/client-registry";
import { buildApiUrl } from "@/lib/api-url";
import { triggerFileDownload } from "@/lib/exports/download";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import type { PortfolioComplianceReadiness } from "./compliance-readiness";
import type { PortfolioEntityConcentrationSummary } from "./entity-exposure";
import type { PortfolioExitYieldSummary } from "./exit-yield-overlay";
import { parseUsdInput } from "./format";
import type { PortfolioLoanCollateralSummary } from "./loan-collateral";

export interface ParsedImportLine {
  lineNumber: number;
  rawInput: string;
  identifier: string;
  amountUsd: number | null;
  parseError?: string | null;
}

export interface ResolvedImportItem {
  lineNumber: number;
  rawInput: string;
  identifier: string;
  amountUsd: number | null;
  status: "matched" | "unresolved";
  coinId: string | null;
  symbol: string | null;
  source: "local-id" | "local-symbol" | "api-resolve" | null;
  reason: string | null;
}

const CHAIN_ADDRESS_PATTERN = /^[a-z0-9][a-z0-9._-]*:[A-Za-z0-9._:-]+$/;
const EVM_OR_SOL_ADDRESS_PATTERN = /^(?:0x[a-fA-F0-9]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

const ACTIVE_BY_SYMBOL: ReadonlyMap<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const coin of CLIENT_ACTIVE_STABLECOINS) {
    const key = coin.symbol.toLowerCase();
    const list = map.get(key) ?? [];
    list.push(coin.id);
    map.set(key, list);
  }
  return map;
})();

const ACTIVE_ID_SET: ReadonlySet<string> = new Set(CLIENT_ACTIVE_STABLECOINS.map((coin) => coin.id));

function parseCsvOrTsvLine(rawLine: string): { fields: string[] } | { error: string } {
  let delimiter = ",";
  let inQuotes = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (ch === '"') {
      if (inQuotes && rawLine[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "\t" && !inQuotes) {
      delimiter = "\t";
      break;
    }
  }

  const fields: string[] = [];
  let i = 0;
  const len = rawLine.length;

  while (i <= len) {
    while (i < len && rawLine[i] === " ") i += 1;

    if (i < len && rawLine[i] === '"') {
      i += 1;
      let value = "";
      let closed = false;
      while (i < len) {
        const ch = rawLine[i];
        if (ch === '"') {
          if (rawLine[i + 1] === '"') {
            value += '"';
            i += 2;
          } else {
            closed = true;
            i += 1;
            break;
          }
        } else {
          value += ch;
          i += 1;
        }
      }
      if (!closed) return { error: "Unclosed quote in CSV row" };
      while (i < len && rawLine[i] === " ") i += 1;
      if (i < len && rawLine[i] !== delimiter) {
        return { error: "Unexpected characters after closing quote" };
      }
      fields.push(value.trim());
      if (i === len) break;
      i += 1;
    } else {
      let value = "";
      while (i < len && rawLine[i] !== delimiter) {
        if (rawLine[i] === '"') {
          return { error: "Unexpected quote inside unquoted CSV field" };
        }
        value += rawLine[i];
        i += 1;
      }
      fields.push(value.trim());
      if (i === len) break;
      i += 1;
    }
  }

  return { fields };
}

function parseImportAmount(raw: string | undefined): number | null {
  if (raw === undefined) return 0;
  const trimmed = raw.trim();
  if (trimmed === "") return 0;
  return parseUsdInput(trimmed);
}

/**
 * Parse pasted CSV or TSV holdings:
 * `ticker/id/chain:address,amountUsd` (quoted fields supported; header rows skipped automatically).
 * Invalid/negative amounts or rows with extra unquoted columns stay unresolved (`amountUsd: null`).
 */
export function parsePortfolioImportText(rawText: string): ParsedImportLine[] {
  const lines = rawText.split(/\r?\n/);
  const parsed: ParsedImportLine[] = [];

  lines.forEach((rawLine, index) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) return;

    const tokenized = parseCsvOrTsvLine(trimmed);
    if ("error" in tokenized) {
      parsed.push({
        lineNumber: index + 1,
        rawInput: trimmed,
        identifier: trimmed.split(/[,\t]/)[0]?.trim().replace(/^["']|["']$/g, "") || trimmed,
        amountUsd: null,
        parseError: tokenized.error,
      });
      return;
    }

    const { fields } = tokenized;
    const identifier = fields[0] ?? "";
    if (!identifier) return;

    // Skip common CSV headers like `asset,amount` or `symbol,amount_usd`
    if (
      index === 0 &&
      fields.length <= 2 &&
      /^(?:coin|coinid|id|symbol|ticker|asset|contract|address)$/i.test(identifier)
    ) {
      return;
    }

    if (fields.length > 2) {
      parsed.push({
        lineNumber: index + 1,
        rawInput: trimmed,
        identifier,
        amountUsd: null,
        parseError: "Expected 1 or 2 columns; wrap amounts containing commas in quotes",
      });
      return;
    }

    const amountUsd = parseImportAmount(fields[1]);
    parsed.push({
      lineNumber: index + 1,
      rawInput: trimmed,
      identifier,
      amountUsd,
      parseError: amountUsd === null ? "Invalid or negative USD amount" : null,
    });
  });

  return parsed;
}

interface ResolveCoinSummary {
  id: string;
  symbol: string;
}

function isResolveCoinSummary(value: unknown): value is ResolveCoinSummary {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { symbol?: unknown }).symbol === "string"
  );
}

function parseResolveBatchPayload(
  raw: unknown,
): { results: { matched: boolean; reason: string | null; coin: ResolveCoinSummary | null }[] } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as { mode?: unknown; results?: unknown };
  if (obj.mode !== "batch" || !Array.isArray(obj.results)) return null;
  const results: { matched: boolean; reason: string | null; coin: ResolveCoinSummary | null }[] = [];
  for (const item of obj.results) {
    if (typeof item !== "object" || item === null) return null;
    const row = item as { matched?: unknown; reason?: unknown; coin?: unknown };
    if (typeof row.matched !== "boolean") return null;
    const coin = row.coin === null ? null : isResolveCoinSummary(row.coin) ? row.coin : null;
    if (row.coin !== null && coin === null) return null;
    const reason = typeof row.reason === "string" ? row.reason : null;
    results.push({ matched: row.matched, reason, coin });
  }
  return { results };
}

function parseResolveAddressPayload(
  raw: unknown,
): { ambiguousCoin: boolean; matches: { coin: ResolveCoinSummary }[] } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as { mode?: unknown; ambiguousCoin?: unknown; matches?: unknown };
  if (obj.mode !== "address" || typeof obj.ambiguousCoin !== "boolean" || !Array.isArray(obj.matches)) {
    return null;
  }
  const matches: { coin: ResolveCoinSummary }[] = [];
  for (const item of obj.matches) {
    if (typeof item !== "object" || item === null) return null;
    const coin = (item as { coin?: unknown }).coin;
    if (!isResolveCoinSummary(coin)) return null;
    matches.push({ coin });
  }
  return { ambiguousCoin: obj.ambiguousCoin, matches };
}

export async function resolvePortfolioImportLines(
  lines: readonly ParsedImportLine[],
  fetchImpl: typeof fetch = fetch,
): Promise<ResolvedImportItem[]> {
  const results: (ResolvedImportItem | null)[] = Array.from({ length: lines.length }, () => null);
  const contractBatchIndices: number[] = [];
  const bareAddressIndices: number[] = [];

  lines.forEach((line, idx) => {
    if (line.parseError || line.amountUsd === null) {
      results[idx] = {
        ...line,
        status: "unresolved",
        coinId: null,
        symbol: null,
        source: null,
        reason: line.parseError ?? "Invalid or negative USD amount",
      };
      return;
    }

    const lower = line.identifier.toLowerCase();

    // 1. Exact canonical coin ID
    if (ACTIVE_ID_SET.has(lower)) {
      const meta = CLIENT_TRACKED_META_BY_ID.get(lower)!;
      results[idx] = {
        ...line,
        status: "matched",
        coinId: meta.id,
        symbol: meta.symbol,
        source: "local-id",
        reason: null,
      };
      return;
    }

    // 2. Unambiguous active ticker symbol
    const symbolMatches = ACTIVE_BY_SYMBOL.get(lower);
    if (symbolMatches && symbolMatches.length === 1) {
      const coinId = symbolMatches[0]!;
      const meta = CLIENT_TRACKED_META_BY_ID.get(coinId)!;
      results[idx] = {
        ...line,
        status: "matched",
        coinId,
        symbol: meta.symbol,
        source: "local-symbol",
        reason: null,
      };
      return;
    }
    if (symbolMatches && symbolMatches.length > 1) {
      results[idx] = {
        ...line,
        status: "unresolved",
        coinId: null,
        symbol: null,
        source: null,
        reason: `Ambiguous symbol (${symbolMatches.slice(0, 3).join(", ")}); specify canonical ID or chain:address`,
      };
      return;
    }

    // 3. chain:address tuple -> batch /api/resolve?contracts=...
    if (CHAIN_ADDRESS_PATTERN.test(line.identifier)) {
      contractBatchIndices.push(idx);
      return;
    }

    // 4. Bare EVM/Solana contract address -> /api/resolve?address=...
    if (EVM_OR_SOL_ADDRESS_PATTERN.test(line.identifier)) {
      bareAddressIndices.push(idx);
      return;
    }

    results[idx] = {
      ...line,
      status: "unresolved",
      coinId: null,
      symbol: null,
      source: null,
      reason: "Unrecognized coin ID, ticker, or contract address",
    };
  });

  // Resolve chain:address batches via GET /api/resolve?contracts=...
  for (let offset = 0; offset < contractBatchIndices.length; offset += RESOLVE_MAX_CONTRACTS) {
    const slice = contractBatchIndices.slice(offset, offset + RESOLVE_MAX_CONTRACTS);
    const contracts = slice.map((idx) => lines[idx]!.identifier).join(",");
    try {
      const url = buildApiUrl(API_PATHS.resolve({ contracts }));
      const response = await fetchImpl(url, { headers: { Accept: "application/json" } });
      if (!response.ok) {
        for (const idx of slice) {
          results[idx] = {
            ...lines[idx]!,
            status: "unresolved",
            coinId: null,
            symbol: null,
            source: null,
            reason: `Resolve API HTTP ${response.status}`,
          };
        }
        continue;
      }
      const batchData = parseResolveBatchPayload(await response.json());
      if (!batchData) {
        for (const idx of slice) {
          results[idx] = {
            ...lines[idx]!,
            status: "unresolved",
            coinId: null,
            symbol: null,
            source: null,
            reason: "Unexpected resolve API payload",
          };
        }
        continue;
      }
      slice.forEach((idx, pos) => {
        const item = batchData.results[pos];
        if (item?.matched && item.coin && ACTIVE_ID_SET.has(item.coin.id)) {
          results[idx] = {
            ...lines[idx]!,
            status: "matched",
            coinId: item.coin.id,
            symbol: item.coin.symbol,
            source: "api-resolve",
            reason: null,
          };
        } else {
          results[idx] = {
            ...lines[idx]!,
            status: "unresolved",
            coinId: null,
            symbol: null,
            source: null,
            reason: item?.matched
              ? `Resolved coin ${item.coin?.id ?? ""} is not active in Portfolio`
              : (item?.reason ?? "deployment-not-found"),
          };
        }
      });
    } catch {
      for (const idx of slice) {
        results[idx] = {
          ...lines[idx]!,
          status: "unresolved",
          coinId: null,
          symbol: null,
          source: null,
          reason: "Network error contacting /api/resolve",
        };
      }
    }
  }

  // Resolve bare addresses via GET /api/resolve?address=... (bounded to 12)
  for (const idx of bareAddressIndices.slice(0, 12)) {
    const line = lines[idx]!;
    try {
      const url = buildApiUrl(API_PATHS.resolve({ address: line.identifier }));
      const response = await fetchImpl(url, { headers: { Accept: "application/json" } });
      if (!response.ok) {
        results[idx] = {
          ...line,
          status: "unresolved",
          coinId: null,
          symbol: null,
          source: null,
          reason: response.status === 404 ? "Address not found in Pharos contract registry" : `Resolve API HTTP ${response.status}`,
        };
        continue;
      }
      const addressData = parseResolveAddressPayload(await response.json());
      if (!addressData) {
        results[idx] = {
          ...line,
          status: "unresolved",
          coinId: null,
          symbol: null,
          source: null,
          reason: "Unexpected resolve API payload",
        };
        continue;
      }
      if (addressData.ambiguousCoin) {
        results[idx] = {
          ...line,
          status: "unresolved",
          coinId: null,
          symbol: null,
          source: null,
          reason: "Address matches multiple coins; prefix with chain:address",
        };
        continue;
      }
      const match = addressData.matches[0];
      if (match && ACTIVE_ID_SET.has(match.coin.id)) {
        results[idx] = {
          ...line,
          status: "matched",
          coinId: match.coin.id,
          symbol: match.coin.symbol,
          source: "api-resolve",
          reason: null,
        };
      } else {
        results[idx] = {
          ...line,
          status: "unresolved",
          coinId: null,
          symbol: null,
          source: null,
          reason: "Resolved coin is not active in Portfolio",
        };
      }
    } catch {
      results[idx] = {
        ...line,
        status: "unresolved",
        coinId: null,
        symbol: null,
        source: null,
        reason: "Network error contacting /api/resolve",
      };
    }
  }

  for (const idx of bareAddressIndices.slice(12)) {
    results[idx] = {
      ...lines[idx]!,
      status: "unresolved",
      coinId: null,
      symbol: null,
      source: null,
      reason: "Too many bare addresses; use chain:address format for batch lookup",
    };
  }

  return results.map(
    (entry, idx) =>
      entry ?? {
        ...lines[idx]!,
        status: "unresolved",
        coinId: null,
        symbol: null,
        source: null,
        reason: "Unresolved",
      },
  );
}

export interface PortfolioRiskPackInput {
  holdings: readonly PortfolioHolding[];
  totalUsd: number;
  safetyAggregateScore: number | null;
  safetyCardsById: ReadonlyMap<string, { grade: string | null; score: number | null }>;
  compliance: PortfolioComplianceReadiness | null;
  entityConcentration: PortfolioEntityConcentrationSummary | null;
  loanCollateral: PortfolioLoanCollateralSummary | null;
  exitYield: PortfolioExitYieldSummary | null;
  sourceClocks: Readonly<Record<string, string | null>>;
}

function buildPortfolioRiskPackJson(input: PortfolioRiskPackInput): string {
  const payload = {
    schema: "pharos-portfolio-risk-pack-v2",
    disclaimers: [
      "Unavailable or unmeasured metrics remain null, never coerced to zero (ADR-28).",
      "Corporate group rollups are informational only; legal entities remain ring-fenced.",
      input.loanCollateral?.disclaimer ??
        "Borrow-market collateral exposure is informational and excluded from Safety Score backing weights and Dependency Map edges.",
    ],
    sourceGenerations: input.sourceClocks,
    portfolio: {
      totalEnteredUsd: input.totalUsd,
      weightedSafetyAggregateScore: input.safetyAggregateScore,
      holdings: input.holdings.map((holding) => {
        const meta = CLIENT_TRACKED_META_BY_ID.get(holding.coinId);
        const card = input.safetyCardsById.get(holding.coinId);
        const exitRow = input.exitYield?.rows.find((row) => row.coinId === holding.coinId);
        const borrowRow = input.loanCollateral?.rows.find((row) => row.coinId === holding.coinId);
        return {
          coinId: holding.coinId,
          symbol: meta?.symbol ?? holding.coinId,
          amountUsd: holding.amount,
          weightPct: input.totalUsd > 0 ? Number(((holding.amount / input.totalUsd) * 100).toFixed(2)) : null,
          safetyGrade: card?.grade ?? null,
          safetyScore: card?.score ?? null,
          immediateRedemptionCapacityUsd: exitRow?.immediateCapacityUsd ?? null,
          dexLiquidityScore: exitRow?.dexLiquidityScore ?? null,
          apy30d: exitRow?.apy30d ?? null,
          pysScore: exitRow?.pysScore ?? null,
          nonScoringBorrowProtocols: borrowRow?.protocolIds ?? [],
        };
      }),
    },
    complianceReadiness: input.compliance,
    ringFencedDirectCustodians: input.entityConcentration?.legalEntities ?? [],
    informationalCorporateGroups: input.entityConcentration?.corporateGroups ?? [],
    unmeasuredCustodyUnavailableUsd: input.entityConcentration?.unavailableUsd ?? null,
    sharedOracleFeeds:
      input.entityConcentration?.sharedOracleFeeds.map((row) => ({
        feedKey: row.feed.feedKey,
        heldCoinIds: row.heldCoinIds,
        heldUsd: row.heldUsd,
      })) ?? [],
    infraRails: input.entityConcentration?.infraRails ?? [],
    nonScoringBorrowCollateral: input.loanCollateral,
  };
  return JSON.stringify(payload, null, 2);
}

function buildPortfolioRiskPackCsv(input: PortfolioRiskPackInput): string {
  const headers = [
    "coin_id",
    "symbol",
    "amount_usd",
    "weight_pct",
    "safety_grade",
    "safety_score",
    "direct_custodian_entities",
    "shared_infra_rails",
    "non_scoring_borrow_protocols",
    "immediate_redemption_capacity_usd",
    "dex_liquidity_score",
    "apy_30d",
    "pys_score",
  ];
  const rows = input.holdings.map((holding) => {
    const meta = CLIENT_TRACKED_META_BY_ID.get(holding.coinId);
    const card = input.safetyCardsById.get(holding.coinId);
    const exitRow = input.exitYield?.rows.find((row) => row.coinId === holding.coinId);
    const borrowRow = input.loanCollateral?.rows.find((row) => row.coinId === holding.coinId);
    const custodians = (input.entityConcentration?.legalEntities ?? [])
      .filter((entity) => entity.coinIds.includes(holding.coinId))
      .map((entity) => entity.displayName)
      .join("; ");
    const infra = (input.entityConcentration?.infraRails ?? [])
      .filter((rail) => rail.heldCoinIds.includes(holding.coinId))
      .map((rail) => rail.displayName)
      .join("; ");
    const weight =
      input.totalUsd > 0 ? ((holding.amount / input.totalUsd) * 100).toFixed(2) : "";
    return [
      holding.coinId,
      meta?.symbol ?? holding.coinId,
      String(holding.amount),
      weight,
      card?.grade ?? "",
      card?.score ?? "",
      custodians,
      infra,
      borrowRow ? borrowRow.protocolIds.join("; ") : "",
      exitRow?.immediateCapacityUsd ?? "",
      exitRow?.dexLiquidityScore ?? "",
      exitRow?.apy30d ?? "",
      exitRow?.pysScore ?? "",
    ]
      .map((cell) => escapeCsvField(cell === null || cell === undefined ? "" : String(cell)))
      .join(",");
  });
  return [headers.join(","), ...rows].join("\n") + "\n";
}

export function downloadPortfolioRiskPack(
  format: "csv" | "json",
  input: PortfolioRiskPackInput,
): void {
  if (format === "json") {
    triggerFileDownload(
      [buildPortfolioRiskPackJson(input)],
      "application/json;charset=utf-8",
      "pharos-portfolio-risk-pack.json",
    );
    return;
  }
  triggerFileDownload(
    [buildPortfolioRiskPackCsv(input)],
    "text/csv;charset=utf-8",
    "pharos-portfolio-risk-pack.csv",
  );
}
