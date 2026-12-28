// Dependency-free so memory-constrained cron lanes (stale-pool refresh) can
// import the chain list without the fetcher's runtime graph.
/**
 * Aero (aero.xyz) — the 2026-10-22 merger of Aerodrome and Velodrome — across
 * its reviewed chains. Pools are read through the unindexed LpSugar v3 contracts
 * that `app.aero.xyz` configures. Each is pinned by its runtime code hash, read
 * on 2026-12-28, and its census must match every reviewed factory's
 * `allPoolsLength()`. Factories were reviewed against Dromos Labs'
 * deployment registries (`dromos-labs/metadex-public` and
 * `metadex-slipstream-public`, `deployment-addresses/`) and live
 * `allPoolsLength()` reads on 2026-10-23. Arc also carries the pre-merger
 * "Aero Lite" factories, which the DefiLlama Aero listing includes. Ink's
 * official state RPCs and CL/basic factories were verified on 2026-11-04.
 * Elysium's official public state RPC, CL factory (pinned in DefiLlama
 * adapters and 0x-settler) and canonical basic factories were verified live
 * via EIP-1898 canonical block-hash reads on 2026-12-07 (#1630).
 */
export const AERO_DEPLOYMENTS: readonly {
  chain: string;
  clFactories: readonly `0x${string}`[];
  stableFactories: readonly `0x${string}`[];
  volatileFactories: readonly `0x${string}`[];
  sugarAddress: `0x${string}`;
  /** keccak256 of the reviewed `eth_getCode` runtime bytecode. */
  sugarCodeHash: `0x${string}`;
}[] = [
  ...([
    ["base", "0x9cb220581b91b0c83223012fe69688b92ad07a76",
      "0x082965f28c1af8c7e236f8a8909596b01d8c6e72", "0xd7d4d803d3d26f2cc2a942131b50ac6af2ecff8b3a08e67e445d12364570eaee"],
    ["ethereum", "0xf4fd2e6c5b60c5b365cd1b96dd6245e6d60414c2",
      "0x5abf49c0d418c626685bac92cf8c20bb920fe23a", "0xc8b037fe217ec8afb323b031bf95b33db6eecfa3e5484ef8e7edf3c5a2cecc3f"],
    ["optimism", "0xfeab42d90055db3a0616249f76b6002d72266778",
      "0x81538a32f7c98796132de4f700eabdbe773be5be", "0x0b610991d14e88ea94ad390ccbd5e5ecd95bcdc0f0d61a7c15c3dbddabf431b1"],
    ["arbitrum", "0x88a60ee77392577c355c0acb2a8d476d5a4ec03a",
      "0x52b6f22bcffa44fb52c532892f08cf842fadbc15", "0x4c04014777f64e9f170ca988a6c2d21c2ffedfa169caff4dd614d68c82cebf48"],
    ["robinhood", "0xc63d7338c178e805c544b8f897066bd3bbcbe136",
      "0x548245396b5a74c416590580434b9e4bc4cfe3b6", "0x036fd81911769902efa11daff171939d61a9bc3575bbe4b8174f6a5d1e36364c"],
    ["ink", "0x7660bf2adefc687c22906112ca323d60a00358cf",
      "0x624df05c4584c1cfc1cb22f4b205af9e08ebd5d4", "0x30b2999154e49b7ebf138d138eec33f6549fade3fd795ab36342eb671f11cfa9"],
    ["elysium", "0xefd7a089d3057f05189b05f74ffcf30610c42891",
      "0xb1d0dffe6260982164b53edacd3ccd58b081889d", "0xab7a26365922f157b6734701c5d63b88284b9b27e624f5d85d5af2393b6fd4b9"],
  ] as const).map(([chain, clFactory, sugarAddress, sugarCodeHash]) => ({
    chain,
    clFactories: [clFactory],
    stableFactories: ["0x78589e876edcebdce72ee3436ab3c9ad3a7cef2d" as const],
    volatileFactories: ["0x8e6a9fcd1d638cc760ffba397605fe3355de76d2" as const],
    sugarAddress,
    sugarCodeHash,
  })),
  {
    chain: "arc",
    clFactories: ["0x7f83235643181e440433400a027618cd50879751", "0xb89df768af2cfe637ceb352c587fe8edaf491d03"],
    stableFactories: ["0x78589e876edcebdce72ee3436ab3c9ad3a7cef2d", "0xaed253f1ad84d99f2165256d701b2b481dd4cc16"],
    volatileFactories: ["0x8e6a9fcd1d638cc760ffba397605fe3355de76d2", "0x9bc8b3f60d349d687fb44a018967025e3741f9a5"],
    sugarAddress: "0x7b308986982153940a8c6b346730121fa83e682a",
    sugarCodeHash: "0x8d61c96870767cbd1f11c25991bdee192e45d9ed6e0cd28ed837ca227f4f3412",
  },
];

export const AERO_CHAINS: readonly string[] = AERO_DEPLOYMENTS.map((deployment) => deployment.chain);
