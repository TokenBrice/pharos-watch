import { createRssRoute, toRfc822, type RssItem } from "@/lib/rss";
import { parseDigestParagraph, splitDigestParagraphs } from "@/lib/digest";
import { DIGEST_CORRECTIONS, DIGEST_ENTRIES, isStaticDigestEdition, resolveDigestHref } from "@/lib/digest-registry";
import { SITE_ORIGIN as SITE_URL } from "@shared/lib/runtime-origins";
import type { DigestContentEntry } from "@shared/types/digest";

export const dynamic = "force-static";
export const revalidate = false;

const FEED_PATH = "/feed/digest.xml";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderDigestDescriptionHtml(entry: DigestContentEntry): string {
  const blocks: string[] = [];
  const correction = DIGEST_CORRECTIONS.get(entry.date);
  if (correction) {
    blocks.push(`<p><strong>Correction (${escapeHtml(correction.date)}):</strong> ${escapeHtml(correction.text)}</p>`);
  }

  const body = entry.extended.trim() || entry.text.trim();
  const paragraphs = splitDigestParagraphs(body);
  for (const paragraph of paragraphs) {
    const { headerText, bodyText } = parseDigestParagraph(paragraph);
    const header = headerText ? `<strong>${escapeHtml(headerText)}.</strong> ` : "";
    blocks.push(`<p>${header}${escapeHtml(bodyText)}</p>`);
  }

  return blocks.join("\n");
}

function formatRssTitle(entry: DigestContentEntry): string {
  const base = entry.title.trim() || (entry.digestType === "weekly" ? "Weekly Recap" : "Daily Digest");
  if (entry.digestType === "weekly" && !/^weekly\b/i.test(base)) {
    return `Weekly: ${base}`;
  }
  return base;
}

function digestItems(entries: readonly DigestContentEntry[]): RssItem[] {
  return entries
    .filter(({ date }) => isStaticDigestEdition(date))
    .map((entry) => ({
      title: formatRssTitle(entry),
      link: `${SITE_URL}${resolveDigestHref(entry.date)}`,
      description: renderDigestDescriptionHtml(entry),
      guid: `pharos:digest:${entry.date}`,
      pubDate: toRfc822(entry.generatedAt * 1000),
    }));
}

export const GET = createRssRoute({
  title: "Pharos Digest",
  link: `${SITE_URL}/digest/`,
  feedUrl: `${SITE_URL}${FEED_PATH}`,
  description:
    "Daily and weekly digests from pharos.watch — stablecoin market signals, PSI moves, depeg flags, and yield anomalies.",
  items: () => digestItems(DIGEST_ENTRIES),
});
