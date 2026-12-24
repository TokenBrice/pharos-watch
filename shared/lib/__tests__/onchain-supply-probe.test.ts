import { describe, expect, it } from "vitest";
import type { StablecoinMeta } from "@shared/types/stablecoin-meta-schemas";
import { TRACKED_META_BY_ID } from "@shared/lib/stablecoins/registry";
import { SUPPLY_RPC_DEFAULTS } from "@shared/lib/chain-rpc-registry";
import { HYPEREVM_HISTORY_RPC_URL, supportsEvmRpcBlockSelectors } from "@shared/lib/evm-rpc-capabilities";
import { resolveChainId } from "../../types/chain-identity";
import {
  CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS,
  CURATED_AGGREGATE_ESCROW_RESIDUALS,
  CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS,
  isAdmittedCanonicalNativeSupplySource,
  getOnchainSupplyHoldReason,
  getStrictCanonicalNativePegBucket,
  hasReconciledStrictNativeSupplyPacket,
  hasRuntimeOnchainSupplyPath,
  isKinesisWrapperSupplyId,
  isPinnedNativeSharesWorkflow,
  isZephyrScannerSupplyId,
  onchainSupplyProbeFamily,
  prefersOnChainSupplyMcap,
  prefersReviewedNativeFiatSupply,
  REVIEWED_ONCHAIN_SUPPLY_PLANS,
  requiresOnchainSupplyStateClock,
  selectCuratedAggregateOnchainSupplyProbeContracts,
  selectSingleOnchainSupplyProbeContract,
  supportsOnchainSupplyProbe,
} from "@shared/lib/onchain-supply-probe";

function makeMeta(contracts: StablecoinMeta["contracts"], id = "test-stablecoin"): StablecoinMeta {
  return { id, name: "Test Stablecoin", symbol: "TEST", detailProvider: "coingecko", contracts,
    flags: { pegCurrency: "USD", backing: "rwa-backed", governance: "centralized", yieldBearing: false, rwa: false, navToken: false } } as StablecoinMeta;
}
const EVM_ONE = "0x0000000000000000000000000000000000000001";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const probe = (chain: string, address: string, decimals = 6) => supportsOnchainSupplyProbe({ chain, address, decimals });

describe("supportsOnchainSupplyProbe", () => {
  it("accepts strict EVM addresses and Solana addresses", () => {
    expect([probe("ethereum", EVM_ONE), probe("solana", SOL_MINT)]).toEqual([true, true]);
  });

  it("rejects malformed EVM, Tron, Stellar, and unknown-chain contracts", () => {
    expect([probe("ethereum", "0xnot-an-address"), probe("tron", "0xTY7copxkSQZBym6eTGMEdrqPHaNNsmjxKe"), probe("stellar", "TEST.STELLAR", 7),
      probe("unknown", EVM_ONE, 18), probe("xpr", "XMD.Token"), probe("cardano", "a".repeat(56))]).toEqual(Array(6).fill(false));
  });

  it.each(["movement", "aptos"])("validates %s metadata addresses without conflating reader families", (chain) => {
    for (const address of ["0x1", `0x${"a".repeat(64)}`]) {
      expect(onchainSupplyProbeFamily({ chain, address, decimals: 6 })).toBe(chain);
    }
    for (const address of ["0x", "0xnot-hex", `0x${"1".repeat(65)}`]) {
      expect(onchainSupplyProbeFamily({ chain, address, decimals: 6 })).toBeNull();
    }
  });

  it("requires XRPL issued-currency identity and native amount encoding", () => {
    const contract = TRACKED_META_BY_ID.get("eurcv-societe-generale-forge")!.contracts!.find(entry => entry.chain === "xrpl")!;
    expect(onchainSupplyProbeFamily(contract)).toBe("xrpl");
    for (const invalid of [
      { ...contract, decimals: 6 },
      { ...contract, amountEncoding: undefined },
      { ...contract, amountEncoding: { kind: "fixed-decimal" as const } },
      ...["EURCV.bad", "XRP.rHuiXXjHLpMP8ZE9sSQU5aADQVWDwv6h5p", `${contract.address}.extra`]
        .map(address => ({ ...contract, address })),
    ]) expect(onchainSupplyProbeFamily(invalid)).toBeNull();
  });

  it("accepts Starknet felts and ICP canister ids and reports their reader family", () => {
    expect([
      { chain: "starknet", address: "0x04be8945e61dc3e19ebadd1579a6bd53b262f51ba89e6f8b0c4bc9a7e3c633fc", decimals: 18 },
      { chain: "icp", address: "6c7su-kiaaa-aaaar-qaira-cai", decimals: 8 },
      { chain: "ethereum", address: `0x${"1".repeat(40)}`, decimals: 6 }, { chain: "solana", address: SOL_MINT, decimals: 6 },
    ].map((contract) => onchainSupplyProbeFamily(contract))).toEqual(["starknet", "icp", "evm", "solana"]);
  });

  it("rejects malformed Starknet and ICP addresses", () => {
    // Self-authenticating (user) principals are longer than a canister id.
    expect([probe("starknet", "0xnot-a-felt", 18), probe("starknet", `0x${"1".repeat(65)}`, 18),
      probe("icp", "thrhh-hnmzu-kjquw-6ebmf-vdhed-yf2ry-avwy7-2jrrm-byg34-zoqaz-wqe", 8), probe("icp", EVM_ONE, 8)]).toEqual([false, false, false, false]);
  });
});

describe("selectSingleOnchainSupplyProbeContract", () => {
  it("returns one supported contract", () => {
    const contract = { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 };

    expect(selectSingleOnchainSupplyProbeContract(makeMeta([contract]))).toBe(contract);
  });

  it("rejects multiple contracts to avoid partial global supply", () => {
    expect(selectSingleOnchainSupplyProbeContract(makeMeta([
      { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 },
      { chain: "bsc", address: "0x0000000000000000000000000000000000000002", decimals: 6 },
    ]))).toBeNull();
    expect(selectSingleOnchainSupplyProbeContract(makeMeta([
      { chain: "tron", address: "TY7copxkSQZBym6eTGMEdrqPHaNNsmjxKe", decimals: 6 },
      { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 6 },
    ]))).toBeNull();
  });

  it("gives a lone Cardano contract without a reviewed plan no fallback", () => {
    expect(selectSingleOnchainSupplyProbeContract(TRACKED_META_BY_ID.get("djed-coti")!)).toBeNull();
  });
});

