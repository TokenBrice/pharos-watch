/**
 * Shared UTF-8 byte-budgeting and line-truncation helpers for GitHub issue
 * bodies (curation expiry sweep #945 and maintenance candidates #1302).
 *
 * Kept dependency-free (Node builtins only) so lightweight workflow jobs using
 * `bootstrap-only` can import it without pulling Worker or V9 modules.
 */

export const ISSUE_BODY_BUDGET_BYTES = 60_000;
export const TRUNCATION_MARKER =
  "\n... output truncated to fit the 60,000-byte issue body budget; download the full artifact ...\n";

/** Truncate a UTF-8 buffer to at most `maxBytes` without splitting a multibyte codepoint. */
export function sliceUtf8Safe(bytes: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0);
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // If we landed on a multi-byte lead byte whose sequence extends past maxBytes, drop it too.
  if (end > 0) {
    const lead = bytes[end - 1];
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end - 1 + seqLen > maxBytes) {
      end -= 1;
    }
  }
  return bytes.subarray(0, end);
}

export function truncateLines(text: string, maxLines: number, notice?: string): string {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  const head = lines.slice(0, maxLines);
  if (notice) head.push(notice);
  return head.join("\n");
}

export function tailLines(text: string, maxLines: number): string {
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  return lines.slice(-maxLines).join("\n");
}

/**
 * Cap a Markdown issue body + preserved `footer` to at most `limit` UTF-8 bytes,
 * closing any open triple-backtick code fence before appending the truncation
 * marker and footer.
 */
export function capMarkdownWithFooterToBudget(
  rawBody: string,
  footer: string,
  limit = ISSUE_BODY_BUDGET_BYTES,
): string {
  const bodyBytes = Buffer.from(rawBody, "utf8");
  const footerBytes = Buffer.from(footer, "utf8");
  if (bodyBytes.length + footerBytes.length <= limit) {
    return `${rawBody}${footer}`;
  }
  const markerBytes = Buffer.from(TRUNCATION_MARKER, "utf8");
  const closingFenceBytes = Buffer.from("\n```", "utf8");
  let cut = sliceUtf8Safe(bodyBytes, limit - closingFenceBytes.length - markerBytes.length - footerBytes.length);
  const fenceCount = cut.toString("utf8").split(/\r?\n/).filter((line) => line.startsWith("```")).length;
  if (fenceCount % 2 === 1) {
    cut = Buffer.concat([cut, closingFenceBytes]);
  }
  const finalBytes = Buffer.concat([cut, markerBytes, footerBytes]);
  if (finalBytes.length > limit) {
    throw new Error(`Issue body exceeded ${limit}-byte budget (${finalBytes.length} bytes)`);
  }
  return finalBytes.toString("utf8");
}

export function capIssueBodyToBudget(rawBody: string, runUrl: string, limit = ISSUE_BODY_BUDGET_BYTES): string {
  return capMarkdownWithFooterToBudget(rawBody, `\nRun: ${runUrl}\n`, limit);
}
