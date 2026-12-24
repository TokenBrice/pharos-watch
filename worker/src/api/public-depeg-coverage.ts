import { parseJson } from "../lib/json-parse";

export function publicDepegCoverageJson(priceCoverageJson: string | null): string | null {
  if (priceCoverageJson?.includes('"referenceHold"')) {
    const decoded = parseJson(priceCoverageJson);
    if (
      decoded.ok &&
      decoded.value != null &&
      typeof decoded.value === "object" &&
      !Array.isArray(decoded.value) &&
      "referenceHold" in decoded.value
    ) {
      const { referenceHold: _referenceHold, ...coverage } = decoded.value as Record<string, unknown>;
      priceCoverageJson = JSON.stringify(coverage);
    }
  }
  return priceCoverageJson;
}
