import { existsSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PUBLIC_DIR = resolve(REPO_ROOT, "public");

// Logo plate decisions are made from the transcoded RGBA raster, never from
// source markup. The annulus avoids transparent square corners while still
// distinguishing a full-bleed circular tile from a shaped mark.
const LOGO_ANNULUS_INNER_RADIUS = 0.72;
const LOGO_ANNULUS_OUTER_RADIUS = 0.94;
const LOGO_OPAQUE_ALPHA_FLOOR = 0.9;
const LOGO_FULL_BLEED_OPAQUE_RATIO = 0.9;
const LOGO_VISIBLE_ALPHA_FLOOR = 0.1;
const LOGO_LIGHT_LUMINANCE_FLOOR = 0.82;
const LOGO_LIGHT_INK_RATIO = 0.7;
const LOGO_DARK_INK_LUMINANCE_CEILING = 0.25;
const LOGO_DARK_INK_RATIO = 0.5;

export type LogoPlate = "none" | "light" | "dark";

export interface LogoRenderData {
  dataUri: string;
  plate: LogoPlate;
}

export function classifyLogoPlate(rgba: Uint8Array, width: number, height: number): LogoPlate {
  let annulusPixels = 0;
  let opaqueAnnulusPixels = 0;
  let visibleWeight = 0;
  let lightInkWeight = 0;
  let darkInkWeight = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const alpha = rgba[index + 3] / 255;
      const normalizedX = (x + 0.5 - width / 2) / (width / 2);
      const normalizedY = (y + 0.5 - height / 2) / (height / 2);
      const normalizedRadius = Math.hypot(normalizedX, normalizedY);
      if (normalizedRadius >= LOGO_ANNULUS_INNER_RADIUS && normalizedRadius <= LOGO_ANNULUS_OUTER_RADIUS) {
        annulusPixels += 1;
        if (alpha >= LOGO_OPAQUE_ALPHA_FLOOR) opaqueAnnulusPixels += 1;
      }
      if (alpha < LOGO_VISIBLE_ALPHA_FLOOR) continue;
      const luminance = (0.2126 * rgba[index] + 0.7152 * rgba[index + 1] + 0.0722 * rgba[index + 2]) / 255;
      visibleWeight += alpha;
      if (luminance >= LOGO_LIGHT_LUMINANCE_FLOOR) lightInkWeight += alpha;
      if (luminance < LOGO_DARK_INK_LUMINANCE_CEILING) darkInkWeight += alpha;
    }
  }

  const opaqueAnnulusRatio = annulusPixels > 0 ? opaqueAnnulusPixels / annulusPixels : 0;
  if (opaqueAnnulusRatio >= LOGO_FULL_BLEED_OPAQUE_RATIO) return "light";
  const lightInkRatio = visibleWeight > 0 ? lightInkWeight / visibleWeight : 0;
  if (lightInkRatio >= LOGO_LIGHT_INK_RATIO) return "dark";
  // A shaped mark drawn mostly in dark ink vanishes on the midnight field, so
  // it gets the light plate a full-bleed tile already carries.
  const darkInkRatio = visibleWeight > 0 ? darkInkWeight / visibleWeight : 0;
  return darkInkRatio >= LOGO_DARK_INK_RATIO ? "light" : "none";
}

export async function loadLogoDataUri(publicLogoPath: string, sizePx: number): Promise<LogoRenderData | null> {
  const filePath = resolve(PUBLIC_DIR, `.${publicLogoPath}`);
  if (!existsSync(filePath)) return null;
  try {
    // SVG sources rasterize at their intrinsic size unless the density is
    // raised to cover the target; probe the metadata so tiny viewBoxes
    // (e.g. a 16px USDC svg) still yield crisp 2x rasters at bubble scale.
    const meta = await sharp(filePath).metadata();
    const srcW = meta.width ?? 64;
    const srcH = meta.height ?? 64;
    const srcDim = Math.max(srcW, srcH);
    const target = sizePx * 2;
    const density = Math.min(9600, Math.max(144, Math.ceil((72 * target) / srcDim)));
    // Square artwork — most of the set — keeps filling the disc edge to edge.
    // Non-square sources (USDT's 339x295 hexagon at -13%, XAUT at -19%, FRAX
    // at -35%) must be letterboxed with an inset instead: "cover" crops the
    // square out of the box and the circle clip then exposes the flat top and
    // pointed bottom as white wedges.
    const pipeline = sharp(filePath, { density });
    let raster: ReturnType<typeof sharp>;
    if (Math.abs(srcW / srcH - 1) <= 0.03) {
      raster = pipeline.resize(target, target, { fit: "cover" });
    } else {
      // A letterboxed source is already tangent to the inscribed circle at its
      // widest axis, so the inset only needs to cover anti-aliasing: at 8% the
      // hero bubble floated in a visible halo.
      const pad = Math.max(1, Math.round(target * 0.02));
      const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
      raster = pipeline
        .resize(target - pad * 2, target - pad * 2, { fit: "contain", background: transparent })
        .extend({ top: pad, bottom: pad, left: pad, right: pad, background: transparent });
    }
    const [png, sampled] = await Promise.all([
      raster.clone().png().toBuffer(),
      raster.clone().ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    ]);
    return {
      dataUri: `data:image/png;base64,${png.toString("base64")}`,
      plate: classifyLogoPlate(sampled.data, sampled.info.width, sampled.info.height),
    };
  } catch {
    return null;
  }
}
