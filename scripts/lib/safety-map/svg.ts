import { renderSvgPng } from "../browser-svg-render";
import type { MapSupplyFreshness } from "../maintenance-api-freshness";
import { type AnnotationScene, type PlacedAnnotation, type Rect, validateAnnotationScene } from "../map-annotations";
import { buildSvgBrowserDocument, escapeXml } from "../og-svg.mts";
import { annotationSceneForBands, publicationAnnotationRequests } from "./composition";
import { type Edition, type MapPsi, type PreparedMapData } from "./inputs";
import {
  BAND_GUIDE_DASHARRAY,
  BUBBLE_GAP,
  type BandLayout,
  type Bubble,
  CORE_ASPECT,
  DEFAULT_CORE_ZONE,
  GALAXY_CX,
  GALAXY_CY,
  HEIGHT,
  MARGIN_X,
  MASTHEAD_EYEBROW,
  MASTHEAD_LOCKUP,
  MASTHEAD_TAIL,
  MONO_ADVANCE,
  type MapSlot,
  RENDERABLE_TEXT,
  R_MIN_A,
  TIER_ORDER,
  WIDTH,
  knownMapSupply,
  monoWidth,
  sansBoldWidth,
  unsupportedGlyphs,
} from "./layout";
import type { LogoRenderData } from "./logo-plate";
import { type ChartKeyData, type FloorMcapByTier, buildAltText, buildPsiSubtitle } from "./summary";
import { GRADE_RADAR_COLORS, PSI_HEX_COLORS } from "@shared/lib/classification";
import { formatScore, formatSafetyMapUsd as formatUsdCompact } from "@shared/lib/format";
import type { ReportCardsV9CurrentResponse } from "@shared/types/report-cards-v9";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "playwright";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const NEWSREADER_FONT = resolve(REPO_ROOT, "src/assets/fonts/Newsreader-Variable.subset.woff2");
const NEWSREADER_ITALIC_FONT = resolve(REPO_ROOT, "src/assets/fonts/Newsreader-Italic-Variable.subset.woff2");
const JETBRAINS_MONO_FONT = resolve(REPO_ROOT, "src/assets/fonts/JetBrainsMono-Variable.woff2");
const BRICOLAGE_FONT = resolve(REPO_ROOT, "src/assets/fonts/BricolageGrotesque-Variable.woff2");
const BRAND_MARK = resolve(REPO_ROOT, "public/pharos-mark-on-dark.svg");

const DEVICE_SCALE = 2;

// Palette: a midnight editorial shell lets the classification colors read as
// orbital signals instead of spreadsheet rules.
const INK = "#f5f7fb";
const INK_SECONDARY = "#9aa6ba";
const INK_DECK = "#c3ccda";
const FIELD = "#0a1220";
const NAME_CHIP = "#e8eef6";

const TIER_COLORS = GRADE_RADAR_COLORS;

const LOGO_LIGHT_PLATE = "#d9e2ec";

/**
 * Missing logos still need a deterministic, readable presence mark. Keep the
 * displayed initial inside the embedded ASCII font contract even when the
 * source symbol is empty or made entirely of unsupported codepoints.
 */
function asciiInitial(text: string): string {
  const transliterated = text.replace(/₮/g, "T");
  const ascii = transliterated.match(/[A-Za-z0-9]/)?.[0];
  if (ascii) return ascii.toUpperCase();
  let hash = 0;
  for (const char of transliterated) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return String.fromCharCode(65 + (hash % 26));
}

function svgText(opts: {
  x: number;
  y: number;
  size: number;
  text: string;
  font?: "mono" | "serif" | "serifItalic" | "sans";
  weight?: number;
  fill?: string;
  anchor?: "start" | "middle" | "end";
  spacing?: string;
}): string {
  const families: Record<string, string> = {
    mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
    serif: "'Newsreader', Georgia, 'Times New Roman', serif",
    serifItalic: "'Newsreader', Georgia, 'Times New Roman', serif",
    sans: "'Bricolage Grotesque', system-ui, sans-serif",
  };
  if (!RENDERABLE_TEXT.test(opts.text)) {
    for (const char of opts.text) {
      if (!RENDERABLE_TEXT.test(char)) unsupportedGlyphs.add(char);
    }
  }
  const attrs = [
    `x="${opts.x}"`,
    `y="${opts.y}"`,
    `font-family="${families[opts.font ?? "mono"]}"`,
    `font-size="${opts.size}"`,
    opts.weight ? `font-weight="${opts.weight}"` : "",
    opts.font === "serifItalic" ? `font-style="italic"` : "",
    `fill="${opts.fill ?? INK}"`,
    opts.anchor ? `text-anchor="${opts.anchor}"` : "",
    opts.spacing ? `letter-spacing="${opts.spacing}"` : "",
  ].filter(Boolean);
  return `<text ${attrs.join(" ")}>${escapeXml(opts.text)}</text>`;
}

