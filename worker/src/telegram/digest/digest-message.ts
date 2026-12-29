import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { formatDigestDataNote } from "@shared/lib/digest-data-notes";
import { escapeHtml } from "../common/html";

/**
 * Render the model-owned digest body. A `Standing:` paragraph is lifted into
 * the expandable blockquote, so callers that mask model copy must use these
 * spans rather than the unrendered extended text.
 */
function renderTelegramDigestBody(extended: string): { bodyHtml: string; standingHtml: string } {
  const extendedSections = extended.split("\n\n");
  let standingLine: string | null = null;
  const editorialSections: string[] = [];
  for (const section of extendedSections) {
    const trimmed = section.trim();
    if (standingLine == null && /^Standing: [^\n]+$/.test(trimmed)) {
      standingLine = trimmed;
    } else {
      editorialSections.push(section);
    }
  }
  return {
    bodyHtml: escapeHtml(editorialSections.join("\n\n")).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>"),
    standingHtml: standingLine == null
      ? ""
      : `<blockquote expandable>${escapeHtml(standingLine)}</blockquote>`,
  };
}

export interface DigestTelegramDetails {
  tape?: readonly string[];
  dataNotes?: readonly string[];
  standing?: string;
}

export interface TelegramTextSpan {
  start: number;
  end: number;
}

export function buildTelegramMessage(
  title: string,
  extended: string,
  date: string,
  editionNumber?: number | null,
  appendixHtml?: string | null,
  details?: DigestTelegramDetails | null,
  cemetery?: TelegramTextSpan,
) {
  // Escape HTML first, then convert markdown bold **text** to <b>text</b>
  const { bodyHtml: body, standingHtml: standing } = renderTelegramDigestBody(extended);
  const weekly = date.endsWith("-weekly");
  const label = weekly ? "Weekly Recap" : "Daily";
  const tape = [editionNumber ? `${label} #${editionNumber}` : weekly ? label : "", ...(details?.tape ?? [])]
    .filter(Boolean).join(" · ");
  const notes = details?.dataNotes?.filter(Boolean).map(formatDigestDataNote).join("\n");
  const escapedTitle = escapeHtml(title);
  let html = "<b>";
  const modelSpans: TelegramTextSpan[] = [{ start: html.length, end: html.length + escapedTitle.length }];
  html += `${escapedTitle}</b>${tape ? `\n${escapeHtml(tape)}` : ""}`;
  function append(section: string, modelOwned = false) {
    if (!section.trim()) return;
    const start = html.length + 2;
    html += `\n\n${section}`;
    if (modelOwned) modelSpans.push({ start, end: html.length });
    return start;
  }
  append(body, true);
  if (notes) append(`<blockquote expandable><b>Data notes</b>\n${escapeHtml(notes)}</blockquote>`);
  if (details?.standing) append(`<blockquote expandable><b>Standing</b>\n${escapeHtml(details.standing)}</blockquote>`);
  else append(standing, true);
  const appendixStart = append(appendixHtml ?? "");
  const cemeterySpan = cemetery && appendixStart != null
    ? { start: appendixStart + cemetery.start, end: appendixStart + cemetery.end }
    : undefined;
  append(`<a href="${SITE_ORIGIN}/digest/${date}/">Read on Pharos →</a>`);
  return { html, title, extended, modelSpans, appendixStart, cemeterySpan };
}

export type RenderedTelegramMessage = ReturnType<typeof buildTelegramMessage>;

export function defaultDigestMapCaption(date: string): string {
  return `<b>Safety Score map · ${date}</b>`;
}
