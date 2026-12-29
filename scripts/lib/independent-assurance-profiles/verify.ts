import { isDeepStrictEqual } from "node:util";
import type { IndependentAssuranceManifest, IndependentAssuranceProduct } from "@shared/lib/independent-assurance";
import type { CompilerProfile } from "./shared";

export function verifyAssuranceRegistry(
  profiles: Partial<Record<IndependentAssuranceProduct, CompilerProfile>>,
  sources: Partial<Record<IndependentAssuranceProduct, unknown>>,
): string[] {
  const differences: string[] = [];
  const products = new Set([...Object.keys(profiles), ...Object.keys(sources)] as IndependentAssuranceProduct[]);
  for (const product of products) {
    if (!profiles[product]) differences.push(`No offline compiler profile for ${product}`);
    if (!sources[product]) differences.push(`No reviewed manifest for ${product}`);
    if (profiles[product] && profiles[product].product !== product) differences.push(`Offline profile ${product}.product differs from registry key`);
  }
  return differences;
}

/** Compare independent review pins, never infer them from the artifact being checked. */
export function verifyAssuranceProfile(
  product: IndependentAssuranceProduct,
  profile: CompilerProfile,
  manifest: IndependentAssuranceManifest,
): string[] {
  const differences: string[] = [];
  function compare(field: string, actual: unknown, reviewed: unknown) {
    if (isDeepStrictEqual(actual, reviewed)) return;
    const display = (value: unknown) => field.endsWith("Url") && typeof value === "string"
      ? value.split("?")[0] : JSON.stringify(value) ?? "<missing>";
    differences.push(`Offline profile ${product}.${field} differs from reviewed manifest (${display(actual)} vs ${display(reviewed)})`);
  }

  for (const field of [
    "product", "profile", "officialIndexUrl", "reportUrl", "reportDate", "reportAsOf", "reportTimeZone",
    "reportIssuedAt", "attestor", "attestorIdentification", "engagement", "conclusion", "unit", "nativeQuantityBasis",
    "reportedAssetTotal", "computedAssetTotal", "reportedLiabilityTotal",
  ] as const) compare(field, profile[field], manifest[field]);

  for (const [key, rows, amounts] of [
    ["assets", profile.assetRows, manifest.assets],
    ["liabilities", profile.liabilityRows, manifest.liabilities],
    ["adjustments", profile.adjustments ?? [], manifest.adjustments ?? []],
  ] as const) {
    compare(`${key}.length`, rows.length, amounts.length);
    for (const [index, row] of rows.entries()) {
      const reviewed = amounts[index];
      if (!reviewed) continue;
      for (const field of ["code", "label", "treatment", "kind", "alreadyNettedIntoAssets"] as const) {
        compare(`${key}[${index}].${field}`, Reflect.get(row, field), Reflect.get(reviewed, field));
      }
    }
  }
  const image = profile.reviewedImageExtraction;
  if (image) {
    compare("reportSha256", image.reportSha256, manifest.reportSha256);
    compare("reportByteLength", image.reportByteLength, manifest.reportByteLength);
    for (const key of ["tool", "normalizedTextSha256", "pageCount"] as const) {
      compare(`extraction.${key}`, image[key], manifest.extraction[key]);
    }
  }
  return differences;
}