/** Right-aligned PSI line; the band marker trails the text so no width estimate is needed. */
export function renderPsiStatus(psi: MapPsi, rightX: number, baselineY: number): string {
  const color = PSI_HEX_COLORS[psi.band];
  const score = formatScore(psi.score);
  return [
    `<g data-psi-status="true" data-psi-band="${psi.band}" data-psi-score="${score}" data-psi-basis="${psi.basis}" data-psi-color="${color}" data-psi-computed-at="${psi.computedAt}">`,
    svgText({ x: rightX - 14, y: baselineY, size: 13, text: buildPsiSubtitle(psi), font: "sans", weight: 600, fill: INK, anchor: "end" }),
    `<circle data-psi-band-marker="true" cx="${rightX - 4}" cy="${baselineY - 4.5}" r="4" fill="${color}"/>`,
    `</g>`,
  ].join("");
}

interface StampCopy {
  eyebrow: string;
}

export function supplyMassBarWidth(tierMcap: number, totalMcap: number, trackWidth: number): number {
  return totalMcap > 0 ? (tierMcap / totalMcap) * trackWidth : 0;
}

function annotationById(annotations: readonly PlacedAnnotation[], id: string): PlacedAnnotation {
  const annotation = annotations.find((item) => item.id === id);
  if (!annotation) throw new Error(`Required annotation ${id} is missing from the fixed placements`);
  return annotation;
}

function annotationGroup(annotation: PlacedAnnotation, body: string): string {
  const { x, y, w, h } = annotation.bounds;
  return `<g data-annotation-id="${annotation.id}"><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none"/>${body}</g>`;
}

/** Top-right: the one finding a feed reader should leave with. */
function renderHeadline(annotations: readonly PlacedAnnotation[], data: ChartKeyData): string {
  const aTier = data.tiers.find((tier) => tier.tier === "A");
  if (!aTier) throw new Error("Chart key is missing its A tier");
  const gradedCount = data.tiers.reduce((sum, tier) => sum + tier.count, 0);
  const block = annotationById(annotations, "grade-key");
  const right = block.bounds.x + block.bounds.w - 3;
  const y = block.bounds.y;
  return annotationGroup(block, [
    svgText({ x: right, y: y + 62, size: 60, text: `${aTier.share.toFixed(1)}%`, font: "serif", weight: 500, fill: TIER_COLORS.A, anchor: "end", spacing: "-1.2" }),
    svgText({ x: right, y: y + 84, size: 15, text: "of known supply sits in A-grade coins", font: "sans", weight: 600, fill: INK, anchor: "end" }),
    svgText({ x: right, y: y + 101, size: 13, text: `${aTier.count} of ${gradedCount} graded stablecoins`, font: "sans", weight: 500, fill: INK_SECONDARY, anchor: "end" }),
  ].join(""));
}