// Dropping any one reviewed deployment must fail the curated roster closed.
function expectEveryLegRequired(meta: StablecoinMeta) {
  for (const missing of meta.contracts!) {
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...meta, contracts: meta.contracts!.filter((contract) => contract !== missing) })).toBeNull();
  }
}

describe("curated on-chain supply paths", () => {
  it.each([
    { id: "buidl-blackrock", chains: ["ethereum", "ethereum", "bsc", "optimism", "arbitrum", "avalanche", "polygon", "solana", "aptos", "tempo", "adi"], zero: [] },
    { id: "usyc-hashnote", chains: ["ethereum", "bsc", "solana", "arc"], zero: ["arc"] },
    { id: "jtrsy-anemoy", chains: ["ethereum", "base", "arbitrum", "avalanche", "plume", "bsc", "monad", "solana", "pharos", "xlayer", "arc"], zero: ["arbitrum", "solana", "xlayer", "arc"] },
    { id: "syrupusdg-maple", chains: ["ethereum", "robinhood", "arbitrum", "ink", "solana", "xlayer"], zero: ["ink", "solana", "xlayer"], canonical: "ethereum" },
    { id: "strusd-tori", chains: ["ethereum", "monad", "pharos", "arbitrum", "solana"], zero: ["arbitrum", "solana"], canonical: "ethereum" },
    { id: "uty-xsy", chains: ["base", "avalanche", "katana"], zero: ["avalanche", "katana"], canonical: "base" },
    { id: "mxne-real-mxn", chains: ["base", "celo", "polygon", "solana", "stellar"], zero: ["base", "celo", "polygon", "solana", "stellar"] },
    { id: "usdat-saturn", chains: ["ethereum", "monad", "bsc", "xlayer"], zero: [], canonical: "ethereum" },
    { id: "usdsc-startale", chains: ["soneium", "ethereum"], zero: ["ethereum"] },
    { id: "usdx-hex-trust", chains: ["ethereum", "flare", "songbird"], zero: [] },
    { id: "mf-one-midas", chains: ["ethereum", "robinhood"], zero: ["robinhood"] },
    { id: "mglobal-midas-fasanara", chains: ["ethereum", "avalanche"], zero: ["avalanche"] },
    { id: "susdat-saturn", chains: ["ethereum", "bsc", "monad", "xlayer"], zero: ["xlayer"], canonical: "ethereum" },
    { id: "wsrusd-reservoir", chains: ["ethereum", "base", "berachain", "sonic", "arbitrum", "bsc", "avalanche", "unichain", "plume", "sei", "worldchain", "katana", "hyperevm", "linea", "monad", "pharos", "solana", "plasma", "megaeth", "tempo", "xdc"], zero: ["megaeth"], canonical: "ethereum" },
    { id: "brlv-crown", chains: ["base", "ethereum", "tempo"], zero: ["ethereum", "tempo"] },
    { id: "chfau-allunity", chains: ["ethereum", "polygon", "base", "tempo", "solana", "arc"], zero: ["ethereum", "polygon", "base", "tempo", "solana", "arc"] },
    { id: "apyusd-apyx", chains: ["ethereum", "base", "bsc", "monad", "solana"], zero: [], canonical: "ethereum" },
    { id: "susdai-usd-ai", chains: ["arbitrum", "ethereum", "base", "plasma", "solana", "arc", "xlayer", "ink"], zero: [] },
    { id: "reusd-re-protocol", chains: ["ethereum", "avalanche", "arbitrum", "base", "bsc", "ink", "plasma", "katana", "tempo", "solana", "berachain", "monad", "sei", "megaeth", "tempo"], zero: ["berachain", "megaeth"] },
    { id: "eurcv-societe-generale-forge", chains: ["ethereum", "xrpl", "stellar", "solana"], zero: [] },
    { id: "zchf-frankencoin", chains: ["ethereum", "optimism", "gnosis", "base", "arbitrum", "polygon", "avalanche", "sonic"], zero: ["avalanche", "sonic"] },
    { id: "euri-banking-circle", chains: ["ethereum", "bsc"], zero: [] },
    { id: "cadd-cad-digital", chains: ["ethereum", "base", "solana", "tempo", "arc"], zero: ["arc"] },
    { id: "tgbp-tokenised", chains: ["ethereum", "base", "bsc", "polygon", "avalanche", "solana", "arbitrum", "gnosis", "arc"], zero: ["avalanche", "arc"] },
    { id: "cadc-cad-coin", chains: ["ethereum", "polygon", "arbitrum", "base", "linea", "solana", "ethereum", "base", "polygon", "solana"], zero: ["ethereum", "polygon", "arbitrum", "base", "linea", "solana"] },
    { id: "dgld-gold-token-sa", chains: ["ethereum", "base", "solana"], zero: [] },
    { id: "jpym-mento", chains: ["celo", "monad"], zero: [], canonical: "celo" },
    { id: "chfm-mento", chains: ["celo", "monad"], zero: [], canonical: "celo" },
    { id: "eurau-allunity", chains: ["ethereum", "base", "stellar", "arbitrum", "optimism", "polygon", "bsc", "solana", "arc", "tempo"], zero: ["arbitrum", "optimism", "polygon", "bsc", "solana", "arc", "tempo"] },
    { id: "zaru-blocktower", chains: ["solana", "ethereum", "base", "arc"], zero: ["base"] },
    { id: "audx-aussie-dollar-token", chains: ["ethereum", "polygon", "base", "ink", "conflux", "xdc", "redbelly", "bsc", "arbitrum", "morph-l2", "hyperevm", "solana"], zero: ["conflux", "bsc", "arbitrum", "morph-l2", "hyperevm", "solana"] },
    { id: "asusdf-astherus", chains: ["bsc"], zero: [] },
    { id: "susd-solayer", chains: ["solana"], zero: [] },
    { id: "mxnb-juno", chains: ["ethereum", "polygon", "arbitrum", "avalanche", "base", "solana", "arc"], zero: [] },
    { id: "siusd-infinifi", chains: ["ethereum", "base", "monad"], zero: ["base", "monad"], canonical: "ethereum" },
    { id: "usd3-3jane", chains: ["ethereum", "base"], zero: ["base"], canonical: "ethereum" },
    { id: "witry-brix", chains: ["ethereum", "megaeth", "robinhood"], zero: ["robinhood"], canonical: "ethereum" },
    { id: "paxg-paxos", chains: ["ethereum", "solana", "base", "robinhood"], zero: [] },
    { id: "ousd-open-standard", chains: ["tempo", "ethereum", "base", "solana"], zero: [], decimals: [6, 6, 6, 6] },
    { id: "ftusd-flying-tulip", chains: ["ethereum", "sonic", "bsc"], zero: [] },
    { id: "pyusdx-moonpay", chains: ["ethereum", "arbitrum", "monad", "base", "0g"], zero: ["base", "0g"] },
    { id: "thbill-theo", chains: ["ethereum", "arbitrum", "base", "hyperevm", "stable"], zero: ["base"], canonical: "ethereum" },
    { id: "thusd-theo", chains: ["ethereum", "stable", "arbitrum", "bsc", "mantle"], zero: ["bsc", "mantle"], canonical: "ethereum" },
    { id: "dusd-dialectic", chains: ["ethereum", "ink"], zero: [], canonical: "ethereum" },
    { id: "ggbr-goldfish-gold", chains: ["ethereum", "base"], zero: ["base"], canonical: "ethereum" },
    { id: "myrc-blox", chains: ["ethereum", "arbitrum", "base", "solana"], zero: [] },
    { id: "cusd-cap", chains: ["ethereum", "megaeth", "tempo", "katana"], zero: [], canonical: "ethereum" },
    { id: "xmd-metal-dollar", chains: ["xpr", "ethereum"], zero: ["ethereum"] },
    { id: "kgst-kyrgyz-som", chains: ["bsc", "tron"], zero: ["tron"] },
    { id: "usdrf-realfi", chains: ["cardano", "ethereum"], zero: [] },
    { id: "msusd-metronome", chains: ["ethereum", "optimism", "base", "plasma", "hemi"], zero: [] },
    { id: "xaum-matrixdock", chains: ["ethereum", "bsc", "sui", "plume", "solana", "stellar", "hyperevm", "arc"], zero: ["plume", "hyperevm"] },
    { id: "idrx-idrx", chains: ["polygon", "base", "bsc", "celo", "klaytn", "monad", "gnosis", "etherlink", "worldchain", "solana", "solana"], zero: ["etherlink"] },
  ])("requires the complete reviewed NAV roster and accounting policy for $id", ({ id, chains, zero, canonical, decimals }) => {
    const meta = TRACKED_META_BY_ID.get(id)!;
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    expect(selected?.map(({ config }) => config.chain)).toEqual(chains);
    expect(selected?.map(({ contract }) => contract).sort((a, b) => a.chain.localeCompare(b.chain)))
      .toEqual(meta.contracts!.filter(({ address }) => !CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[id]?.some((row) => row.address === address))
        .sort((a, b) => a.chain.localeCompare(b.chain)));
    // Supply divides by the registry's decimals, so a zero-list-supply repair needs its own expectation.
    if (decimals) expect(selected?.map(({ contract }) => contract.decimals)).toEqual(decimals);
    expect(selected?.filter(({ config }) => config.allowZeroSupply).map(({ config }) => config.chain)).toEqual(zero);
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[id]).toBe(canonical);
    expect(hasRuntimeOnchainSupplyPath(meta)).toBe(true);
    expectEveryLegRequired(meta);
  });

  it("reallocates sUSDe's reviewed Monad OFT representation out of the canonical escrow residual", () => {
    const meta = TRACKED_META_BY_ID.get("susde-ethena")!;
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    expect(meta.contracts?.some(({ chain }) => chain === "blast")).toBe(true);
    expect(selected?.map(({ contract }) => contract.chain)).not.toContain("blast");
    expect(selected?.find(({ contract }) => contract.chain === "monad")?.contract.address)
      .toBe("0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2");
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[meta.id]).toBe("ethereum");
    expect(CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id]?.escrowAddress)
      .toBe("0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2");
  });

  it("takes only AUSD0 on Plasma out of AUSD's Ethereum row", () => {
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("ausd-agora")!)!;
    expect(selected.filter(({ config }) => !config.addsToCanonical).map(({ config }) => config.chain)).toEqual(["ethereum", "plasma"]);
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS["ausd-agora"]).toBe("ethereum");
  });

  it("prefers USG's keeper-adjusted issuer-native stock over a CoinGecko market cap", () => {
    const meta = TRACKED_META_BY_ID.get("usg-tangent")!;
    expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    expect(prefersOnChainSupplyMcap(TRACKED_META_BY_ID.get("mxne-real-mxn")!)).toBe(true);
    expect(prefersOnChainSupplyMcap(TRACKED_META_BY_ID.get("jtrsy-anemoy")!)).toBe(true);
    expect(prefersOnChainSupplyMcap(TRACKED_META_BY_ID.get("usdcx-movement")!)).toBe(true);
    expect(prefersOnChainSupplyMcap(TRACKED_META_BY_ID.get("usd3-3jane")!)).toBe(true);
    expect(selectSingleOnchainSupplyProbeContract(meta)?.chain).toBe("ethereum");
    for (const id of ["eurc-circle", "eurcv-societe-generale-forge", "brla-brla-digital", "zchf-frankencoin", "euri-banking-circle",
      "cadd-cad-digital", "krwq-iq", "xofm-mento", "zarm-mento", "tgbp-tokenised", "cadc-cad-coin", "jpym-mento", "strusd-tori", "asusdf-astherus",
      "usat-tether", "yousd-yield-optimizer", "usdat-saturn", "usdsc-startale", "usdx-hex-trust",
      "apyusd-apyx", "chfm-mento", "brz-transfero", "eurau-allunity", "zaru-blocktower", "audx-aussie-dollar-token",
      "usdon-ondo", "money-defi-money", "lisusd-lista", "meusd-mezo", "apxusd-apyx", "idrx-idrx", "myrc-blox", "cusd-cap", "xmd-metal-dollar", "kgst-kyrgyz-som", "usdrf-realfi", "msusd-metronome", "ausd-agora", "m-m0"]) {
      expect([prefersReviewedNativeFiatSupply(TRACKED_META_BY_ID.get(id)!), requiresOnchainSupplyStateClock(id)]).toEqual([true, true]);
    }
    // A gross packet cannot be admitted or restored for a coin that leaves out reviewed stock.
    expect(["lisusd-lista", "meusd-mezo", "eurc-circle", "chfm-mento"].map((id) => isAdmittedCanonicalNativeSupplySource({ id }, "onchain-total-supply"))).toEqual([false, false, false, true]);
    expect(["buidl-blackrock", "kau-kinesis", "kag-kinesis", "susds-sky", "paxg-paxos", "wm-m0", "wtgxx-wisdomtree", "tbill-openeden",
      "cetes-etherfuse", "usyc-hashnote"].map(requiresOnchainSupplyStateClock)).toEqual([...Array(9).fill(true), false]);
    const krwq = CURATED_AGGREGATE_ESCROW_RESIDUALS["krwq-iq"]!;
    expect([krwq.escrowAddress, resolveChainId(krwq.unattributedChainLabel)]).toEqual(["0xbdc82654f3574a113cdbd62f39cbe02e5b522d57", null]);
    const usat = CURATED_AGGREGATE_ESCROW_RESIDUALS["usat-tether"]!;
    expect([usat.escrowAddress, resolveChainId(usat.unattributedChainLabel)]).toEqual(["0x18171f318a49051301c3422b6042fca2d8be43df", null]);
    expect(prefersReviewedNativeFiatSupply(TRACKED_META_BY_ID.get("kau-kinesis")!)).toBe(false);
    const eurcvStellar = TRACKED_META_BY_ID.get("eurcv-societe-generale-forge")!.contracts!.find((c) => c.chain === "stellar")!;
    expect(onchainSupplyProbeFamily(eurcvStellar)).toBeNull();
    expect(onchainSupplyProbeFamily(eurcvStellar, "EURCV")).toBe("stellar");
  });

  it("enrolls EURC's ten native deployments with Solana pre-mint exclusions and conserves five Ethereum-escrowed bridges", () => {
    const meta = TRACKED_META_BY_ID.get("eurc-circle")!;
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta)!;
    expect(selected.map(({ contract }) => contract.chain))
      .toEqual(["ethereum", "base", "avalanche", "worldchain", "stellar", "solana", "cronos", "plasma", "arc", "ink"]);
    expect(selected.find(({ config }) => config.chain === "worldchain")?.config).toMatchObject({
      rpcUrl: "https://worldchain-mainnet.g.alchemy.com/public",
      fallbackRpcUrl: "https://480.rpc.thirdweb.com",
    });
    expect(selected.find(({ config }) => config.chain === "cronos")?.config).toMatchObject({
      rpcUrl: "https://evm.cronos.org",
      fallbackRpcUrl: "https://cronos-evm-rpc.publicnode.com",
    });
    expect(selected.find(({ config }) => config.chain === "arc")?.config).toMatchObject({
      rpcUrl: "https://rpc.mainnet.arc.io",
      fallbackRpcUrl: "https://arc.drpc.org",
    });
    const plasmaConfig = selected.find(({ config }) => config.chain === "plasma")?.config;
    expect(plasmaConfig?.rpcUrl).toBeUndefined();
    expect(plasmaConfig?.fallbackRpcUrl).toBeUndefined();
    expect(SUPPLY_RPC_DEFAULTS.plasma).toEqual({ rpcUrl: "https://rpc.plasma.to" });
    expect(selected.find(({ config }) => config.chain === "solana")?.config.excludedTokenAccounts).toEqual([
      "89LjSs8wP3EZNCKcs8aCxngQaEuyhUyGE4STkFwNgRT3",
      "HQHDva1bR4vqxvz6Y8yaLvqkD4AeWCDso8aJ9v5rfLHY",
      "A6sLLUWebvoUUnQoCiB45ktetd34iamfD8kwTsBSReAb",
    ]);
    const excluded = CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[meta.id];
    expect(excluded.map(({ chain, canonicalChain }) => `${chain}->${canonicalChain}`))
      .toEqual(["polygon->ethereum", "sonic->ethereum", "tempo->ethereum", "cardano->ethereum", "optimism->ethereum"]);
    expect(selected.length + excluded.length).toBe(meta.contracts!.length);
    expectEveryLegRequired(meta);
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta,
      contracts: meta.contracts!.map((contract) => contract.chain === "optimism"
        ? { ...contract, address: "0x0000000000000000000000000000000000000001" } : contract),
    })).toBeNull();
  });

  it("keeps BRLA's halted Moonbeam deployment outside its live clocked EVM perimeter", () => {
    const meta = TRACKED_META_BY_ID.get("brla-brla-digital")!;
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta)!;
    expect(selected.map(({ contract }) => contract.chain)).toEqual(["polygon", "gnosis", "celo", "base", "ethereum", "bsc", "avalanche", "arc", "tempo"]);
    expect(REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.unreadableDeployments).toEqual([
      { chain: "moonbeam", address: "0xfeb25f3fddad13f82c4d6dbc1481516f62236429" },
    ]);
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta,
      contracts: meta.contracts!.filter(({ chain }) => chain !== "polygon"),
    })).toBeNull();
  });

  it.each(["ylds-figure", "sfrxusd-frax"])(
    "keeps %s aggregate supply unavailable until its complete perimeter is reviewed",
    (id) => expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get(id)!)).toBeNull(),
  );

  it("counts JAAA's native EVM registers once and conserves exact escrowed representations", () => {
    const meta = TRACKED_META_BY_ID.get("jaaa-janus-henderson-anemoy")!;
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta)!;
    expect(selected.map(({ contract }) => contract.chain))
      .toEqual(["ethereum", "base", "bsc", "avalanche", "monad", "arbitrum", "pharos", "xlayer", "arc"]);
    expect(selected.filter(({ config }) => config.allowZeroSupply).map(({ contract }) => contract.chain))
      .toEqual(["pharos", "xlayer", "arc"]);
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[meta.id]).toBeUndefined();
    const excluded = CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[meta.id];
    expect(excluded).toEqual([
      { chain: "solana", address: "AAAJXeGjpKu7W3X4QTSU4pm1Wbj4G2LPcdg7A6xJLLyG", canonicalChain: "ethereum" },
      { chain: "stellar", address: "CDV6U7OEVY6KUEJ4WNS63AYB6RFU3BAE7AZJOQ7LPH447C6NWUXEZZSO", canonicalChain: "ethereum" },
    ]);
    expect(selected.length + excluded.length).toBe(meta.contracts!.length);
    expectEveryLegRequired(meta);
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta, contracts: meta.contracts!.map((contract) => contract.chain === "solana"
        ? { ...contract, address: "So11111111111111111111111111111111111111112" } : contract),
    })).toBeNull();
  });

  it("selects both reUSD Tempo stocks by identity and refuses a third unreviewed register", () => {
    const meta = TRACKED_META_BY_ID.get("reusd-re-protocol")!;
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(meta)!
      .filter(({ contract }) => contract.chain === "tempo").map(({ contract }) => contract.address))
      .toEqual(["0x20c000000000000000000000e09a4cfec804f102", "0x20c000000000000000000000383a23bacb546ab9"]);
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta, contracts: [...meta.contracts!, { chain: "tempo", address: "0x20c0000000000000000000000000000000000001", decimals: 6 }],
    })).toBeNull();
  });

  it("refuses ambiguous same-chain registers without an exact reviewed address", () => {
    const meta = TRACKED_META_BY_ID.get("strusd-tori")!;
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta, contracts: [...meta.contracts!, { chain: "ethereum", address: "0x0000000000000000000000000000000000000001", decimals: 18 }],
    })).toBeNull();
  });

  it.each([
    { id: "apyusd-apyx", escrow: "0x0f1bac2ea0311130da778c1ca287204338739f73" },
    { id: "susn-noon", escrow: "0xe24a3dc889621612422a64e6388927901608b91d" },
    { id: "yusd-yieldfi", escrow: "0x659b5bc7f2f888db3d5901b78cdb34df270e2231" },
    { id: "strusd-tori", escrow: "0xc1a9e4bbb58573b8971c9b3c24e17f9851268f86" },
    { id: "susde-ethena", escrow: "0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2" },
  ])("keeps $id custody beyond observed satellites unattributed", ({ id, escrow }) => {
    const residual = CURATED_AGGREGATE_ESCROW_RESIDUALS[id];
    expect(residual?.escrowAddress).toBe(escrow);
    // A canonical label would credit the remainder to a real chain instead of V9's unmatched-label pool.
    expect(resolveChainId(residual!.unattributedChainLabel)).toBeNull();
  });

  it("admits savUSD's full registry only with its explicit CCIP residual policy", () => {
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("savusd-avant")!);
    expect(selected).toHaveLength(13);
    expect(CURATED_AGGREGATE_ESCROW_RESIDUALS["savusd-avant"]).toMatchObject({
      escrowAddress: "0x8fcc42c414e29e8e3dbfa1628cf45e8ed80c999d",
      dedicatedEscrowByChain: { stellar: "0x465eb8613fd6aab041ad92eef2abe72b2ae7e167" },
    });
    expect(resolveChainId(CURATED_AGGREGATE_ESCROW_RESIDUALS["savusd-avant"]!.unattributedChainLabel)).toBeNull();
  });

  it.each([
    ["pgold-pleasing", "pharos", "https://api.zan.top/public/pharos-mainnet", "https://pharos.drpc.org"],
    ["syzusd-yuzu", "pharos", "https://api.zan.top/public/pharos-mainnet", undefined],
    ["dusd-dialectic", "ink", "https://rpc-gel.inkonchain.com", "https://ink-rpc.publicnode.com"],
    ["thbill-theo", "stable", "https://rpc.stable.xyz", "https://stable.drpc.org"],
    ["thusd-theo", "stable", "https://rpc.stable.xyz", "https://stable.drpc.org"],
    ["pyusdx-moonpay", "0g", "https://evmrpc.0g.ai", undefined],
  ])("pins %s's reviewed %s endpoints", (id, chain, primary, fallback) => {
    const config = selectCuratedAggregateOnchainSupplyProbeContracts(
      TRACKED_META_BY_ID.get(id!)!,
    )?.find(({ config }) => config.chain === chain)?.config;
    expect(config?.rpcUrl).toBe(primary);
    expect(config?.fallbackRpcUrl).toBe(fallback);
  });

  it.each([
    { id: "yusd-yieldfi", chains: ["ethereum", "arbitrum", "base", "optimism", "sonic", "plume", "katana", "bsc", "avalanche", "plasma"], canonical: "ethereum" },
    { id: "savusd-avant", chains: ["avalanche", "ethereum", "linea", "plasma", "berachain", "bsc", "monad", "katana", "megaeth", "sei", "stellar", "base", "arbitrum"],
      mint: "savUSD-GBCSESJONU4FJGIRC4UTDHQFE43IL4U4I4HP5JKPKAJVNMQO76672MJJ", canonical: "avalanche", zero: ["katana"], endpoints: { megaeth: "https://mainnet.megaeth.com/rpc" } },
    { id: "cusdo-openeden", chains: ["ethereum", "base", "bsc", "solana", "klaytn"], mint: "BnANu5CtUogLqcvBNByJuwaRvRxNtVuDcAytwjsUUtqs" },
    { id: "syusd-aegis", chains: ["ethereum", "bsc"] },
    { id: "sdola-inverse-finance", chains: ["ethereum", "base", "optimism", "arbitrum", "berachain"],
      zeroFlags: [undefined, true, true, true, true] },
    { id: "usdk-kast", chains: ["solana"], mint: "usdkbee86pkLyRmxfFCdkyySpxRb5ndCxVsK2BkRXwX", runtime: true },
    { id: "xo-exodus", chains: ["solana"], mint: "xoUSDq85Rjsb6SbUwJyreFgeWQvxdkT7R3c3g7s6p5Y", runtime: true },
    { id: "srusd-reservoir", chains: ["ethereum", "berachain"], canonical: "ethereum" },
    { id: "krwq-iq", chains: ["ethereum", "base", "polygon", "fraxtal", "codex", "morph-l2"],
      canonical: "ethereum", zero: ["codex"], endpoints: { fraxtal: "https://rpc.frax.com" } },
    { id: "syrupusdt-maple", chains: ["ethereum", "plasma", "bsc", "mantle", "ink"],
      canonical: "ethereum", endpoints: { ink: "https://rpc-gel.inkonchain.com" } },
    { id: "syrupusdc-maple", chains: ["ethereum", "base", "arbitrum", "solana", "ink", "monad", "robinhood", "tempo", "arc", "xlayer"],
      canonical: "ethereum", mint: "AvZZF1YaZDziPY2RCK4oJrRVrbN3mTD9NL24hPeaZeUj", endpoints: { monad: "https://rpc.monad.xyz" } },
    { id: "brlv-crown", chains: ["base", "ethereum", "tempo"], zero: ["ethereum", "tempo"],
      endpoints: { base: undefined, ethereum: undefined, tempo: "https://rpc.tempo.xyz" } },
    { id: "syzusd-yuzu", chains: ["plasma", "ethereum", "monad", "hyperevm", "sei", "pharos", "berachain", "aptos", "base"], canonical: "plasma",
      zero: ["hyperevm", "base"],
      endpoints: { plasma: "https://rpc.plasma.to", monad: "https://rpc.monad.xyz" } },
    { id: "idrt-rupiah-token", chains: ["ethereum", "bsc", "polygon"], prefer: true },
    { id: "gldy-streamex", chains: ["base", "solana"], canonical: "base", mint: "GLDY1XzVxDQcByPySTcj3ZYhsV75oSMBvG23VNWHiESK", prefer: true },
    { id: "susdc-spark-v1", chains: ["ethereum", "arbitrum", "base", "optimism", "unichain"],
      zeroFlags: [true, true, true, true, true], endpoints: { unichain: "https://mainnet.unichain.org" } },

  ])("selects reviewed aggregate policy for $id", ({ id, chains, canonical, mint, zero, zeroFlags, endpoints, runtime, prefer }) => {
    const contracts = chains.map((chain, index) => ({
      chain,
      address: chain === "solana" || chain === "stellar" ? mint! : `0x${String(index + 1).padStart(40, "0")}`,
      decimals: chain === "solana" ? 6 : 18,
    }));
    const meta = prefer ? TRACKED_META_BY_ID.get(id)! : makeMeta([...contracts].reverse(), id);
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    expect(selected?.map((entry) => entry.contract)).toEqual(prefer
      ? chains.map(chain => meta.contracts!.find(contract => contract.chain === chain)) : contracts);
    if (prefer) expect(prefersOnChainSupplyMcap(meta)).toBe(true);
    expect(selected?.map((entry) => entry.config.chain)).toEqual(chains);
    for (const { contract } of selected!) {
      expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...meta, contracts: meta.contracts!.filter((entry) => entry !== contract) })).toBeNull();
    }
    // Undefined means independent issuance; a canonical chain identifies escrow reallocation policy.
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[id]).toBe(canonical);
    for (const chain of zero ?? []) {
      expect(selected?.find((entry) => entry.config.chain === chain)?.config.allowZeroSupply).toBe(true);
    }
    if (zeroFlags) expect(selected?.map((entry) => entry.config.allowZeroSupply)).toEqual(zeroFlags);
    for (const [chain, rpcUrl] of Object.entries(endpoints ?? {})) {
      expect(selected?.find((entry) => entry.config.chain === chain)?.config.rpcUrl).toBe(rpcUrl);
    }
    if (runtime) expect(hasRuntimeOnchainSupplyPath(meta)).toBe(true);
  });

  it("refuses a second Base PYUSDx register and drops the runtime path without 0G", () => {
    const meta = TRACKED_META_BY_ID.get("pyusdx-moonpay")!;
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({
      ...meta, contracts: [...meta.contracts!, { chain: "base", address: EVM_ONE, decimals: 6 }],
    })).toBeNull();
    expect(hasRuntimeOnchainSupplyPath({ ...meta, contracts: meta.contracts!.filter(({ chain }) => chain !== "0g") })).toBe(false);
  });

  it("keeps sFRAX's verified Solana identity but publishes a configured economic-float refusal", () => {
    const meta = TRACKED_META_BY_ID.get("sfrax-frax")!;
    expect(meta.contracts).toContainEqual({
      chain: "solana", address: "DnVyztLHnDyTqL3xfPYF9Uqpgrhcxphn6e31sVAwtg6K", decimals: 9,
    });
    expect(meta.contracts).toHaveLength(10);
    expect(getOnchainSupplyHoldReason(meta.id)).toBe("economic-float-unreconciled");
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(meta)).toBeNull();
    expect(selectSingleOnchainSupplyProbeContract(meta)).toBeNull();
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[meta.id]).toBeUndefined();
    expect(CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id]).toBeUndefined();
    // Admission means a configured unavailable-row producer, not permission to
    // call native gross shares or prefunded representations economic float.
    expect(hasRuntimeOnchainSupplyPath(meta)).toBe(true);
    for (const contract of meta.contracts!) {
      const partial = { ...meta, contracts: [contract] };
      expect(selectCuratedAggregateOnchainSupplyProbeContracts(partial)).toBeNull();
      expect(selectSingleOnchainSupplyProbeContract(partial)).toBeNull();
      expect(getOnchainSupplyHoldReason(partial.id)).toBe("economic-float-unreconciled");
    }
  });

  it("resolves the conserved sUSN Starknet leg", () => {
    const susnMeta = TRACKED_META_BY_ID.get("susn-noon")!;
    const susn = selectCuratedAggregateOnchainSupplyProbeContracts(susnMeta);

    expect(susn?.map((entry) => entry.config.chain)).toEqual(["ethereum", "zksync", "starknet", "hyperevm", "base", "citrea", "berachain", "tac", "solana", "bsc"]);
    expect(susn?.filter(({ config }) => config.allowZeroSupply).map(({ config }) => config.chain)).toEqual(["bsc"]);
    expect(REVIEWED_ONCHAIN_SUPPLY_PLANS["susn-noon"]?.unreadableDeployments).toEqual([
      { chain: "sophon", address: "0xb87dbe27db932bacaaa96478443b6519d52c5004" },
      { chain: "sui", address: "0x0a672389b7b73df60d40666ac9545433d59d3128086b9e3a425a66bbffdf4dc5::susn::SUSN" },
    ]);
    expect((susn?.length ?? 0) + (REVIEWED_ONCHAIN_SUPPLY_PLANS["susn-noon"]?.unreadableDeployments?.length ?? 0)).toBe(susnMeta.contracts!.length);
    expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS["susn-noon"]).toBe("ethereum");
  });

});

