import { describe, expect, it, afterEach, vi } from "vitest";
import type { Donation } from "@shared/lib/funding/schema";
import type { ReportCardGrade } from "@shared/types/report-card-grade";
import { checkDonorWallet, projectWalletDonation, donorKeyGradesFromResponse, resolveDonorWalletGrades } from "@/lib/donor-wallet-check";
import { PHAROS_WEB_ACCEPT_MARKER } from "@shared/lib/request-source-marker";
import {
  DONOR_CLAIM_SIWE_DOMAIN,
  DONOR_CLAIM_SIWE_URI,
  buildDonorClaimSiweMessage,
} from "@shared/lib/donor-key-claim";
import { DONOR_API_KEY_RATE_LIMIT_PER_MINUTE } from "@shared/lib/ops-limits";
import { jsonResponse } from "@shared/test-utils/mock-fetch";
import { claimDonorKey, hexUtf8 } from "../donor-key-claim-client";
import type { DonorKeyQualifyingStablecoin } from "@shared/lib/funding/donor-eligibility";
import {
  buildDonorKeyQualifyingCoins,
  summarizeCountingCoinNames,
  type DonorKeyGradeLookup,
} from "@/lib/donor-key-qualifying-coins";

const DONOR = "0x00000000000000000000000000000000000000aa";
const GIVETH_POOL = "0x00000000000000000000000000000000000000bb";

// Ethereum token contracts for the symbols these fixtures use; ETH is native.
const ETHEREUM_TOKEN: Record<string, string | null> = {
  USDC: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  USDT: "0xdac17f958d2ee523a2206206994597c13d831ec7",
  DAI: "0x6b175474e89094c44da98b954eedeac495271d0f",
  USDGLO: "0x4f604735c1cf31399c6e711d5962b2b3e0225ad3",
  ETH: null,
};

let rowKey = 0;
function donation(overrides: Partial<Donation> & { asset_symbol: string }) {
  return projectWalletDonation({
    chain: "ethereum",
    tx_hash: "0x" + "a".repeat(64),
    transfer_discriminator: `log:${rowKey}`,
    block_timestamp: 1_780_000_000,
    from_address: DONOR,
    display: "donor",
    kind: "community",
    token_address: ETHEREUM_TOKEN[overrides.asset_symbol] ?? null,
    amount_decimal: 1,
    usd_at_receipt: 1,
    price_note: "stablecoin-par",
    ...overrides,
  }, rowKey++);
}

const GRADES = new Map<string, ReportCardGrade>([
  ["usdc-circle", "A"],
  ["usdt-tether", "B-"],
  ["usdglo-glo", "C"],
]);

