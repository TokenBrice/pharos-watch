const RPC_RATE_LIMIT_PATTERN = /rate[ -]?limit|too many requests|quota|throttl|requests? per (?:second|minute)|compute units?/i;
const RPC_BATCH_NOT_EXECUTED_PATTERN = /\bbatch (?:did |was |has )?not (?:been )?execut|\bbatch (?:was )?(?:aborted|rejected)/i;
const RPC_CONNECTION_TIMEOUT_PATTERN = /\b(?:connection|connect|upstream|gateway|proxy|dial|socket|tls|network|handshake)\b.*\btimed? ?out\b|\btimed? ?out\b.*\b(?:connecting|dialing|upstream|gateway|socket)\b/i;

const BLOCK_RANGE_LIMIT_PATTERNS: readonly RegExp[] = [
  /blocks? (?:range|span) (?:is )?(?:too (?:large|wide|big)|exceed|limit|over|above)/i,
  /(?:max(?:imum)?|exceeds?|over|above) (?:allowed )?blocks? (?:range|span)/i,
  /range (?:of \d+ blocks?|(?:is )?too (?:large|wide|big)|exceed|limit)/i,
  /\d+[- ]blocks? (?:limit|range|max)/i,
  /(?:more|greater) than \d+ blocks/i,
  /exceeds? max(?:imum)? blocks?/i,
];

const RESULT_SIZE_OR_TIMEOUT_PATTERNS: readonly RegExp[] = [
  /too many (?:logs|results|events)/i,
  /(?:more|greater) than \d+ (?:logs|results|events)/i,
  /exceeds? max(?:imum)? (?:results?|logs?|events?)/i,
  /max(?:imum)? (?:results?|logs?|events?) exceeded/i,
  /(?:log|result|response|payload)s? (?:set |size |count )?(?:is )?(?:too large|too big|exceed|limit)/i,
  /(?:query|execution|request|rpc|logs?) (?:timeout|timed out)/i,
  /log limit/i,
];

export type SplittableLogErrorKind = "block-range" | "result-size";

export interface LogRangeErrorSignal {
  status?: number;
  code?: number | null;
  message?: string | null;
  transientHttpError?: boolean;
}

/**
 * Classifies explicit eth_getLogs rejections that can be resolved by subdividing
 * the query: `"block-range"` must split the block span first; `"result-size"`
 * (log-count, payload size, or query timeout) can split addresses first on
 * multi-address queries. HTTP 408/429/5xx, transport/connection faults, rate
 * limits and batch non-execution return null so callers fail over instead.
 */
export function classifySplittableLogError(signal: LogRangeErrorSignal): SplittableLogErrorKind | null {
  if (signal.transientHttpError) return null;
  const status = signal.status;
  if (status != null && (status === 408 || status === 429 || status >= 500)) return null;
  const message = signal.message ?? "";
  if (
    RPC_RATE_LIMIT_PATTERN.test(message)
    || RPC_BATCH_NOT_EXECUTED_PATTERN.test(message)
    || RPC_CONNECTION_TIMEOUT_PATTERN.test(message)
  ) return null;
  if (BLOCK_RANGE_LIMIT_PATTERNS.some((pattern) => pattern.test(message))) return "block-range";
  if (RESULT_SIZE_OR_TIMEOUT_PATTERNS.some((pattern) => pattern.test(message))) return "result-size";
  return null;
}

export function isSplittableLogRangeError(signal: LogRangeErrorSignal): boolean {
  return classifySplittableLogError(signal) !== null;
}