describe("hasRuntimeOnchainSupplyPath", () => {
  it("admits Zephyr Scanner assets", () => {
    expect(isZephyrScannerSupplyId("zsd-zephyr-protocol")).toBe(true);
    expect(hasRuntimeOnchainSupplyPath(makeMeta([], "zys-zephyr-protocol"))).toBe(true);
  });

  it("does not admit mixed Ethereum and Tron assets without a curated aggregate path", () => {
    expect(hasRuntimeOnchainSupplyPath(makeMeta([
      { chain: "ethereum", address: "0x95c2e7cbc7ae370e28160bd04297c53f96d092b4", decimals: 6 },
      { chain: "tron", address: "TY7copxkSQZBym6eTGMEdrqPHaNNsmjxKe", decimals: 6 },
    ], "mmxn-moneta-digital"))).toBe(false);
  });
});


it.each(["cusdo-openeden", "syzusd-yuzu", "susdc-spark", "syrupusdc-maple", "susdt-spark", "svzchf-frankencoin", "susds-sky", "sdai-sky", "scrvusd-curve", "xgld-unitas"])("covers every supply-reviewed deployment for %s and rejects a missing leg", (id) => {
  const meta = TRACKED_META_BY_ID.get(id)!;
  const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta)!;
  expect(selected.map(({ contract }) => `${contract.chain}:${contract.address}`).sort()).toEqual(
    meta.contracts!.map((contract) => `${contract.chain}:${contract.address}`).sort(),
  );
  for (const { contract } of selected) {
    expect(selectCuratedAggregateOnchainSupplyProbeContracts({ ...meta, contracts: meta.contracts!.filter((entry) => entry !== contract) })).toBeNull();
  }
});