describe("donor wallet check", () => {
  it("treats exactly the threshold as eligible and a cent under as short, matching the address in any case", () => {
    const ledger = [
      donation({ asset_symbol: "USDC", usd_at_receipt: 6 }),
      donation({ asset_symbol: "USDT", usd_at_receipt: 4 }),
    ];
    const revenue = donation({ asset_symbol: "USDC", kind: "revenue", usd_at_receipt: 20 });
    expect(Object.keys(revenue)).toEqual(["key", "chain", "token_address", "from_address", "kind", "asset_symbol", "usd_at_receipt"]);
    const upper = `0x${DONOR.slice(2).toUpperCase()}`;

    const result = checkDonorWallet(upper, [...ledger, revenue], GRADES);
    expect(result).toMatchObject({ verdict: "eligible", qualifyingUsd: 10, rows: [{}, {}, { status: "revenue" }] });
    expect(new Set(result.rows.map((row) => row.key)).size).toBe(3);

    const under = [donation({ asset_symbol: "USDC", usd_at_receipt: 9.99 })];
    expect(checkDonorWallet(DONOR, under, GRADES).verdict).toBe("short");
  });

  it("never counts pool rows, out-of-band grades or unlisted tokens", () => {
    const ledger = [
      donation({ from_address: GIVETH_POOL, kind: "pool", asset_symbol: "USDC", usd_at_receipt: 50 }),
      donation({ asset_symbol: "USDGLO", usd_at_receipt: 20 }),
      donation({ asset_symbol: "ETH", usd_at_receipt: 30 }),
    ];

    expect(checkDonorWallet(GIVETH_POOL, ledger, GRADES)).toMatchObject({
      verdict: "short",
      qualifyingUsd: 0,
      rows: [{ status: "pool" }],
    });
    expect(checkDonorWallet(DONOR, ledger, GRADES).rows.map((row) => row.status)).toEqual([
      "grade-outside-band",
      "not-qualifying",
    ]);
  });

  it("reports unconfirmed, never short, when missing grades could reach the threshold or grades are unavailable", () => {
    const ledger = [
      donation({ asset_symbol: "USDC", usd_at_receipt: 4 }),
      donation({ asset_symbol: "DAI", usd_at_receipt: 6 }),
    ];

    expect(checkDonorWallet(DONOR, ledger, GRADES)).toMatchObject({ verdict: "unconfirmed", qualifyingUsd: 4 });
    expect(checkDonorWallet(DONOR, [donation({ asset_symbol: "ETH", usd_at_receipt: 1 })], null).verdict).toBe(
      "unconfirmed",
    );
    expect(checkDonorWallet(DONOR, [], null).verdict).toBe("no-donations");
  });

  const RESPONSE = {
    schemaVersion: 1 as const,
    model: "v9" as const,
    methodologyVersion: "9.0",
    asOfSec: 1_780_000_000,
    updatedAt: 1_780_000_000,
    publicationStatus: "current" as const,
    grades: [{ id: "usdc-circle", score: 90, grade: "A" as const, ratingStatus: "rated" as const, partialEvidence: null }],
  };
  it("keeps technical-gap donations unconfirmed instead of declaring the grade ineligible", () => {
    const grades = donorKeyGradesFromResponse({ ...RESPONSE, grades: [{
      id: "usdc-circle", score: null, grade: null, ratingStatus: "pipeline-gap",
      partialEvidence: { reasonCode: "partial-evidence-pipeline-gap", excludedPillars: ["backing", "exit"], causes: ["A"] },
    }] }, RESPONSE.updatedAt);
    expect(checkDonorWallet(DONOR, [donation({ asset_symbol: "USDC", usd_at_receipt: 25 })], grades))
      .toMatchObject({ verdict: "unconfirmed", qualifyingUsd: 0, rows: [{ status: "grade-unavailable" }] });
  });

  it.each([
    [7_200, "current", false, "ready"],
    [7_201, "current", false, "unavailable"],
    [-1, "current", false, "unavailable"],
    [NaN, "current", false, "unavailable"],
    [0, "held", false, "held"],
    [0, "current", true, "unavailable"],
  ] as const)("rechecks cached grades at age %s, status %s, refresh failure %s", (age, publicationStatus, isError, expected) => {
    const data = { ...RESPONSE, publicationStatus, updatedAt: RESPONSE.updatedAt - age };
    const { state, gradesById } = resolveDonorWalletGrades({ data, isError, isLoading: false }, RESPONSE.updatedAt);
    expect(state).toBe(expected);
    const ready = expected === "ready";
    expect(gradesById?.get("usdc-circle") ?? null).toBe(ready ? "A" : null);
    const ledger = [donation({ asset_symbol: "USDC", usd_at_receipt: 25 })];
    expect(checkDonorWallet(DONOR, ledger, gradesById)).toMatchObject({
      verdict: ready ? "eligible" : "unconfirmed", qualifyingUsd: ready ? 25 : 0,
    });
  });
});