/** Bottom-left: the supply split by grade, plus how marker size reads. */
function renderSupplyKey(annotations: readonly PlacedAnnotation[], data: ChartKeyData): string {
  const block = annotationById(annotations, "supply-mass-rail");
  const x = block.bounds.x;
  const y = block.bounds.y;
  const parts: string[] = [];
  parts.push(svgText({ x, y: y + 12, size: 10.5, text: "SHARE OF KNOWN SUPPLY BY GRADE", weight: 700, fill: INK_SECONDARY, spacing: "1.2" }));
  // Segments keep exact proportional widths (no minimum, no gaps taken out of
  // them); separators are drawn over the joins instead.
  const trackWidth = block.bounds.w;
  const barY = y + 22;
  const barH = 12;
  parts.push(`<clipPath id="mass-track"><rect x="${x}" y="${barY}" width="${trackWidth}" height="${barH}" rx="3"/></clipPath>`);
  parts.push(`<g clip-path="url(#mass-track)"><rect x="${x}" y="${barY}" width="${trackWidth}" height="${barH}" fill="#1b2435"/>`);
  let segmentX = x;
  const joins: number[] = [];
  for (const tier of data.tiers) {
    const barWidth = supplyMassBarWidth(tier.mcap, data.totalMcap, trackWidth);
    parts.push(`<rect data-mass-tier="${tier.tier}" data-track-width="${trackWidth}" data-tier-mcap="${tier.mcap}" data-total-mcap="${data.totalMcap}" x="${segmentX}" y="${barY}" width="${barWidth}" height="${barH}" fill="${TIER_COLORS[tier.tier]}"/>`);
    segmentX += barWidth;
    if (barWidth > 0) joins.push(segmentX);
  }
  for (const join of joins.slice(0, -1)) {
    parts.push(`<line x1="${join.toFixed(2)}" y1="${barY}" x2="${join.toFixed(2)}" y2="${barY + barH}" stroke="${FIELD}" stroke-width="1.5"/>`);
  }
  parts.push(`</g>`);
  let cellX = x;
  for (const tier of data.tiers) {
    const share = `${tier.share.toFixed(1)}%`;
    parts.push(svgText({ x: cellX, y: y + 52, size: 13, text: tier.tier, font: "sans", weight: 800, fill: TIER_COLORS[tier.tier] }));
    parts.push(svgText({ x: cellX + 13, y: y + 52, size: 13, text: share, font: "sans", weight: 600, fill: INK }));
    cellX += 13 + sansBoldWidth(share, 13) + 11;
  }
  parts.push(svgText({ x, y: y + 74, size: 11.5, text: `Area tracks supply above ${formatUsdCompact(data.floorMcapByTier.other)} (${formatUsdCompact(data.floorMcapByTier.a)} in A).`, font: "sans", weight: 500, fill: INK_SECONDARY }));
  parts.push(svgText({ x, y: y + 89, size: 11.5, text: "Smaller coins share one marker size.", font: "sans", weight: 500, fill: INK_SECONDARY }));
  return annotationGroup(block, parts.join(""));
}

/** Bottom-right: market condition, publication state and provenance. */
function renderProvenance(
  annotations: readonly PlacedAnnotation[],
  psi: MapPsi,
  asOf: Date,
  methodologyVersion: string,
  gradedCount: number,
  publicationHealth: MapPublicationHealth,
  edition: Edition,
): string {
  const block = annotationById(annotations, "footer-encoding");
  const right = block.bounds.x + block.bounds.w - 2;
  const y = block.bounds.y;
  // The daily eyebrow already names the capture day; the monthly one names
  // only the month, so its footer carries the full date.
  const captureTime = edition === "daily"
    ? asOf.toISOString().slice(11, 16)
    : asOf.toISOString().slice(0, 16).replace("T", " ");
  const parts: string[] = [];
  if (publicationHealth.status !== "current") {
    // A held or stale publication still renders, but never as if it were current.
    const since = publicationHealth.status === "stale" ? "SCORES STALE"
      : publicationHealth.heldSinceSec === null
        ? "SCORES HELD"
        : `SCORES HELD SINCE ${new Date(publicationHealth.heldSinceSec * 1000).toISOString().slice(0, 10)}`;
    const w = Math.ceil(monoWidth(since, 10.5) + 18);
    parts.push(`<g data-publication-held="true"><rect x="${right - w}" y="${y + 2}" width="${w}" height="18" rx="9" fill="none" stroke="${INK}" stroke-opacity="0.7" stroke-width="1"/>`);
    parts.push(svgText({ x: right - w / 2, y: y + 14.6, size: 10.5, text: since, weight: 700, fill: INK, anchor: "middle", spacing: "0.4" }), `</g>`);
  }
  parts.push(renderPsiStatus(psi, right, y + 40));
  parts.push(svgText({ x: right, y: y + 58, size: 11, text: "PSI = Pharos stablecoin stress index", fill: INK_SECONDARY, anchor: "end" }));
  parts.push(svgText({ x: right, y: y + 74, size: 11, text: `pharos.watch · Methodology v${methodologyVersion}`, fill: INK_SECONDARY, anchor: "end" }));
  parts.push(svgText({ x: right, y: y + 90, size: 11, text: `Captured ${captureTime} UTC · ${gradedCount} graded`, fill: INK_SECONDARY, anchor: "end" }));
  return annotationGroup(block, parts.join(""));
}

// Daily and monthly diverge here and nowhere else in the composition.
function stampCopy(edition: Edition, issue: number | null, asOf: Date): StampCopy {
  if (edition === "monthly") {
    const month = asOf.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).toUpperCase();
    return { eyebrow: issue == null ? `${month} · MONTHLY` : `${month} · MONTHLY NO. ${issue}` };
  }
  return { eyebrow: asOf.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).toUpperCase() };
}