it("conserves the reviewed tail's lock/mint stock and sums its direct burn/mint stock", () => {
  for (const id of ["scrvusd-curve", "xgld-unitas"]) {
    const meta = TRACKED_META_BY_ID.get(id)!;
    const routes = meta.bridgeRouteRisk!.routes!;
    const locked = routes.filter((route) => route.semantics === "lock-mint");
    const canonical = CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS[id];
    if (locked.length > 0) {
      expect(canonical).toBeDefined();
      expect(locked.every((route) => route.canonicalChain === canonical)).toBe(true);
    } else {
      expect(canonical).toBeUndefined();
    }
    for (const { contract, config } of selectCuratedAggregateOnchainSupplyProbeContracts(meta)!) {
      const route = routes.find((entry) => entry.destinationChain === contract.chain && entry.contractAddress === contract.address)!;
      expect(route.reviewDisposition).toBe("reviewed");
      if (route.issuanceModel === "bridge-representation") expect(config.allowZeroSupply).toBe(true);
    }
  }
});


it("fails a canonical roster closed on an unselected registered deployment unless a residual policy records the remainder", () => {
  const unselected = { chain: "polygon", address: "0x0000000000000000000000000000000000000001", decimals: 6 };
  const susds = TRACKED_META_BY_ID.get("susds-sky")!;
  expect(CURATED_AGGREGATE_CANONICAL_SUPPLY_CHAINS["susds-sky"]).toBe("ethereum");
  expect(CURATED_AGGREGATE_ESCROW_RESIDUALS["susds-sky"]?.escrowByChain).toEqual({
    base: "0x7f311a4d48377030bd810395f4ccfc03bdbe9ef3",
    optimism: "0x467194771dae2967aef3ecbedd3bf9a310c76c65",
    arbitrum: "0xa10c7ce4b876998858b1a9e12b10092229539400",
    unichain: "0x1196f688c585d3e5c895ef8954ffb0dcdafc566a",
  });
  expect(selectCuratedAggregateOnchainSupplyProbeContracts({
    ...susds,
    contracts: [...susds.contracts!, unselected],
  })).toBeNull();

  // The explicit unattributed-residual policy is what keeps a canonical roster
  // with unprobed registered deployments publishable.
  const susde = TRACKED_META_BY_ID.get("susde-ethena")!;
  expect(CURATED_AGGREGATE_ESCROW_RESIDUALS["susde-ethena"]).toBeDefined();
  expect(selectCuratedAggregateOnchainSupplyProbeContracts({
    ...susde,
    contracts: [...susde.contracts!, unselected],
  })).not.toBeNull();
});

