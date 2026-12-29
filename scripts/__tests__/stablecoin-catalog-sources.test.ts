import { readdirSync, readFileSync, renameSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import {
  STABLECOIN_SOURCE_DOMAIN_FIELDS,
  type StablecoinSourceDomain,
} from "@shared/lib/stablecoins/schema";
import {
  findCanonicalOrderIssues,
  findDuplicateStablecoinIds,
  loadGeneratedPerCoinCoins,
  loadPerCoinStablecoinEntries,
  readMintAuthoritySidecar,
  syncGeneratedPerCoinAsset,
  type StablecoinSourceEntry,
} from "../lib/stablecoin-catalog-sources";
import { createTempRepoTracker } from "./helpers/test-state";
import {
  makeCoin, makeReserves, makeReserveReview, makeCustodyProfile,
  makeMintAuthority, makeGeniusProfile, makeRiskReview,
} from "./stablecoin-catalog.test-support";

const { cleanup, makeRoot: makeTempRoot, writeJson } = createTempRepoTracker("stablecoin-catalog");
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

function makeEntry(id: string, file: string): StablecoinSourceEntry {
  return {
    coin: makeCoin(id),
    file,
    id,
  };
}

afterEach(() => { cleanup(); vi.mocked(renameSync).mockReset(); });

describe("stablecoin catalog source helpers", () => {
  it("detects duplicate IDs across per-coin source files", () => {
    const issues = findDuplicateStablecoinIds([
      makeEntry("usdc-circle", "shared/data/stablecoins/coins/usdc-circle.json"),
      makeEntry("usdc-circle", "shared/data/stablecoins/coins/usdc-circle-copy.json"),
    ]);

    expect(issues).toHaveLength(1);
    expect(issues[0]?.id).toBe("usdc-circle");
    expect(issues[0]?.entries.map((entry) => entry.file)).toEqual([
      "shared/data/stablecoins/coins/usdc-circle.json",
      "shared/data/stablecoins/coins/usdc-circle-copy.json",
    ]);
  });

  it("reports canonical-order duplicates, unknown IDs, and missing tracked IDs", () => {
    const issues = findCanonicalOrderIssues(
      ["alpha-usd", "alpha-usd", "missing-usd"],
      [
        makeEntry("alpha-usd", "shared/data/stablecoins/coins/alpha-usd.json"),
        makeEntry("beta-usd", "shared/data/stablecoins/coins/beta-usd.json"),
      ],
    );

    expect(issues).toEqual({
      duplicateIds: ["alpha-usd"],
      missingIds: ["beta-usd"],
      unknownIds: ["missing-usd"],
    });
  });

  const data = "shared/data/stablecoins";

  function catalog(coin: StablecoinSourceEntry["coin"], domains: Record<string, object> = {}, sidecarId = coin.id) {
    const rootDir = makeTempRoot();
    writeJson(rootDir, `${data}/coins/${coin.id}.json`, coin);
    for (const [domain, fields] of Object.entries(domains)) {
      writeJson(rootDir, `${data}/domains/${domain}/${sidecarId}.json`, { id: sidecarId, ...fields });
    }
    return rootDir;
  }

  it("rejects missing, mismatched, duplicate and orphan mint proof companions", () => {
    const id = "sidecar-usd";
    const mintAuthorityProofs = `mint-authority-proofs/${id}.json`;
    const mintAuthority = makeMintAuthority();
    const source = { mintAuthority, mintAuthorityProofs };
    const proof = JSON.parse(readFileSync(`${data}/domains/mint-authority-proofs/usds-sky.json`, "utf8"));
    const load = (domains: Record<string, object>) => () => loadPerCoinStablecoinEntries(catalog(makeCoin(id), domains));
    expect(load({ "mint-authority": source })).toThrow(/ENOENT/);
    expect(load({ "mint-authority": { ...source, mintAuthorityProofs: "../other.json" } })).toThrow(/same-ID/);
    expect(load({ "mint-authority": source, "mint-authority-proofs": proof })).toThrow(/proof ID mismatch/);
    expect(load({ "mint-authority-proofs": proof })).toThrow(/Orphan mint authority proof/);
    expect(load({ "mint-authority": { mintAuthority: { ...mintAuthority, ...proof.mintAuthority } } }))
      .toThrow(/executionCertificates/);
    expect(load({ "mint-authority": { ...source, mintAuthority: { ...mintAuthority, ...proof.mintAuthority } } }))
      .toThrow(/executionCertificates/);
    expect(load({ "mint-authority": source, "mint-authority-proofs": { mintAuthority: { controls: [] } } }))
      .toThrow(/controls/);
  });

  it("readMintAuthoritySidecar resolves relative paths and enforces joined mint-authority refinements", () => {
    const joined = readMintAuthoritySidecar("shared/data/stablecoins/domains/mint-authority/usds-sky.json");
    expect(joined.id).toBe("usds-sky");
    expect(joined.mintAuthority?.executionCertificates).toBeDefined();
    const daiJoined = readMintAuthoritySidecar("shared/data/stablecoins/domains/mint-authority/dai-makerdao.json");
    expect(daiJoined.mintAuthority?.authorityGraph).toBeDefined();

    const rootDir = makeTempRoot();
    const rawMint = JSON.parse(readFileSync(`${data}/domains/mint-authority/usds-sky.json`, "utf8"));
    const rawProof = JSON.parse(readFileSync(`${data}/domains/mint-authority-proofs/usds-sky.json`, "utf8"));
    writeJson(rootDir, "mint-authority/usds-sky.json", {
      ...rawMint,
      mintAuthority: { ...rawMint.mintAuthority, authorityPosture: "compromised" },
    });
    writeJson(rootDir, "mint-authority-proofs/usds-sky.json", rawProof);

    const prevCwd = process.cwd();
    process.chdir(rootDir);
    try {
      expect(() => readMintAuthoritySidecar("mint-authority/usds-sky.json")).toThrow(/active incident|compromised/i);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("rejects domain-owned base fields even without a sidecar", () => {
    for (const fields of [{ reserves: makeReserves() }, { mintAuthority: makeMintAuthority() },
      { genius: makeGeniusProfile() }, makeRiskReview()]) {
      const root = catalog(makeCoin("sidecar-usd", fields));
      expect(() => loadPerCoinStablecoinEntries(root)).toThrow(/move every .* field completely into/);
    }
  });

  it("merges reserves sidecars into per-coin source entries", () => {
    const reserves = makeReserves();
    const reserveReview = makeReserveReview();
    const custodyProfile = makeCustodyProfile();
    const rootDir = catalog(makeCoin("sidecar-usd"), { reserves: { reserves, reserveReview, custodyProfile } });
    const entries = loadPerCoinStablecoinEntries(rootDir);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.coin.reserves).toEqual(reserves);
    expect(entries[0]?.coin.reserveReview).toEqual(reserveReview);
    expect(entries[0]?.coin.custodyProfile).toEqual(custodyProfile);
    expect(entries[0]?.sidecarFiles).toEqual(["shared/data/stablecoins/domains/reserves/sidecar-usd.json"]);
  });

  it("rejects a review-only reserve sidecar when the merged record has no reserves", () => {
    const rootDir = catalog(makeCoin("review-only-usd"), { reserves: { reserveReview: makeReserveReview() } });
    expect(() => loadPerCoinStablecoinEntries(rootDir)).toThrow(/reserveReview requires a reserve composition/);
  });

  it("merges all research sidecar domains into one stablecoin projection", () => {
    const mintAuthority = makeMintAuthority();
    const genius = makeGeniusProfile();
    const { blacklistabilityReview, oracleRisk, bridgeRouteRisk } = makeRiskReview();
    const rootDir = catalog(makeCoin("sidecar-usd"), {
      "mint-authority": { mintAuthority },
      compliance: { mica: { status: "out-of-scope" }, genius },
      "risk-review": { blacklistabilityReview, oracleRisk, bridgeRouteRisk },
    });

    const [entry] = loadPerCoinStablecoinEntries(rootDir);
    expect(entry?.coin).toMatchObject({
      mintAuthority,
      mica: { status: "out-of-scope" },
      genius,
      blacklistabilityReview,
      oracleRisk,
      bridgeRouteRisk,
    });
    expect(entry?.sidecarFiles).toEqual([
      "shared/data/stablecoins/domains/compliance/sidecar-usd.json",
      "shared/data/stablecoins/domains/mint-authority/sidecar-usd.json",
      "shared/data/stablecoins/domains/risk-review/sidecar-usd.json",
    ]);
  });

  it.each<[name: string, fixture: () => string, error: RegExp]>([
    [
      "rejects sidecars whose id does not match the sidecar file id",
      () => catalog(makeCoin("sidecar-usd"), { reserves: { id: "other-usd", reserves: makeReserves() } }),
      /sidecar id "other-usd" must match file id "sidecar-usd"/,
    ],
    [
      "rejects sidecars that duplicate a field still present in the base coin",
      () => catalog(makeCoin("sidecar-usd", { reserves: makeReserves() }), { reserves: { reserves: makeReserves() } }),
      /field "reserves" already exists in shared\/data\/stablecoins\/coins\/sidecar-usd\.json/,
    ],
    [
      "rejects research sidecars while any field from that domain remains in the base",
      () => catalog(makeCoin("sidecar-usd", { mica: { status: "out-of-scope" } }), { compliance: { genius: makeGeniusProfile() } }),
      /field "mica" already exists in shared\/data\/stablecoins\/coins\/sidecar-usd\.json/,
    ],
    [
      "rejects unknown fields in strict sidecar schemas",
      () => catalog(makeCoin("sidecar-usd"), {
        reserves: { reserves: makeReserves(), notes: "not part of the reserves sidecar schema" },
      }),
      /Unrecognized key/,
    ],
    [
      "rejects unsupported sidecar domain directories",
      () => catalog(makeCoin("sidecar-usd"), { ratings: { riskRating: "low" } }),
      /Unsupported stablecoin sidecar domain directories: shared\/data\/stablecoins\/domains\/ratings/,
    ],
    [
      "rejects research sidecars without a matching base coin",
      () => catalog(makeCoin("other-usd"), { "mint-authority": { mintAuthority: makeMintAuthority() } }, "orphan-usd"),
      /no matching base coin found.*"orphan-usd"/,
    ],
  ])("%s", (_name, fixture, error) => {
    const rootDir = fixture();
    expect(() => loadPerCoinStablecoinEntries(rootDir)).toThrow(error);
  });

  it("keeps generated aggregate shape equivalent after splitting a sidecar field", () => {
    const reserves = makeReserves();
    const expectedCoin = makeCoin("split-usd", { reserves });
    const rootDir = catalog(makeCoin("split-usd"), { reserves: { reserves } });
    writeJson(rootDir, `${data}/coins.generated.json`, []);

    const result = syncGeneratedPerCoinAsset({ rootDir });
    expect(result.changed).toBe(true);
    expect(loadGeneratedPerCoinCoins(rootDir)).toEqual([expectedCoin]);
  });


  it("fails check mode when the generated per-coin aggregate is stale", () => {
    const rootDir = catalog(makeCoin("per-coin-usd"));
    writeJson(rootDir, `${data}/coins.generated.json`, []);

    expect(() => syncGeneratedPerCoinAsset({ check: true, rootDir })).toThrow(/stale/);
  });

  it("writes the generated per-coin aggregate and then passes check mode", () => {
    const perCoin = makeCoin("per-coin-usd");
    const rootDir = catalog(perCoin);
    writeJson(rootDir, `${data}/coins.generated.json`, []);

    const result = syncGeneratedPerCoinAsset({ rootDir });
    expect(result.changed).toBe(true);
    expect(loadGeneratedPerCoinCoins(rootDir)).toEqual([perCoin]);
    expect(() => syncGeneratedPerCoinAsset({ check: true, rootDir })).not.toThrow();
  });


  it("publishes the aggregate atomically with no temporary left and byte-stable check mode", () => {
    const rootDir = catalog(makeCoin("per-coin-usd"));
    writeJson(rootDir, `${data}/coins.generated.json`, []);
    const generated = resolve(rootDir, data, "coins.generated.json");
    const old = readFileSync(generated, "utf8");
    vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error("rename failed"); });
    expect(() => syncGeneratedPerCoinAsset({ rootDir })).toThrow("rename failed");
    expect(readFileSync(generated, "utf8")).toBe(old);
    expect(readdirSync(resolve(rootDir, data)).sort()).toEqual(["coins", "coins.generated.json"]);

    syncGeneratedPerCoinAsset({ rootDir });
    const bytes = readFileSync(generated, "utf8");
    expect(bytes).toBe(JSON.stringify(JSON.parse(bytes)) + "\n");
    expect(readdirSync(resolve(rootDir, data)).sort()).toEqual(["coins", "coins.generated.json"]);
    expect(syncGeneratedPerCoinAsset({ rootDir }).changed).toBe(false);
    expect(syncGeneratedPerCoinAsset({ check: true, rootDir }).changed).toBe(false);
    expect(readFileSync(generated, "utf8")).toBe(bytes);
  });

  it("validates the newly generated aggregate before writing it", () => {
    const rootDir = catalog(makeCoin("parent-usd"));
    writeJson(
      rootDir,
      "shared/data/stablecoins/coins/variant-usd.json",
      makeCoin("variant-usd", {
        flags: {
          backing: "rwa-backed",
          pegCurrency: "USD",
          governance: "centralized",
          yieldBearing: false,
          rwa: false,
          navToken: true,
        },
        variantKind: "savings-passthrough",
        variantOf: "parent-usd",
      }),
    );
    writeJson(rootDir, `${data}/coins.generated.json`, []);

    expect(() => syncGeneratedPerCoinAsset({ rootDir })).toThrow(/active variants require mintAuthority review/);
  });

  it("rejects cross-ID primary/traded collisions with both source paths before overwriting the aggregate", () => {
    const rootDir = makeTempRoot();
    const deployment = { chain: "ethereum", address: "0xabcdef0000000000000000000000000000000000", decimals: 6 };
    const alphaFile = "shared/data/stablecoins/coins/alpha-usd.json";
    const betaFile = "shared/data/stablecoins/coins/beta-usd.json";
    writeJson(rootDir, alphaFile, makeCoin("alpha-usd", { contracts: [deployment] }));
    writeJson(rootDir, betaFile, makeCoin("beta-usd", { tradedContracts: [deployment] }));
    writeJson(rootDir, `${data}/coins.generated.json`, []);

    let failure: unknown;
    try {
      syncGeneratedPerCoinAsset({ rootDir });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain(`${alphaFile}.contracts.0.address`);
    expect(String(failure)).toContain(`${betaFile}.tradedContracts.0.address`);
    expect(loadGeneratedPerCoinCoins(rootDir)).toEqual([]);
    expect(() => syncGeneratedPerCoinAsset({ rootDir, check: true })).toThrow(/owned by both/);
  });

  it("rejects copied per-coin files before generating the aggregate", () => {
    const duplicateCoin = makeCoin("duplicate-usd");
    const rootDir = catalog(duplicateCoin);
    writeJson(rootDir, "shared/data/stablecoins/coins/duplicate-usd-copy.json", duplicateCoin);
    writeJson(rootDir, `${data}/coins.generated.json`, []);

    expect(() => syncGeneratedPerCoinAsset({ rootDir })).toThrow(
      /coin id "duplicate-usd" must match file id "duplicate-usd-copy"/,
    );
  });
});

// Real composed-record coverage. Since the domain split, a base coin file is only
// one projection of an asset, and the catalog schema's cross-domain refinements
// (PoR lockstep, reserveReview-needs-reserves, inherited mint authority) can only
// be satisfied by the merged record. The loader owns that merge, so these four
// assets are covered here rather than through a filesystem composer in the schema
// suite: usdt-tether carries an issuer attestation, asusdf-astherus and susds-sky
// are live-fed wrappers, stusd-stoneyield is a curated-only wrapper.
describe("real stablecoin catalog composed records", () => {
  const REPO_ROOT = resolve(import.meta.dirname, "../..");
  let composedEntries: StablecoinSourceEntry[] = [];

  beforeAll(() => {
    composedEntries = loadPerCoinStablecoinEntries(REPO_ROOT);
  });

  function composedEntry(id: string): StablecoinSourceEntry {
    const entry = composedEntries.find((candidate) => candidate.id === id);
    if (entry == null) {
      throw new Error(`${id} is not a tracked per-coin stablecoin source file`);
    }
    return entry;
  }

  function domainFields(coin: StablecoinSourceEntry["coin"], domain: StablecoinSourceDomain): string[] {
    const fields: readonly Exclude<keyof StablecoinSourceEntry["coin"], "id">[] =
      STABLECOIN_SOURCE_DOMAIN_FIELDS[domain];
    return fields.filter((field) => coin[field] != null);
  }

  it("keeps usdt-tether's proof-of-reserves and curated composition in lockstep across files", () => {
    const entry = composedEntry("usdt-tether");
    const { coin } = entry;

    // Each domain lives in its own sidecar; the exact roster is curation data.
    const sidecarFiles = entry.sidecarFiles ?? [];
    expect(sidecarFiles.length).toBeGreaterThan(0);
    expect(new Set(sidecarFiles).size).toBe(sidecarFiles.length);
    for (const sidecar of sidecarFiles) {
      expect(sidecar).toMatch(/^shared\/data\/stablecoins\/domains\/[a-z-]+\/usdt-tether\.json$/);
    }
    // proofOfReserves stays in the base file, compositionAsOf in the reserves
    // sidecar; only the merged record can satisfy the lockstep refinement.
    const periodEnd = coin.proofOfReserves?.latestReport?.periodEnd;
    expect(periodEnd).toBeDefined();
    expect(coin.reserveReview?.compositionAsOf).toBe(periodEnd);
    expect(coin.reserves?.length).toBeGreaterThan(1);
    expect(coin.reserves?.filter((reserve) => reserve.coinId != null)).toEqual([]);
    expect(coin.reserveReview?.knownUnknownExposurePct).toBeGreaterThan(0);
    expect(coin.liveReservesConfig?.semantics).toBe("attestation-mix");
    expect(coin.mintAuthority?.mintPath).toBe("issuer-direct-mint");
    expect(domainFields(coin, "compliance")).toEqual(["mica", "genius"]);
    expect(domainFields(coin, "risk-review")).toEqual(["blacklistabilityReview", "bridgeRouteRisk"]);
  });

  it("agrees on asusdf-astherus's wrapper parent across base, mint-authority, and reserves files", () => {
    const { coin } = composedEntry("asusdf-astherus");

    expect(coin.variantOf).toBe("usdf-astherus");
    expect(coin.pegReferenceId).toBe(coin.variantOf);
    expect(coin.flags.navToken).toBe(true);
    expect(coin.mintAuthority?.mintPath).toBe("wrapped-or-variant-inherited");
    expect(coin.mintAuthority?.inheritedFrom).toBe(coin.variantOf);
    expect(coin.reserves).toEqual([
      expect.objectContaining({ coinId: coin.variantOf, depType: "wrapper", pct: 100 }),
    ]);
    expect(coin.liveReservesConfig?.semantics).toBe("single-asset");
    expect(coin.custodyProfile).toBeDefined();
    expect(domainFields(coin, "risk-review")).toEqual(["blacklistabilityReview", "oracleRisk"]);
  });

  it("composes susds-sky's review-backed wrapper composition with no attestation evidence", () => {
    const { coin } = composedEntry("susds-sky");

    expect(coin.variantOf).toBe("usds-sky");
    expect(coin.variantKind).toBe("savings-passthrough");
    expect(coin.mintAuthority?.inheritedFrom).toBe(coin.variantOf);
    // The idle wrapper slice carries the variantOf link; the residual deployed
    // accrual slice stays unlinked by review. Only their split is reviewed data.
    const [wrapperSlice, residualSlice, ...extraSlices] = coin.reserves ?? [];
    expect(extraSlices).toEqual([]);
    expect(wrapperSlice).toMatchObject({ coinId: coin.variantOf, depType: "wrapper" });
    expect(residualSlice).toMatchObject({
      name: "Accrued savings interest not yet paid into the vault",
      risk: "high",
    });
    expect(residualSlice?.coinId).toBeUndefined();
    expect(wrapperSlice?.pct).toBeGreaterThan(0);
    expect(wrapperSlice?.pct).toBeLessThan(100);
    expect(residualSlice?.pct).toBeGreaterThan(0);
    expect((wrapperSlice?.pct ?? 0) + (residualSlice?.pct ?? 0)).toBeCloseTo(100, 10);
    expect(coin.reserveReview?.scope).toBe("full-composition");
    // The attestation lockstep stays silent here: the sidecar review has no
    // base-file attestation to agree with. Custody is reviewed on the reserves
    // sidecar itself.
    expect(coin.proofOfReserves).toBeUndefined();
    expect(coin.custodyProfile).toBeDefined();
    expect(coin.liveReservesConfig?.semantics).toBe("single-asset");
    expect(domainFields(coin, "risk-review")).toEqual([
      "blacklistabilityReview",
      "oracleRisk",
      "bridgeRouteRisk",
    ]);
  });

  it("composes stusd-stoneyield as a curated-only wrapper with no live reserve feed", () => {
    const { coin } = composedEntry("stusd-stoneyield");

    expect(coin.variantOf).toBe("usdc-circle");
    expect(coin.variantKind).toBe("strategy-vault");
    expect(coin.mintAuthority?.inheritedFrom).toBe(coin.variantOf);
    expect(coin.liveReservesConfig).toBeUndefined();
    expect(coin.proofOfReserves).toBeUndefined();
    expect(coin.reserves).toEqual([
      expect.objectContaining({ coinId: coin.variantOf, depType: "wrapper", pct: 100 }),
    ]);
    expect(coin.custodyProfile?.segregation).toBe("unknown");
    expect(coin.notices?.map((notice) => notice.type)).toEqual(["info"]);
    expect(domainFields(coin, "risk-review")).toEqual(["blacklistabilityReview", "oracleRisk"]);
  });

  it("keeps every composed wrapper's authority and observed wrapper slice tied to its variant parent", () => {
    const variants = composedEntries.filter(({ coin }) => coin.variantOf != null);
    expect(variants.length).toBeGreaterThan(0);
    for (const { coin } of variants) {
      expect(coin.pegReferenceId, coin.id).toBe(coin.variantOf);
      if (coin.mintAuthority?.inheritedFrom != null) {
        expect(coin.mintAuthority.inheritedFrom, coin.id).toBe(coin.variantOf);
      }
      for (const reserve of coin.reserves ?? []) {
        if (reserve.coinId === coin.variantOf && reserve.depType === "wrapper") {
          expect(reserve.pct, coin.id).toBeGreaterThanOrEqual(0);
          expect(reserve.pct, coin.id).toBeLessThanOrEqual(100);
        }
      }
    }
  });
});