function ellipsePath(rx: number, ry: number): string {
  const x = (GALAXY_CX - rx).toFixed(2);
  return `M ${x} ${GALAXY_CY} a ${rx.toFixed(2)} ${ry.toFixed(2)} 0 1 0 ${(rx * 2).toFixed(2)} 0 a ${rx.toFixed(2)} ${ry.toFixed(2)} 0 1 0 ${(-rx * 2).toFixed(2)} 0 Z`;
}

// One tint strength for every grade, so the largest band never reads as the
// least coloured one.
const GRADE_FIELD_OPACITY = 0.1;
const GRADE_EDGE_OPACITY = 0.36;

function renderGradeFields(bands: readonly BandLayout[]): string {
  const parts: string[] = [];
  for (const tier of TIER_ORDER) {
    const tierBands = bands.filter((band) => band.tier === tier);
    if (tierBands.length === 0) continue;
    const inner = tierBands[0].zone;
    const outer = tierBands[tierBands.length - 1].zone;
    const color = TIER_COLORS[tier];
    const dasharray = BAND_GUIDE_DASHARRAY[tier];
    const pattern = dasharray ? ` stroke-dasharray="${dasharray}" stroke-linecap="round"` : "";
    const zoneData = `data-inner-rx="${inner.innerRx.toFixed(2)}" data-inner-ry="${inner.innerRy.toFixed(2)}" data-outer-rx="${outer.outerRx.toFixed(2)}" data-outer-ry="${outer.outerRy.toFixed(2)}" data-guides="${tierBands.length}"`;
    const field = tier === "A" ? ellipsePath(outer.outerRx, outer.outerRy) : `${ellipsePath(outer.outerRx, outer.outerRy)} ${ellipsePath(inner.innerRx, inner.innerRy)}`;
    parts.push(`<path data-grade-field="${tier}" ${zoneData} d="${field}" fill="${color}" fill-opacity="${GRADE_FIELD_OPACITY}" fill-rule="evenodd"/>`);
    // One edge per grade, on its outer boundary: guides within a dense grade
    // are layout, not another score boundary, so they are never drawn.
    parts.push(`<ellipse data-band-guide="${tier}" cx="${GALAXY_CX}" cy="${GALAXY_CY}" rx="${outer.outerRx.toFixed(2)}" ry="${outer.outerRy.toFixed(2)}" fill="none" stroke="${color}" stroke-opacity="${GRADE_EDGE_OPACITY}" stroke-width="1"${pattern}/>`);
  }
  return parts.join("\n");
}

/** One badge grammar for every coin: dark disc, grade ring, a hair of dark gap, then the logo. */
function renderMark(bubble: Bubble, logo: LogoRenderData | null): string {
  const { coin, cx, cy, r } = bubble;
  const color = TIER_COLORS[coin.tier];
  const ring = r >= 14 ? Math.min(3.2, r * 0.05 + 1.6) : 1.5;
  const gap = r >= 14 ? Math.min(2.6, r * 0.035 + 0.9) : 0.8;
  const innerR = r - ring - gap;
  const x = cx.toFixed(2);
  const y = cy.toFixed(2);
  const parts = [`<circle cx="${x}" cy="${y}" r="${r.toFixed(2)}" fill="${FIELD}"/>`];
  if (logo) {
    if (logo.plate === "light") parts.push(`<circle data-logo-plate="${coin.id}" cx="${x}" cy="${y}" r="${innerR.toFixed(2)}" fill="${LOGO_LIGHT_PLATE}"/>`);
    const size = (innerR * 2).toFixed(2);
    parts.push(`<g transform="translate(${(cx - innerR).toFixed(2)} ${(cy - innerR).toFixed(2)})"><image data-logo-id="${coin.id}" data-plate="${logo.plate}" href="${logo.dataUri}" width="${size}" height="${size}" clip-path="url(#bubble-clip)"/></g>`);
  } else {
    parts.push(svgText({ x: cx, y: cy + innerR * 0.4, size: Math.max(Math.round(innerR * 1.15), 8), text: asciiInitial(coin.symbol), font: "sans", fill: INK, anchor: "middle", weight: 750 }));
  }
  parts.push(`<circle data-grade-rim="${coin.id}" data-grade="${coin.grade}" cx="${x}" cy="${y}" r="${(r - ring / 2).toFixed(2)}" fill="none" stroke="${color}" stroke-width="${ring.toFixed(2)}"/>`);
  return parts.join("");
}