const WITHHELD_INCOMPLETE_ROSTER_IDS = new Set<string>();

it("keeps every tracked curated roster either complete or explicitly excused across the whole registry", () => {
  const unresolved: string[] = [];
  const staleWithheld: string[] = [];
  for (const meta of TRACKED_META_BY_ID.values()) {
    const selected = selectCuratedAggregateOnchainSupplyProbeContracts(meta);
    if (selected == null) {
      if ((REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.aggregateContracts?.length ?? 0) > 0
        && !WITHHELD_INCOMPLETE_ROSTER_IDS.has(meta.id)) unresolved.push(meta.id);
      continue;
    }
    if (WITHHELD_INCOMPLETE_ROSTER_IDS.has(meta.id)) staleWithheld.push(meta.id);
    expect(new Set(selected.map(({ contract }) => `${contract.chain}:${contract.address}`)).size).toBe(selected.length);
    const unselectedCount = meta.contracts?.filter(
      (contract) => !selected.some((entry) => entry.contract === contract),
    ).length ?? 0;
    expect(
      unselectedCount === 0 || CURATED_AGGREGATE_ESCROW_RESIDUALS[meta.id]?.escrowAddress != null
        || unselectedCount === (CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS[meta.id]?.length ?? 0)
          + (REVIEWED_ONCHAIN_SUPPLY_PLANS[meta.id]?.unreadableDeployments?.length ?? 0),
      `${meta.id} publishes a curated roster with ${unselectedCount} unselected registered deployments and no reviewed accounting exclusion`,
    ).toBe(true);
  }
  expect(unresolved, "aggregateContracts plans must resolve non-null unless in WITHHELD_INCOMPLETE_ROSTER_IDS").toEqual([]);
  expect(staleWithheld, "WITHHELD_INCOMPLETE_ROSTER_IDS entries now resolve non-null; remove them").toEqual([]);
  expect(
    [...WITHHELD_INCOMPLETE_ROSTER_IDS].filter(
      (id) => !TRACKED_META_BY_ID.has(id) || (REVIEWED_ONCHAIN_SUPPLY_PLANS[id]?.aggregateContracts?.length ?? 0) === 0,
    ),
    "WITHHELD_INCOMPLETE_ROSTER_IDS entries must reference tracked aggregateContracts plans",
  ).toEqual([]);
  expect(
    Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS)
      .filter(([id, plan]) => (plan.aggregateContracts?.length ?? 0) > 0 && !TRACKED_META_BY_ID.has(id))
      .map(([id]) => id),
    "REVIEWED_ONCHAIN_SUPPLY_PLANS aggregateContracts entries must reference tracked assets",
  ).toEqual([]);
});

