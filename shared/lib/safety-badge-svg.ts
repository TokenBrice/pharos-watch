import { GRADE_ON_LIGHT_HEX } from "./classification/grade-light-hex";
import { GRADE_ON_DARK_HEX, GRADE_RADAR_COLORS } from "./classification/grades";
import { DARK, FROST, PAPER } from "./social-card/tokens";
import type { ReportCardGradeRange } from "../types/report-card-grade";

export type SafetyBadgeStyle = "flat" | "card";
export type SafetyBadgeTheme = "dark" | "light";

export type SafetyBadgeState =
  | { kind: "rated"; symbol: string; name?: string; grade: string; score: number; asOfDate?: string; logoDataUri?: string }
  | { kind: "not-rated"; symbol: string; name?: string; asOfDate?: string; logoDataUri?: string }
  | { kind: "tokenized-fund"; symbol: string; name?: string; logoDataUri?: string }
  | { kind: "unavailable"; symbol?: string; name?: string; logoDataUri?: string };

export interface SafetyBadgeRenderOptions {
  style?: SafetyBadgeStyle;
  theme?: SafetyBadgeTheme;
}

const SANS_FONT = "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
const MONO_FONT = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

// Strictly self-contained raster/vector base64 image data URIs compatible with `img-src data:`.
const SAFE_LOGO_DATA_URI = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/]+=*$/;

// Lighthouse mark paths derived from shared/lib/social-card/brand.ts (400x400 viewBox).
const PHAROS_MARK_ON_DARK_PATH =
  "M199.744 -0.045C310.305 -0.045 399.932 89.582 399.932 200.142C399.932 282.445 350.263 353.143 279.267 383.908L199.804 225.049L120.332 383.956C49.277 353.216 -0.443 282.487 -0.443 200.142C-0.443 89.582 89.184 -0.045 199.744 -0.045ZM199.811 49.988C196.924 72.823 194.083 95.659 191.197 118.494C191.038 121.28 189.037 151.411 171.312 157.546C161.789 160.833 151.698 155.837 139.812 148.496C121.881 137.451 96.11 118.778 68.565 87.748C83.519 108.325 96.587 126.909 107.609 142.972C123.245 165.719 129.654 175.889 126.063 185.925C123.382 193.376 116.131 197.979 97.065 205.277C79.815 211.895 55.474 219.718 24.589 225.043H159.76C159.762 202.926 177.693 184.997 199.811 184.997C221.928 184.997 239.859 202.926 239.861 225.043H375.01C344.147 219.718 319.784 211.895 302.534 205.277C283.467 197.979 276.24 193.376 273.559 185.925C269.946 175.889 276.377 165.719 291.989 142.972C303.034 126.909 316.08 108.325 331.033 87.748C303.489 118.779 277.717 137.451 259.786 148.496C247.9 155.837 237.809 160.833 228.287 157.546C210.562 151.41 208.561 121.28 208.401 118.494C205.538 95.659 202.674 72.823 199.811 49.988Z";

const PHAROS_MARK_ON_LIGHT_TOWER =
  "M280.906 400.602H122.977L201.934 225.845L280.906 400.602Z";

const PHAROS_MARK_ON_LIGHT_RAYS =
  "M208.675 122.569C208.836 125.476 210.853 156.915 228.73 163.317C238.333 166.747 248.509 161.533 260.496 153.873C278.58 142.348 304.57 122.866 332.349 90.4873C317.268 111.959 304.113 131.35 292.974 148.111C277.228 171.847 270.742 182.457 274.386 192.93C277.091 200.704 284.379 205.506 303.608 213.12C321.004 220.026 345.574 228.19 376.698 233.746H234.342C234.342 215.387 219.208 200.504 200.539 200.504C181.87 200.504 166.736 215.387 166.736 233.746H23.301C54.4488 228.19 78.9958 220.026 96.3918 213.12C115.621 205.506 122.932 200.704 125.637 192.93C129.258 182.457 122.795 171.847 107.027 148.111C95.9106 131.35 82.7317 111.959 67.6506 90.4873C95.429 122.866 121.42 142.348 139.503 153.873C151.49 161.533 161.667 166.747 171.27 163.317C189.146 156.915 191.164 125.476 191.324 122.569C194.235 98.7424 197.1 74.9149 200.011 51.0879C202.899 74.9149 205.787 98.7424 208.675 122.569Z";