function renderSlot(slot: MapSlot): string {
  const color = TIER_COLORS[slot.tier];
  const midY = slot.y + slot.h / 2;
  const open = `<g data-map-label="${slot.id}" data-slot-kind="${slot.kind}">`;
  if (slot.kind === "grade-label") {
    return [
      open,
      `<rect data-label-box="true" x="${slot.x.toFixed(2)}" y="${slot.y.toFixed(2)}" width="${slot.w}" height="${slot.h}" rx="${slot.h / 2}" fill="${FIELD}" stroke="${color}" stroke-opacity="0.9" stroke-width="1.2"/>`,
      svgText({ x: slot.x + 14, y: midY + 6.4, size: 18, text: slot.tier, font: "sans", weight: 800, fill: color }),
      svgText({ x: slot.x + 36, y: midY + 4.7, size: 13, text: slot.primary, weight: 600, fill: INK }),
      svgText({ x: slot.x + slot.w - 14, y: midY + 4.2, size: 11.5, text: slot.secondary, weight: 500, fill: INK_SECONDARY, anchor: "end" }),
      `</g>`,
    ].join("");
  }
  // Names are light chips, deliberately unlike the dark grade pills.
  const size = slot.kind === "hero-chip" ? 15 : 11;
  return [
    open,
    `<rect data-label-box="true" x="${slot.x.toFixed(2)}" y="${slot.y.toFixed(2)}" width="${slot.w}" height="${slot.h}" rx="${slot.h / 2}" fill="${NAME_CHIP}"/>`,
    `<text x="${(slot.x + slot.w / 2).toFixed(2)}" y="${(midY + size * 0.35).toFixed(2)}" text-anchor="middle" font-family="'Bricolage Grotesque', system-ui, sans-serif" font-size="${size}" font-weight="650" fill="${FIELD}">${escapeXml(slot.primary)}<tspan dx="${(size * 0.42).toFixed(1)}" font-weight="800">${escapeXml(slot.secondary)}</tspan></text>`,
    `</g>`,
  ].join("");
}

interface MapPublicationHealth {
  status: "current" | "held" | "stale";
  heldSinceSec: number | null;
}

/**
 * The body only records producer health; the endpoint's
 * `X-Safety-Score-Status: stale` verdict (publication past the consumer budget)
 * lives in the header and must never render as current.
 */
export function mapPublicationHealth(
  health: Pick<ReportCardsV9CurrentResponse["publicationHealth"], "status" | "heldSinceSec">,
  headerStatus: string | null,
): MapPublicationHealth {
  if (health.status === "held") return { status: "held", heldSinceSec: health.heldSinceSec };
  return { status: headerStatus === "stale" ? "stale" : "current", heldSinceSec: null };
}