describe("Donor key claim client", () => {
  const ADDRESS = "0xAa7A9d80971e58641442774C373C94AAFEe87d66";
  const SIGNATURE = `0x${"ab".repeat(65)}`;

  function issuedPayload(): Record<string, unknown> {
    return {
      status: "issued",
      token: "ak_live_donor_secret",
      key: {
        keyPrefix: "ak_live",
        maskedToken: "ak_live_****",
        tier: "donor",
        rateLimitPerMinute: DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
        expiresAt: null,
      },
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("hexUtf8", () => {
    it("encodes multi-byte characters as their UTF-8 bytes", () => {
      // "é" is two bytes in UTF-8; a charCode-based encoder would emit "0xe9".
      expect(hexUtf8("é")).toBe("0xc3a9");
    });

    it("round-trips a signed claim message through TextDecoder", () => {
      const message = buildDonorClaimSiweMessage({
        address: ADDRESS,
        nonce: "abcd1234abcd1234",
        issuedAt: new Date("2026-09-07T12:00:00.000Z"),
      });
      const bytes = Uint8Array.from(
        hexUtf8(message).slice(2).match(/.{2}/g) ?? [],
        (pair) => Number.parseInt(pair, 16),
      );

      expect(new TextDecoder().decode(bytes)).toBe(message);
    });
  });

  describe("buildDonorClaimSiweMessage as the page builds it", () => {
    it("binds the domain, URI, address, nonce, and a five-minute window", () => {
      const issuedAt = new Date("2026-09-07T12:00:00.000Z");
      const message = buildDonorClaimSiweMessage({ address: ADDRESS, nonce: "abcd1234abcd1234", issuedAt });

      expect(message.startsWith(`${DONOR_CLAIM_SIWE_DOMAIN} wants you to sign in with your Ethereum account:\n${ADDRESS}\n`)).toBe(true);
      expect(message).toContain(`URI: ${DONOR_CLAIM_SIWE_URI}`);
      expect(message).toContain("Nonce: abcd1234abcd1234");
      expect(message).toContain("Issued At: 2026-09-07T12:00:00.000Z");
      expect(message).toContain("Expiration Time: 2026-09-07T12:05:00.000Z");
    });
  });

  describe("claimDonorKey", () => {
    it("posts the signed message and returns the issued key", async () => {
      const body = issuedPayload();
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse(body, 201));

      await expect(claimDonorKey({ message: "siwe", signature: SIGNATURE })).resolves.toEqual(body);

      const [path, init] = fetchSpy.mock.calls[0] ?? [];
      expect(String(path)).toContain("/api/donor-key-claims");
      expect(new Headers((init as RequestInit | undefined)?.headers).get("Accept")).toContain(PHAROS_WEB_ACCEPT_MARKER);
      expect((init as RequestInit | undefined)?.method).toBe("POST");
      expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
      expect(JSON.parse(init?.body as string)).toEqual({ message: "siwe", signature: SIGNATURE });
    });

    it("surfaces the ledger timestamp from a 403 ineligible body", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        jsonResponse({ error: "Wallet is not eligible.", reason: "ineligible", ledgerUpdatedAt: 1788681300, qualifyingUsd: 4.25, countedAssets: ["USDC"] }, 403),
      );

      await expect(claimDonorKey({ message: "siwe", signature: SIGNATURE })).rejects.toMatchObject({
        name: "DonorKeyClaimError",
        status: 403,
        message: "Wallet is not eligible.",
        ledgerUpdatedAt: 1788681300,
        reason: "ineligible",
        qualifyingUsd: 4.25,
        countedAssets: ["USDC"],
      });
    });

    it("falls back to a status message when the error body is not JSON", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("gateway down", { status: 503 }));

      await expect(claimDonorKey({ message: "siwe", signature: SIGNATURE })).rejects.toMatchObject({
        status: 503,
        message: "Request failed with status 503",
      });
    });

    it("rejects a success body that does not match the response contract", async () => {
      const payload = issuedPayload();
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        // An extension must never carry a token.
        jsonResponse({ ...payload, status: "extended" }, 200),
      );

      await expect(claimDonorKey({ message: "siwe", signature: SIGNATURE })).rejects.toThrow();
    });
  });
});

function allowlist(labels: readonly string[]): DonorKeyQualifyingStablecoin[] {
  return labels.map((label) => ({ symbol: label.toUpperCase(), label, stablecoinId: `${label.toLowerCase()}-issuer`, contracts: {} }));
}

function lookupFrom(gradesByLabel: Readonly<Record<string, ReportCardGrade>>): DonorKeyGradeLookup {
  return (stablecoinId) => {
    const grade = gradesByLabel[stablecoinId.replace(/-issuer$/, "")];
    return grade ? { grade, score: 70 } : null;
  };
}

describe("donor key qualifying coins", () => {
  it("counts A and B bands with modifiers, keeps other grades outside the band, and marks missing grades unavailable, in list order", () => {
    const grades: Record<string, ReportCardGrade> = {
      zeta: "B-",
      alpha: "C+",
      mid: "A+",
      nr: "NR",
      bee: "B+",
      dee: "D",
      eff: "F",
      aye: "A-",
      cee: "C",
    };
    const labels = ["zeta", "alpha", "missing", "mid", "nr", "bee", "dee", "eff", "aye", "cee"];

    const coins = buildDonorKeyQualifyingCoins(allowlist(labels), lookupFrom(grades));

    expect(coins.map((coin) => [coin.label, coin.grade, coin.status])).toEqual([
      ["zeta", "B-", "counts"],
      ["alpha", "C+", "outside-band"],
      ["missing", null, "unavailable"],
      ["mid", "A+", "counts"],
      ["nr", "NR", "outside-band"],
      ["bee", "B+", "counts"],
      ["dee", "D", "outside-band"],
      ["eff", "F", "outside-band"],
      ["aye", "A-", "counts"],
      ["cee", "C", "outside-band"],
    ]);
    expect(coins[2]).toMatchObject({ stablecoinId: "missing-issuer", score: null });
    expect(summarizeCountingCoinNames(coins)).toBe("zeta, mid, bee, and aye");
  });
});