/** Format a UTC Unix timestamp (seconds) as "10 Dec 2026" without locale dependencies. */
export function formatSafetyBadgeAsOfDate(asOfSec: number): string | undefined {
  if (!Number.isFinite(asOfSec) || asOfSec <= 0) return undefined;
  const date = new Date(asOfSec * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Format an ISO calendar date ("YYYY-MM-DD") as "10 Dec 2026" for static page previews. */
export function formatSafetyBadgeIsoDate(isoDate: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  if (monthIdx < 0 || monthIdx > 11 || day < 1 || day > 31) return undefined;
  return `${day} ${MONTHS[monthIdx]} ${year}`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function gradeToRange(grade: string): ReportCardGradeRange {
  const upper = grade.trim().toUpperCase();
  if (upper.startsWith("A")) return "A";
  if (upper.startsWith("B")) return "B";
  if (upper.startsWith("C")) return "C";
  if (upper.startsWith("D")) return "D";
  if (upper.startsWith("F")) return "F";
  return "NR";
}

function estimateTextWidth(
  text: string,
  fontSize: number,
  options: { mono?: boolean; bold?: boolean; letterSpacing?: number } = {},
): number {
  if (!text) return 0;
  let units = 0;
  for (const ch of text) {
    if (options.mono) {
      units += 0.62;
    } else if ("iIl1!|.,:;'`\u00B7 ".includes(ch)) {
      units += 0.32;
    } else if ("fjrt()[]{}-/".includes(ch)) {
      units += 0.4;
    } else if ("MWmw@%".includes(ch)) {
      units += 0.88;
    } else if (ch >= "A" && ch <= "Z") {
      units += 0.72;
    } else if (ch >= "0" && ch <= "9") {
      units += 0.6;
    } else {
      units += 0.57;
    }
  }
  const weightBoost = options.bold && !options.mono ? 1.06 : 1;
  const tracking = Math.max(0, text.length - 1) * (options.letterSpacing ?? 0);
  return Math.ceil(units * fontSize * weightBoost + tracking);
}

function truncateText(
  text: string,
  maxPx: number,
  fontSize: number,
  options: { mono?: boolean; bold?: boolean; letterSpacing?: number } = {},
): string {
  if (!text || estimateTextWidth(text, fontSize, options) <= maxPx) return text;
  let trimmed = text;
  while (trimmed.length > 1 && estimateTextWidth(`${trimmed}\u2026`, fontSize, options) > maxPx) {
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  return `${trimmed}\u2026`;
}

function resolvePalette(state: SafetyBadgeState, theme: SafetyBadgeTheme) {
  const range: ReportCardGradeRange = state.kind === "rated" ? gradeToRange(state.grade) : "NR";
  const isUnavailable = state.kind === "unavailable";

  if (theme === "dark") {
    const accent = isUnavailable ? DARK.muted : GRADE_ON_DARK_HEX[range];
    return {
      textAccent: accent,
      fillAccent: accent,
      pillFillOpacity: state.kind === "rated" ? "0.15" : "0.10",
      pillStrokeOpacity: state.kind === "rated" ? "0.52" : "0.40",
      bg: DARK.ground,
      surface: DARK.raised,
      border: DARK.lineStrong,
      divider: DARK.line,
      fg: DARK.text,
      soft: DARK.soft,
      muted: DARK.muted,
      track: DARK.line,
      tickColor: FROST,
      logoPlate: "#1d2c3a",
    };
  }

  const fillAccent = isUnavailable ? PAPER.muted : GRADE_RADAR_COLORS[range];
  const textAccent = isUnavailable ? PAPER.muted : GRADE_ON_LIGHT_HEX[range];
  return {
    textAccent,
    fillAccent,
    pillFillOpacity: state.kind === "rated" ? "0.11" : "0.08",
    pillStrokeOpacity: state.kind === "rated" ? "0.42" : "0.38",
    bg: "#ffffff",
    surface: PAPER.ground,
    border: PAPER.line,
    divider: "#e5eaee",
    fg: PAPER.text,
    soft: "#33414c",
    muted: PAPER.muted,
    track: "#dde4e9",
    tickColor: "#1e7e96",
    logoPlate: "#ffffff",
  };
}

function renderPharosMark(x: number, y: number, size: number, theme: SafetyBadgeTheme, clipId: string): string {
  const scale = (size / 400).toFixed(4);
  if (theme === "light") {
    return `<g transform="translate(${x} ${y}) scale(${scale})">`
      + `<g clip-path="url(#${clipId})">`
      + `<circle cx="200" cy="200" r="200" fill="${PAPER.text}"/>`
      + `<path fill-rule="evenodd" clip-rule="evenodd" d="${PHAROS_MARK_ON_LIGHT_TOWER}" fill="${PAPER.ground}"/>`
      + `<path d="${PHAROS_MARK_ON_LIGHT_RAYS}" fill="${PAPER.ground}"/>`
      + `</g></g>`;
  }
  return `<g transform="translate(${x} ${y}) scale(${scale})">`
    + `<circle cx="200" cy="200" r="200" fill="${DARK.ground}"/>`
    + `<path d="${PHAROS_MARK_ON_DARK_PATH}" fill="${DARK.text}"/>`
    + `</g>`;
}

function sanitizeLogoDataUri(logoDataUri: string | undefined): string | undefined {
  if (!logoDataUri) return undefined;
  const trimmed = logoDataUri.trim();
  return SAFE_LOGO_DATA_URI.test(trimmed) ? trimmed : undefined;
}

function resolveDistinctName(symbol: string, rawName: string | undefined): string {
  const name = (rawName ?? "").trim();
  if (!name) return "";
  if (symbol && name.toLowerCase() === symbol.toLowerCase()) return "";
  return name;
}

/**
 * Pure SVG Safety Score badge renderer using presentation attributes only
 * (no `<style>` blocks or inline `style=""`). Compatible with strict
 * `default-src 'none'; img-src data:; frame-ancestors 'none'` CSP on both
 * Worker responses and inline page previews.
 */
export function renderSafetyBadgeSvg(
  state: SafetyBadgeState,
  options: SafetyBadgeRenderOptions = {},
): string {
  const style: SafetyBadgeStyle = options.style === "card" ? "card" : "flat";
  const theme: SafetyBadgeTheme = options.theme === "light" ? "light" : "dark";
  const palette = resolvePalette(state, theme);

  const rawSymbol = (state.symbol ?? "").trim().slice(0, 16);
  const symbolEsc = escapeXml(rawSymbol);
  const rawAsOfDate = (state.kind === "rated" || state.kind === "not-rated")
    ? (state.asOfDate ?? "").trim().slice(0, 20)
    : "";

  const dateSuffix = rawAsOfDate ? ` (as of ${rawAsOfDate})` : "";
  const ariaLabel = state.kind === "rated"
    ? `Pharos Safety Score for ${rawSymbol}: grade ${state.grade}, score ${Math.round(state.score)} out of 100${dateSuffix}`
    : state.kind === "tokenized-fund"
      ? `Pharos Safety Score for ${rawSymbol}: Tokenized fund (not graded)`
      : state.kind === "not-rated"
        ? `Pharos Safety Score for ${rawSymbol}: Not Rated${dateSuffix}`
        : rawSymbol
          ? `Pharos Safety Score for ${rawSymbol}: Unavailable`
          : "Pharos Safety Score: Unavailable";
  const ariaEsc = escapeXml(ariaLabel);

  if (style === "flat") {
    const height = 26;
    const leftText = "PHAROS";
    const leftTextWidth = estimateTextWidth(leftText, 10, { bold: true, letterSpacing: 0.7 });
    const leftSectionWidth = 8 + 14 + 6 + leftTextWidth + 9;

    const pillPlain = state.kind === "rated"
      ? `${state.grade} \u00B7 ${Math.round(state.score)}`
      : state.kind === "tokenized-fund"
        ? "Not graded"
        : state.kind === "not-rated"
          ? "NR"
          : "Unavailable";
    const pillEsc = state.kind === "rated"
      ? `${escapeXml(state.grade)} &#xB7; ${Math.round(state.score)}`
      : escapeXml(pillPlain);

    const gradePillWidth = estimateTextWidth(pillPlain, 11, { mono: true, bold: true }) + 14;
    const symbolTextWidth = rawSymbol ? estimateTextWidth(rawSymbol, 11, { bold: true }) : 0;
    const symbolPadLeft = 10;
    const symbolGap = rawSymbol ? 9 : 0;
    const rightSectionWidth = (rawSymbol ? symbolPadLeft + symbolTextWidth + symbolGap : 8) + gradePillWidth + 5;
    const totalWidth = leftSectionWidth + rightSectionWidth;
    const pillX = totalWidth - gradePillWidth - 5;

    const defs: string[] = [
      `<clipPath id="b-clip"><rect x="0.5" y="0.5" width="${totalWidth - 1}" height="${height - 1}" rx="6"/></clipPath>`,
    ];
    if (theme === "light") {
      defs.push(`<clipPath id="pm-clip"><circle cx="200" cy="200" r="200"/></clipPath>`);
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}" role="img" aria-label="${ariaEsc}">`
      + `<title>${ariaEsc}</title>`
      + `<defs>${defs.join("")}</defs>`
      + `<g clip-path="url(#b-clip)">`
      + `<rect x="0" y="0" width="${totalWidth}" height="${height}" fill="${palette.bg}"/>`
      + `<rect x="0" y="0" width="${leftSectionWidth}" height="${height}" fill="${palette.surface}"/>`
      + `<line x1="${leftSectionWidth}" y1="0" x2="${leftSectionWidth}" y2="${height}" stroke="${palette.border}" stroke-width="1"/>`
      + `</g>`
      + `<rect x="0.5" y="0.5" width="${totalWidth - 1}" height="${height - 1}" rx="6" fill="none" stroke="${palette.border}" stroke-width="1"/>`
      + renderPharosMark(8, 6, 14, theme, "pm-clip")
      + `<text x="28" y="13.5" dominant-baseline="central" fill="${palette.fg}" font-family="${SANS_FONT}" font-size="10" font-weight="700" letter-spacing="0.7">${leftText}</text>`
      + (rawSymbol
        ? `<text x="${leftSectionWidth + symbolPadLeft}" y="13.5" dominant-baseline="central" fill="${palette.fg}" font-family="${SANS_FONT}" font-size="11" font-weight="600">${symbolEsc}</text>`
        : "")
      + `<rect x="${pillX}" y="4" width="${gradePillWidth}" height="18" rx="4" fill="${palette.fillAccent}" fill-opacity="${palette.pillFillOpacity}" stroke="${palette.fillAccent}" stroke-opacity="${palette.pillStrokeOpacity}" stroke-width="1"/>`
      + `<text x="${pillX + gradePillWidth / 2}" y="13.5" text-anchor="middle" dominant-baseline="central" fill="${palette.textAccent}" font-family="${MONO_FONT}" font-size="11" font-weight="700">${pillEsc}</text>`
      + `</svg>`;
  }

  // Card style (84px height Pharos Lens card)
  const height = 84;
  const displaySymbol = rawSymbol || "PHAROS";
  const displaySymbolEsc = escapeXml(displaySymbol);
  const distinctName = resolveDistinctName(rawSymbol, state.name);
  const displayName = distinctName
    ? truncateText(distinctName, 148, 11)
    : (!rawSymbol ? "Independent stablecoin analytics" : "");
  const displayNameEsc = escapeXml(displayName);

  const eyebrowRest = rawAsOfDate
    ? `\u00B7 Safety Score \u00B7 ${rawAsOfDate}`
    : "\u00B7 Safety Score";
  const eyebrowRestEsc = escapeXml(eyebrowRest);

  const logoX = 14;
  const logoSize = 36;
  const logoY = 34;
  const logoCx = logoX + logoSize / 2;
  const logoCy = logoY + logoSize / 2;
  const logoPad = 2;
  const logoInnerSize = logoSize - logoPad * 2;
  const textX = logoX + logoSize + 12;

  const isCompactPillState = state.kind === "tokenized-fund" || state.kind === "unavailable";
  const pharosWordWidth = estimateTextWidth("Pharos", 9.5, { bold: true });
  const eyebrowEnd = 30 + pharosWordWidth + 4 + estimateTextWidth(eyebrowRest, 9.5);
  const symbolEnd = textX + estimateTextWidth(displaySymbol, 15.5, { bold: true });
  const nameEnd = displayName ? textX + estimateTextWidth(displayName, 11) : 0;

  const rightZoneWidth = isCompactPillState ? 104 : 74;
  const totalWidth = Math.max(308, Math.max(eyebrowEnd, symbolEnd, nameEnd, 184) + 18 + rightZoneWidth + 14);

  const safeLogo = sanitizeLogoDataUri(state.logoDataUri);
  const defs: string[] = [];
  if (theme === "light") {
    defs.push(`<clipPath id="pm-clip"><circle cx="200" cy="200" r="200"/></clipPath>`);
  }
  if (safeLogo) {
    defs.push(`<clipPath id="coin-clip"><circle cx="${logoCx}" cy="${logoCy}" r="${logoInnerSize / 2}"/></clipPath>`);
  }

  let avatarMarkup: string;
  if (safeLogo) {
    avatarMarkup =
      `<circle cx="${logoCx}" cy="${logoCy}" r="${logoSize / 2 - 0.5}" fill="${palette.logoPlate}" stroke="${palette.border}" stroke-width="1"/>`
      + `<image x="${logoX + logoPad}" y="${logoY + logoPad}" width="${logoInnerSize}" height="${logoInnerSize}" href="${safeLogo}" clip-path="url(#coin-clip)" preserveAspectRatio="xMidYMid meet"/>`;
  } else {
    const letters = displaySymbol.replace(/[^A-Za-z0-9]/g, "").slice(0, 4).toUpperCase() || "?";
    const monogramSize = letters.length <= 2 ? 13 : letters.length === 3 ? 11 : 9;
    avatarMarkup =
      `<circle cx="${logoCx}" cy="${logoCy}" r="${logoSize / 2 - 0.5}" fill="${palette.surface}" stroke="${palette.border}" stroke-width="1.25" stroke-dasharray="3 2.5"/>`
      + `<text x="${logoCx}" y="${logoCy + 0.5}" text-anchor="middle" dominant-baseline="central" fill="${palette.soft}" font-family="${MONO_FONT}" font-size="${monogramSize}" font-weight="700">${escapeXml(letters)}</text>`;
  }

  let rightMarkup: string;
  if (!isCompactPillState) {
    const lensCx = totalWidth - 14 - rightZoneWidth / 2;
    const lensCy = height / 2;
    const outerR = 30;
    const ringR = 23.5;

    const ticks: string[] = [];
    for (let i = 0; i < 24; i += 1) {
      const angle = (i / 24) * Math.PI * 2 - Math.PI / 2;
      const cardinal = i % 6 === 0;
      const inner = outerR - (cardinal ? 2.5 : 1.2);
      const outer = outerR + (cardinal ? 2.8 : 1.3);
      const x1 = (lensCx + inner * Math.cos(angle)).toFixed(1);
      const y1 = (lensCy + inner * Math.sin(angle)).toFixed(1);
      const x2 = (lensCx + outer * Math.cos(angle)).toFixed(1);
      const y2 = (lensCy + outer * Math.sin(angle)).toFixed(1);
      const opacity = cardinal ? (theme === "dark" ? "0.8" : "0.68") : (theme === "dark" ? "0.28" : "0.24");
      ticks.push(
        `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${palette.tickColor}" stroke-opacity="${opacity}" stroke-width="${cardinal ? "1.3" : "1"}" stroke-linecap="round"/>`,
      );
    }

    const circumference = Number((2 * Math.PI * ringR).toFixed(2));
    let ringMarkup: string;
    let gradeText: string;
    let subText: string;
    let subFontSize: string;

    if (state.kind === "rated") {
      const clampedScore = Math.max(0, Math.min(100, Math.round(state.score)));
      const dashLen = Number(((circumference * clampedScore) / 100).toFixed(2));
      ringMarkup =
        `<circle cx="${lensCx}" cy="${lensCy}" r="${ringR}" fill="${palette.surface}" stroke="${palette.track}" stroke-width="2.5"/>`
        + (dashLen > 0
          ? `<circle cx="${lensCx}" cy="${lensCy}" r="${ringR}" fill="none" stroke="${palette.textAccent}" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="${dashLen} ${circumference}" transform="rotate(-90 ${lensCx} ${lensCy})"/>`
          : "");
      gradeText = escapeXml(state.grade);
      subText = `${clampedScore}/100`;
      subFontSize = "8.5";
    } else {
      ringMarkup = `<circle cx="${lensCx}" cy="${lensCy}" r="${ringR}" fill="${palette.surface}" stroke="${palette.muted}" stroke-opacity="0.6" stroke-width="1.5" stroke-dasharray="4 3"/>`;
      gradeText = "NR";
      subText = "Not rated";
      subFontSize = "7.5";
    }

    rightMarkup =
      `<circle cx="${lensCx}" cy="${lensCy}" r="${outerR}" fill="none" stroke="${palette.divider}" stroke-width="1"/>`
      + ticks.join("")
      + ringMarkup
      + `<text x="${lensCx}" y="${lensCy - 4.5}" text-anchor="middle" dominant-baseline="central" fill="${palette.textAccent}" font-family="${MONO_FONT}" font-size="15.5" font-weight="700">${gradeText}</text>`
      + `<text x="${lensCx}" y="${lensCy + 10.5}" text-anchor="middle" dominant-baseline="central" fill="${palette.muted}" font-family="${MONO_FONT}" font-size="${subFontSize}" font-weight="600">${subText}</text>`;
  } else {
    const boxW = rightZoneWidth;
    const boxH = 44;
    const boxX = totalWidth - 14 - boxW;
    const boxY = Math.round((height - boxH) / 2);
    const headline = state.kind === "tokenized-fund" ? "Not graded" : "Unavailable";
    const subLabel = state.kind === "tokenized-fund" ? "Tokenized fund" : "Grade paused";

    rightMarkup =
      `<rect x="${boxX}" y="${boxY}" width="${boxW}" height="${boxH}" rx="8" fill="${palette.surface}" stroke="${palette.muted}" stroke-opacity="0.55" stroke-width="1.25" stroke-dasharray="4 3"/>`
      + `<text x="${boxX + boxW / 2}" y="${boxY + 16}" text-anchor="middle" dominant-baseline="central" fill="${palette.textAccent}" font-family="${MONO_FONT}" font-size="11" font-weight="700">${headline}</text>`
      + `<text x="${boxX + boxW / 2}" y="${boxY + 31}" text-anchor="middle" dominant-baseline="central" fill="${palette.muted}" font-family="${MONO_FONT}" font-size="9" font-weight="500">${subLabel}</text>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}" role="img" aria-label="${ariaEsc}">`
    + `<title>${ariaEsc}</title>`
    + (defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "")
    + `<rect x="0.5" y="0.5" width="${totalWidth - 1}" height="${height - 1}" rx="12" fill="${palette.bg}" stroke="${palette.border}" stroke-width="1"/>`
    + renderPharosMark(14, 11, 12, theme, "pm-clip")
    + `<text x="30" y="17.5" dominant-baseline="central" fill="${palette.fg}" font-family="${SANS_FONT}" font-size="9.5" font-weight="700">Pharos</text>`
    + `<text x="${30 + pharosWordWidth + 4}" y="17.5" dominant-baseline="central" fill="${palette.muted}" font-family="${SANS_FONT}" font-size="9.5" font-weight="500">${eyebrowRestEsc}</text>`
    + avatarMarkup
    + (displayName
      ? `<text x="${textX}" y="44.5" dominant-baseline="central" fill="${palette.fg}" font-family="${SANS_FONT}" font-size="15.5" font-weight="700">${displaySymbolEsc}</text>`
        + `<text x="${textX}" y="61" dominant-baseline="central" fill="${palette.muted}" font-family="${SANS_FONT}" font-size="11" font-weight="500">${displayNameEsc}</text>`
      : `<text x="${textX}" y="52.5" dominant-baseline="central" fill="${palette.fg}" font-family="${SANS_FONT}" font-size="16" font-weight="700">${displaySymbolEsc}</text>`)
    + rightMarkup
    + `</svg>`;
}
