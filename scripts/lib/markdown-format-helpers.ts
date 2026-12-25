import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { PHAROS_EDITORIAL_LICENSE_URL } from "../../src/lib/stablecoin-detail-json-ld";

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SITE = "https://pharos.watch";

export interface MarkdownRoute {
  /** Route path beginning and ending with slash, e.g. `/stablecoin/usdt-tether/`. */
  path: string;
  /** Fully rendered markdown body including YAML front matter. */
  body: string;
}

/**
 * Front-matter `robots` value for a twin whose HTML route is `noindex, follow`;
 * `functions/_middleware.ts` echoes it as `X-Robots-Tag` on negotiated Markdown.
 */
export const NOINDEX_FOLLOW = "noindex, follow";

export function robotsFrontMatter(indexable: boolean): string {
  return indexable ? "" : NOINDEX_FOLLOW;
}

export function frontMatterBlock(attrs: Record<string, string>): string {
  return (
    "---\n" +
    Object.entries(attrs)
      .filter(([, value]) => value.length > 0)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join("\n") +
    "\n---\n\n"
  );
}

/** Root-relative links and images outside fenced code blocks resolve against the canonical origin. */
export function absolutizeMarkdownLinks(markdown: string): string {
  let inFence = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line.replace(/\]\((<?)\/(?!\/)/g, `]($1${SITE}/`);
    })
    .join("\n");
}

export type MarkdownSourceLink = { label: string; url: string };

/** Keep a quoted source label on one line and inside its link text. */
export function escapeMarkdownLinkLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Angle-delimited destinations keep parentheses and fragments intact; the two
 * characters that would close or confuse that delimiter are percent-encoded.
 */
export function safeMarkdownDestination(url: string): string {
  return url.replaceAll("<", "%3C").replaceAll(">", "%3E");
}

export function renderMarkdownLink(link: MarkdownSourceLink): string {
  return `- [${escapeMarkdownLinkLabel(link.label)}](<${safeMarkdownDestination(link.url)}>)`;
}

export function absoluteUrl(path: string): string {
  return path.startsWith("http") ? path : `${SITE}${path}`;
}

export function mdLink(label: string, path: string): string {
  return `[${escapeMarkdownLinkLabel(label)}](<${safeMarkdownDestination(absoluteUrl(path))}>)`;
}

export function tableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\s+/g, " ").trim();
}

export function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [
    `| ${headers.map(tableCell).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(tableCell).join(" | ")} |`),
  ].join("\n");
}

export function familyFrontMatter(attrs: { title: string; path: string; description: string; urn: string } & Record<string, string>): string {
  const { title, path, description, urn, ...rest } = attrs;
  return frontMatterBlock({
    title,
    canonical: absoluteUrl(path),
    description,
    license: PHAROS_EDITORIAL_LICENSE_URL,
    urn,
    ...rest,
  }).trimEnd();
}

export function finishMarkdown(parts: readonly (string | null | undefined | false)[]): string {
  return `${parts.filter(Boolean).join("\n\n")}\n`;
}

export function coinLink(coin: Pick<StablecoinMeta, "id" | "name" | "symbol">): string {
  return mdLink(`${coin.name} (${coin.symbol})`, buildStablecoinUrl(coin.id));
}

export const STATIC_CONTEXT_NOTE =
  "This Markdown twin carries the build-time registry and editorial content of the page. Live supply, prices, peg deviation and liquidity are not included; open the HTML page or the [API](https://pharos.watch/api/) for current data.";
