/**
 * Catalog-free worker runtime for evergreen social preview PNG rendering.
 * Kept separate from `social-preview-build.ts` so `worker_threads` never load
 * `social-card-catalog.ts`, `route-capabilities.ts`, or registry modules.
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { SOCIAL_PREVIEW_WIDTH } from "../../shared/lib/social-preview";
import { assertSocialPreviewPng } from "../../shared/lib/social-preview-asset";
import type { SocialCardLogo } from "../../shared/lib/social-card/parts";
import type { SocialCardSpec } from "../../shared/lib/social-card/spec";
import { createSocialCardMeasurer, type HarfBuzzApi } from "../../shared/lib/social-card/text";
import { SOCIAL_CARD_FONTS, type SocialCardFace } from "../../shared/lib/social-card/tokens";
import { atomicWriteFileSync } from "./atomic-artifact-write.mts";
import { renderSvgPngWithResvg } from "./og-resvg-render.mts";
import { renderSocialCardSvg, type SocialCardRenderAssets } from "./social-card-render";

const WARN_BYTES = 300_000;
const MAX_BYTES = 500_000;
const FONT_FACES = Object.keys(SOCIAL_CARD_FONTS) as SocialCardFace[];

export interface SocialPreviewCardTask {
  url: string;
  spec: SocialCardSpec;
}

export interface SocialPreviewWorkerPayload {
  repoRoot: string;
  /** Resolved target directory for PNG writes; omitted when returning PNG buffers in memory. */
  outputDir?: string;
  background: string;
  fontBuffersByFace: readonly Uint8Array[];
  resvgFontBuffers: readonly Uint8Array[];
  logos: readonly (readonly [string, SocialCardLogo])[];
  tasks: readonly SocialPreviewCardTask[];
}

export interface SocialPreviewWorkerResult {
  rendered: number;
  warnings: { url: string; message: string }[];
  buffers?: [string, Uint8Array][];
}

/** Every preview PNG: exactly 1200×630, well formed, and inside the WhatsApp-safe size budget. */
export function admitSocialPreviewPng(
  bytes: Uint8Array,
  label: string,
  onWarn: (message: string) => void = console.warn,
): void {
  assertSocialPreviewPng(bytes);
  const kilobytes = Math.round(bytes.byteLength / 1000);
  if (bytes.byteLength > MAX_BYTES) throw new Error(`Social preview exceeds ${MAX_BYTES / 1000} KB: ${label} (${kilobytes} KB)`);
  if (bytes.byteLength > WARN_BYTES) onWarn(`Social preview exceeds ${WARN_BYTES / 1000} KB: ${label} (${kilobytes} KB)`);
}

export function outputPathForPreviewUrl(outputDir: string, url: string): string {
  if (!url.startsWith("/og/v2/")) throw new Error(`Unexpected social preview URL: ${url}`);
  const filename = url.slice("/og/v2/".length);
  if (!filename || filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
    throw new Error(`Unsafe social preview filename in URL: ${url}`);
  }
  return resolve(outputDir, filename);
}

export function buildWorkerRenderAssets(
  hb: HarfBuzzApi,
  fontBuffersByFace: readonly Uint8Array[],
  logos: readonly (readonly [string, SocialCardLogo])[],
): SocialCardRenderAssets {
  if (fontBuffersByFace.length !== FONT_FACES.length) {
    throw new Error(`Expected ${FONT_FACES.length} social card font buffers, received ${fontBuffersByFace.length}`);
  }
  const bytesByFace = Object.fromEntries(
    FONT_FACES.map((face, index) => {
      const raw = fontBuffersByFace[index]!;
      return [face, Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)];
    }),
  ) as Record<SocialCardFace, Buffer>;
  return {
    measure: createSocialCardMeasurer(hb, bytesByFace),
    logos: new Map(logos),
    fonts: FONT_FACES.map((face) => ({
      name: SOCIAL_CARD_FONTS[face].family,
      data: bytesByFace[face],
      weight: SOCIAL_CARD_FONTS[face].weight,
      style: SOCIAL_CARD_FONTS[face].style,
    })),
    fontBuffers: FONT_FACES.map((face) => new Uint8Array(bytesByFace[face])),
  };
}

/** Worker-thread entrypoint: renders one partition of missing drawn cards with preloaded fonts and logos. */
export async function renderSocialPreviewWorkerBatch(payload: SocialPreviewWorkerPayload): Promise<SocialPreviewWorkerResult> {
  const hb = await (createRequire(import.meta.url)("harfbuzzjs") as Promise<HarfBuzzApi>);
  const assets = buildWorkerRenderAssets(hb, payload.fontBuffersByFace, payload.logos);
  const resvgFontBuffers = payload.resvgFontBuffers.map((raw) => new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  const warnings: { url: string; message: string }[] = [];
  const buffers: [string, Uint8Array][] | undefined = payload.outputDir === undefined ? [] : undefined;
  for (const { url, spec } of payload.tasks) {
    const svg = await renderSocialCardSvg(spec, assets);
    const bytes = await renderSvgPngWithResvg({
      svg,
      fontBuffers: resvgFontBuffers,
      background: payload.background,
      width: SOCIAL_PREVIEW_WIDTH,
    });
    admitSocialPreviewPng(bytes, url, (message) => warnings.push({ url, message }));
    if (payload.outputDir !== undefined) atomicWriteFileSync(outputPathForPreviewUrl(payload.outputDir, url), bytes);
    else buffers!.push([url, bytes]);
  }
  return buffers ? { rendered: payload.tasks.length, warnings, buffers } : { rendered: payload.tasks.length, warnings };
}