export function buildSvg({
  bands,
  logos,
  brandMark,
  psi,
  methodologyVersion,
  gradedCount,
  asOfSec,
  edition,
  issue,
  chartKey,
  annotations,
  publicationHealth,
  supplyFreshness,
}: {
  bands: readonly BandLayout[];
  logos: ReadonlyMap<string, LogoRenderData | null>;
  brandMark: string;
  psi: MapPsi;
  methodologyVersion: string;
  gradedCount: number;
  asOfSec: number;
  edition: Edition;
  issue: number | null;
  chartKey: ChartKeyData;
  annotations: readonly PlacedAnnotation[];
  publicationHealth: MapPublicationHealth;
  supplyFreshness: MapSupplyFreshness;
}): string {
  const asOf = new Date(asOfSec * 1000);
  const stamp = stampCopy(edition, issue, asOf);
  const core = bands.find((band) => band.tier === "A")?.zone ?? DEFAULT_CORE_ZONE;

  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" width="${WIDTH}" height="${HEIGHT}">`);
  parts.push(`<metadata id="supply-freshness">${escapeXml(JSON.stringify(supplyFreshness))}</metadata>`);
  parts.push(`<defs><style>text { font-kerning: normal; font-variant-numeric: tabular-nums; }</style>`);
  parts.push(`<radialGradient id="space" cx="50%" cy="50%" r="76%"><stop offset="0" stop-color="#18243a"/><stop offset="0.46" stop-color="#0c1220"/><stop offset="1" stop-color="#05070d"/></radialGradient>`);
  parts.push(`<radialGradient id="vignette" cx="50%" cy="50%" r="72%"><stop offset="0.62" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.42"/></radialGradient>`);
  // The core glow is an ellipse of the core's own aspect, so the safe centre
  // reads as one lit body rather than a circle pasted on an oval.
  parts.push(`<radialGradient id="core-glow" gradientUnits="userSpaceOnUse" cx="${GALAXY_CX}" cy="${GALAXY_CY}" r="${(core.outerRy * 2.4).toFixed(1)}" gradientTransform="translate(${GALAXY_CX} ${GALAXY_CY}) scale(${CORE_ASPECT} 1) translate(${-GALAXY_CX} ${-GALAXY_CY})"><stop offset="0" stop-color="${TIER_COLORS.A}" stop-opacity="0.16"/><stop offset="0.5" stop-color="${TIER_COLORS.A}" stop-opacity="0.05"/><stop offset="1" stop-color="${TIER_COLORS.A}" stop-opacity="0"/></radialGradient>`);
  // CSS circle() clip-paths silently no-op on SVG images in Firefox; a real
  // clipPath in objectBoundingBox units crops every bubble regardless of size.
  parts.push(`<clipPath id="bubble-clip" clipPathUnits="objectBoundingBox"><circle cx="0.5" cy="0.5" r="0.5"/></clipPath></defs>`);

  parts.push(`<rect width="${WIDTH}" height="${HEIGHT}" fill="url(#space)"/>`);
  parts.push(`<rect width="${WIDTH}" height="${HEIGHT}" fill="url(#vignette)"/>`);
  parts.push(`<ellipse cx="${GALAXY_CX}" cy="${GALAXY_CY}" rx="${(core.outerRx * 2.4).toFixed(1)}" ry="${(core.outerRy * 2.4).toFixed(1)}" fill="url(#core-glow)"/>`);
  parts.push(renderGradeFields(bands));

  // Marks are grouped per grade; slots are drawn last so type sits on top.
  for (const tier of TIER_ORDER) {
    const tierBands = bands.filter((band) => band.tier === tier);
    if (tierBands.length === 0) continue;
    const zone = { inner: tierBands[0].zone, outer: tierBands[tierBands.length - 1].zone };
    parts.push(`<g data-band-zone="${tier}" data-inner-rx="${zone.inner.innerRx.toFixed(2)}" data-inner-ry="${zone.inner.innerRy.toFixed(2)}" data-outer-rx="${zone.outer.outerRx.toFixed(2)}" data-outer-ry="${zone.outer.outerRy.toFixed(2)}" data-lane-offset-y="${Math.max(...tierBands.map((band) => band.laneOffsetY)).toFixed(2)}">`);
    for (const band of tierBands) {
      for (const bubble of band.bubbles) parts.push(renderMark(bubble, logos.get(bubble.coin.id) ?? null));
    }
    parts.push(`</g>`);
  }
  parts.push(bands.flatMap((band) => band.slots).map(renderSlot).join(""));

  parts.push(`<g data-masthead-eyebrow="true">`);
  parts.push(`<image href="${brandMark}" x="${MARGIN_X}" y="18" width="26" height="26"/>`);
  parts.push(svgText({ x: MARGIN_X + 34, y: 37, size: 14, text: "PHAROS", font: "sans", weight: 700, spacing: "2.4" }));
  parts.push(svgText({ x: MARGIN_X + 122, y: 37, size: 11, text: stamp.eyebrow, weight: 600, fill: INK_SECONDARY, spacing: "1.2" }));
  if (publicationHealth.status !== "current") {
    // Beside the date, where a feed reader looks: a held or stale publication
    // must never be mistaken for today's scores.
    const x = MARGIN_X + 122 + stamp.eyebrow.length * (11 * MONO_ADVANCE + 1.2) + 10;
    const text = publicationHealth.status === "stale" ? "SCORES STALE" : "SCORES HELD";
    const w = Math.ceil(text.length * (10.5 * MONO_ADVANCE + 0.6) + 16);
    parts.push(`<g data-publication-held-eyebrow="true"><rect x="${x.toFixed(1)}" y="23" width="${w}" height="19" rx="9.5" fill="${NAME_CHIP}"/>`);
    parts.push(svgText({ x: x + w / 2, y: 36.4, size: 10.5, text, weight: 800, fill: FIELD, anchor: "middle", spacing: "0.6" }), `</g>`);
  }
  parts.push(`</g>`);
  parts.push(`<g data-masthead-lockup="true">`);
  parts.push(svgText({ x: MARGIN_X, y: 82, size: 44, text: "The Stablecoin", font: "serif", weight: 500, spacing: "-0.8" }));
  parts.push(`</g>`);
  parts.push(`<g data-masthead-tail="true">`);
  parts.push(svgText({ x: MARGIN_X, y: 126, size: 44, text: "Safety Map", font: "serif", weight: 500, spacing: "-0.8" }));
  parts.push(svgText({ x: MARGIN_X, y: 154, size: 15, text: "Safer toward the centre", font: "sans", weight: 500, fill: INK_DECK }));
  parts.push(`</g>`);

  parts.push(renderHeadline(annotations, chartKey));
  parts.push(renderSupplyKey(annotations, chartKey));
  parts.push(renderProvenance(annotations, psi, asOf, methodologyVersion, gradedCount, publicationHealth, edition));
  parts.push(`</svg>`);
  return parts.join("\n");
}

