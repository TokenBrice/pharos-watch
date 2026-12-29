import { expect, it } from "vitest";
import { getIndependentAssuranceManifest } from "@shared/lib/independent-assurance";
import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { getReserveAdapter } from "../index";
import { USDA_INDEPENDENT_ASSURANCE_PROFILE } from "../usda-independent-assurance";
import { fiddReportDate } from "../fidd-independent-assurance";

it("dates the reviewed USDA and FIDD links from their issuer formats", () => {
  const usda = getIndependentAssuranceManifest("USDA");
  expect(USDA_INDEPENDENT_ASSURANCE_PROFILE.reportDateFromCandidate(usda.reportUrl, "")).toBe(usda.reportDate);
  const fidd = getIndependentAssuranceManifest("FIDD");
  expect(fiddReportDate(fidd.reportUrl, `FIDD report year:${fidd.reportDate.slice(0, 4)}`)).toBe(fidd.reportDate);
});

it.each([
  ["usda-anzens", "usda-independent-assurance", "USDA"],
  ["gusd-gemini", "gemini-independent-assurance", "GUSD"],
  ["fidd-fidelity", "fidd-independent-assurance", "FIDD"],
] as const)("keeps %s bound to its reviewed index and rejects unknown params before I/O", async (id, key, product) => {
  const coin = ACTIVE_STABLECOINS.find((entry) => entry.id === id)!;
  const config = coin.liveReservesConfig!;
  expect(config.adapter).toBe(key);
  expect(config.inputs.primary).toMatchObject({ url: getIndependentAssuranceManifest(product).officialIndexUrl });
  await expect(getReserveAdapter(key)!.fetch(coin, {
    ...config, params: { ...config.params, unknownField: true },
  }, new AbortController().signal)).rejects.toThrow("adapter params invalid");
});