it("limits unmarked pinned-state packets to the five legacy clocked plans", () => {
  const approvedLegacyIds = [
    "brla-brla-digital",
    "buidl-blackrock",
    "eurc-circle",
    "eurcv-societe-generale-forge",
    "wm-m0",
  ];
  for (const id of approvedLegacyIds) {
    expect(REVIEWED_ONCHAIN_SUPPLY_PLANS[id], id).toMatchObject({ requireStateClock: true, preferMcap: true });
  }
  const nowSec = 1_795_000_000;
  const cohort = Object.entries(REVIEWED_ONCHAIN_SUPPLY_PLANS)
    .filter(([id, plan]) =>
      plan.requireStateClock === true && plan.preferMcap === true
      && !isKinesisWrapperSupplyId(id)
      && !isPinnedNativeSharesWorkflow({ id })
      && getStrictCanonicalNativePegBucket({ id }) === null,
    )
    .map(([id]) => id);
  expect(cohort.length).toBeGreaterThan(approvedLegacyIds.length);
  const unmarkedAdmitted: string[] = [];
  for (const id of cohort) {
    const meta = TRACKED_META_BY_ID.get(id)!;
    expect(hasReconciledStrictNativeSupplyPacket({ id, supplyObservedAt: nowSec - 60, supplyObservedAtKind: "pinned-state" }, meta, nowSec), id).toBe(true);
    if (hasReconciledStrictNativeSupplyPacket({ id, supplyObservedAt: nowSec - 60 }, meta, nowSec)) unmarkedAdmitted.push(id);
  }
  expect(unmarkedAdmitted.sort()).toEqual(approvedLegacyIds);
});