async function validateRenderedAnnotations(
  page: Page,
  scene: AnnotationScene,
  planned: readonly PlacedAnnotation[],
): Promise<void> {
  const rendered = await page.evaluate(() => Array.from(document.querySelectorAll<SVGGElement>("g[data-annotation-id]")).map((node) => {
    const box = node.getBBox();
    return { id: node.dataset.annotationId ?? "", x: box.x, y: box.y, w: box.width, h: box.height };
  }));
  const renderedById = new Map(rendered.map((item) => [item.id, item]));
  if (renderedById.size !== planned.length) {
    throw new Error(`Rendered annotation count ${renderedById.size} does not match planned count ${planned.length}`);
  }
  const tolerance = 0.5;
  const within = (box: Rect, bounds: Rect) =>
    box.x >= bounds.x - tolerance && box.y >= bounds.y - tolerance &&
    box.x + box.w <= bounds.x + bounds.w + tolerance && box.y + box.h <= bounds.y + bounds.h + tolerance;
  const describe = (box: Rect) => `${box.x.toFixed(1)},${box.y.toFixed(1)} ${box.w.toFixed(1)}x${box.h.toFixed(1)}`;
  const masthead = await page.evaluate(() => ["eyebrow", "lockup", "tail"].map((part) => {
    const node = document.querySelector<SVGGElement>(`g[data-masthead-${part}]`);
    if (!node) return null;
    const box = node.getBBox();
    return { x: box.x, y: box.y, w: box.width, h: box.height };
  }));
  // A title line's glyph box may rise into the block above it, never past
  // its own block's width or bottom.
  const risesTo = (rect: Rect) => ({ ...rect, y: MASTHEAD_EYEBROW.y, h: rect.y + rect.h - MASTHEAD_EYEBROW.y });
  for (const [index, bounds] of [MASTHEAD_EYEBROW, risesTo(MASTHEAD_LOCKUP), risesTo(MASTHEAD_TAIL)].entries()) {
    const box = masthead[index];
    if (!box) throw new Error("Rendered masthead lockup is missing");
    if (!within(box, bounds)) {
      throw new Error(`Rendered masthead escaped its reserved bounds (${describe(box)} vs ${describe(bounds)})`);
    }
  }
  const measured = planned.map((annotation) => {
    const box = renderedById.get(annotation.id);
    if (!box) throw new Error(`Rendered annotation ${annotation.id} is missing`);
    if (!within(box, annotation.bounds)) {
      throw new Error(`Rendered annotation ${annotation.id} escaped its planned bounds (${describe(box)} vs ${describe(annotation.bounds)})`);
    }
    return { ...annotation, bounds: { x: box.x, y: box.y, w: box.w, h: box.h } };
  });
  const violations = validateAnnotationScene({ ...scene, annotations: measured }, {
    bubbleGap: BUBBLE_GAP,
    labelGap: 1,
  });
  if (violations.length > 0) {
    throw new Error(`Rendered annotation validation failed:\n  ${violations.slice(0, 20).map((item) => item.message).join("\n  ")}`);
  }
  // In-map type was sized from advance estimates; real glyphs must fit.
  const labels = await page.evaluate(() => Array.from(document.querySelectorAll<SVGGElement>("g[data-map-label]")).map((node) => {
    const box = node.querySelector<SVGRectElement>("rect[data-label-box]")!.getBBox();
    const texts = Array.from(node.querySelectorAll<SVGTextElement>("text")).map((text) => {
      const bbox = text.getBBox();
      return { x: bbox.x, y: bbox.y, w: bbox.width, h: bbox.height };
    });
    return { id: node.dataset.mapLabel ?? "", box: { x: box.x, y: box.y, w: box.width, h: box.height }, texts };
  }));
  for (const label of labels) {
    const inset = { x: label.box.x + 4, y: label.box.y, w: label.box.w - 8, h: label.box.h };
    for (const text of label.texts) {
      if (text.x < inset.x - tolerance || text.x + text.w > inset.x + inset.w + tolerance ||
        text.y + text.h / 2 < label.box.y || text.y + text.h / 2 > label.box.y + label.box.h) {
        throw new Error(`Rendered map label ${label.id} text (${describe(text)}) overflows its pill (${describe(label.box)})`);
      }
    }
  }
}

