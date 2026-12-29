import { scanEditorialText, type EditorialFinding } from "@shared/lib/editorial-style";
import type { RenderedTelegramMessage } from "../../telegram/digest/digest-message";
import type { renderDigestTweet } from "../../lib/twitter-digest-text";

export interface DigestWrapperEditorialFinding {
  ruleId: string;
  field: "twitter" | "telegram";
  excerpt: string;
  originalSeverity: "hard" | "advisory";
}

const WRAPPER_FINDING_LIMIT = 8;
const WRAPPER_EXCERPT_LIMIT = 120;

function maskRange(value: string, start: number, end: number): string {
  if (start < 0 || end <= start) return value;
  return `${value.slice(0, start)}${" ".repeat(end - start)}${value.slice(end)}`;
}

function hardFindings(
  findings: readonly EditorialFinding[],
  field: "twitter" | "telegram",
): DigestWrapperEditorialFinding[] {
  return findings
    .filter((finding) => finding.severity === "hard")
    .slice(0, WRAPPER_FINDING_LIMIT)
    .map((finding) => ({
      ruleId: finding.ruleId,
      field,
      excerpt: finding.excerpt.slice(0, WRAPPER_EXCERPT_LIMIT),
      originalSeverity: finding.severity,
    }));
}

export function scanTwitterDigestWrapper(tweet: ReturnType<typeof renderDigestTweet>): DigestWrapperEditorialFinding[] {
  return hardFindings(
    scanEditorialText(tweet.text.slice(tweet.modelEnd), { register: "delivery-wrapper", field: "twitter" }),
    "twitter",
  );
}

export function scanTelegramDigestWrapper(
  message: RenderedTelegramMessage,
  caption?: string,
): DigestWrapperEditorialFinding[] {
  const { html, modelSpans, cemeterySpan } = message;
  let wrapper = html;
  for (const { start, end } of modelSpans) wrapper = maskRange(wrapper, start, end);
  if (cemeterySpan) wrapper = maskRange(wrapper, cemeterySpan.start, cemeterySpan.end);
  if (caption) wrapper += `\n\n${caption}`;
  const findings = scanEditorialText(wrapper, { register: "delivery-wrapper", field: "telegram" });
  if (cemeterySpan) {
    findings.push(...scanEditorialText(html.slice(cemeterySpan.start, cemeterySpan.end), {
      register: "delivery-wrapper",
      field: "telegram",
      exemptions: ["literal-cemetery"],
    }));
  }
  return hardFindings(findings, "telegram");
}