it("does not publish cNGN destination float as a global on-chain total without Bantu accounting", () => {
  expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get("cngn-compliant-naira")!)).toBeNull();
});


it("fails a summed aggregate closed when the registry adds a deployment before probe review", () => {
  const meta = TRACKED_META_BY_ID.get("eutbl-spiko")!;
  expect(selectCuratedAggregateOnchainSupplyProbeContracts({
    ...meta,
    contracts: [...meta.contracts!, { chain: "optimism", address: "0x0000000000000000000000000000000000000001", decimals: 5 }],
  })).toBeNull();
});

it.each(["vnxau-vnx", "bib01-backed", "sdusd-dtrinity"])(
  "leaves %s without a curated aggregate roster (unsupported Tezos probe family or frozen status)", (id) => {
    expect(REVIEWED_ONCHAIN_SUPPLY_PLANS[id]).toBeUndefined();
    expect(selectCuratedAggregateOnchainSupplyProbeContracts(TRACKED_META_BY_ID.get(id)!)).toBeNull();
  },
);

it("configures wm-m0 preferred native supply with L1-bounded Nexus", () => {
  const wm = TRACKED_META_BY_ID.get("wm-m0")!;
  const sel = selectCuratedAggregateOnchainSupplyProbeContracts(wm)!;
  expect([prefersOnChainSupplyMcap(wm), prefersReviewedNativeFiatSupply(wm), sel.length]).toEqual([true, true, wm.contracts!.length]);
  expect(REVIEWED_ONCHAIN_SUPPLY_PLANS["wm-m0"]?.unreadableDeployments?.some((d) => d.chain === "nexus")).toBe(true);
  for (const { config, contract } of sel) {
    expect(config.allowZeroSupply).toBe(contract.chain === "ethereum" || contract.chain === "solana" ? undefined : true);
  }
  const byChain = Object.fromEntries(sel.map(({ config, contract }) => [contract.chain, config]));
  expect([byChain.hyperevm.rpcUrl, byChain.hyperevm.fallbackRpcUrl, byChain.linea.fallbackRpcUrl])
    .toEqual([undefined, HYPEREVM_HISTORY_RPC_URL, SUPPLY_RPC_DEFAULTS.linea.rpcUrl]);
  for (const c of ["soneium", "citrea", "fluent"] as const) expect(byChain[c].rpcUrl).toBe(SUPPLY_RPC_DEFAULTS[c].rpcUrl);
});

it("names no latest-only route for a missing leg, which is always read at a pinned block", () => {
  const named = Object.values(REVIEWED_ONCHAIN_SUPPLY_PLANS).flatMap(({ missingLegs = [] }) => missingLegs)
    .flatMap(({ rpcUrl, fallbackRpcUrl }) => [rpcUrl, fallbackRpcUrl]).filter((url) => url !== undefined);
  expect(named.filter((url) => !supportsEvmRpcBlockSelectors(url))).toEqual([]);
  expect(named).toContain(HYPEREVM_HISTORY_RPC_URL);
});