export function composeMap(prepared: PreparedMapData, edition: Edition, issue: number | null) {
  const { reportCardsResult, reportCards, psi, supplyFreshness, graded, notRatedCount, tiers, lanes, bands, k, gravelFloor, logos } = prepared;
  const totalMcap = knownMapSupply(graded);
  const floorMcapByTier: FloorMcapByTier = {
    a: (R_MIN_A / k) ** 2,
    other: (gravelFloor / k) ** 2,
  };
  const chartKey: ChartKeyData = {
    tiers,
    totalMcap,
    floorMcapByTier,
    lanes,
  };
  const annotationScene = annotationSceneForBands(bands);
  // Mandatory fixed panels; Firefox checks their complete SVG getBBox() before
  // the screenshot, in addition to this full-scene geometry validation.
  const annotations = publicationAnnotationRequests();
  const annotationViolations = validateAnnotationScene({ ...annotationScene, annotations }, {
    bubbleGap: BUBBLE_GAP,
    labelGap: 1,
  });
  if (annotationViolations.length > 0) {
    throw new Error(`Required chart annotation placement failed:\n  ${annotationViolations.slice(0, 20).map((item) => item.message).join("\n  ")}`);
  }

  const asOf = new Date(reportCards.asOfSec * 1000);
  const dateLabel = asOf.toISOString().slice(0, 10);
  const altText = buildAltText({
    tiers,
    lanes,
    psi,
    stampLabel: edition === "monthly"
      ? asOf.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).toLowerCase()
      : `data as of ${dateLabel}`,
    gradedCount: graded.length,
    notRatedCount,
    totalMcap,
    floorMcapByTier,
    methodologyVersion: reportCards.methodologyVersion,
    dateLabel,
  });

  const brandMark = `data:image/svg+xml;base64,${readFileSync(BRAND_MARK).toString("base64")}`;
  const svg = buildSvg({
    bands,
    logos,
    brandMark,
    psi,
    methodologyVersion: reportCards.methodologyVersion,
    gradedCount: graded.length,
    asOfSec: reportCards.asOfSec,
    edition,
    issue,
    chartKey,
    annotations,
    publicationHealth: mapPublicationHealth(reportCards.publicationHealth, reportCardsResult.publicationStatus),
    supplyFreshness,
  });
  if (unsupportedGlyphs.size > 0) {
    throw new Error(`[safety-score-map] Text uses codepoints missing from the embedded fonts: ${[...unsupportedGlyphs].join(" ")} — refusing to render an unsupported glyph`);
  }

  return { svg, annotationScene, annotations, totalMcap, floorMcapByTier, altText };
}

export async function renderMap(scene: ReturnType<typeof composeMap>, htmlPath: string, pngPath: string) {
  const { svg, annotationScene, annotations } = scene;
  writeFileSync(htmlPath, buildSvgBrowserDocument({
    svg,
    background: "#05070d",
    fonts: [
      { family: "Newsreader", file: NEWSREADER_FONT, weight: "200 800" },
      { family: "Newsreader", file: NEWSREADER_ITALIC_FONT, weight: "200 800", style: "italic" },
      { family: "JetBrains Mono", file: JETBRAINS_MONO_FONT, weight: "100 800" },
      { family: "Bricolage Grotesque", file: BRICOLAGE_FONT, weight: "200 800" },
    ],
  }));

  await renderSvgPng({
    htmlPath, pngPath, width: WIDTH, height: HEIGHT, deviceScaleFactor: DEVICE_SCALE,
    fonts: ["16px 'Newsreader'", "italic 16px 'Newsreader'", "16px 'JetBrains Mono'", "16px 'Bricolage Grotesque'"],
    validate: page => validateRenderedAnnotations(page, annotationScene, annotations),
  });

  // The clip is in CSS pixels and the device scale multiplies it; assert the
  // raster really came out at 2x rather than trusting the flag.
  const { default: sharp } = await import("sharp");
  const rendered = await sharp(pngPath).metadata();
  if (rendered.width !== WIDTH * DEVICE_SCALE || rendered.height !== HEIGHT * DEVICE_SCALE) {
    throw new Error(`Expected a ${WIDTH * DEVICE_SCALE}x${HEIGHT * DEVICE_SCALE} raster, got ${rendered.width}x${rendered.height}`);
  }

  return rendered;
}
