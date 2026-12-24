/**
 * Reviewed representation stock already included in its canonical chain's register.
 * Kept apart from the probe plans so the Safety Score evaluator can read it without them.
 */
export const CURATED_AGGREGATE_EXCLUDED_REPRESENTATIONS: Readonly<Record<
  string,
  readonly { chain: string; address: string; canonicalChain: string }[]
>> = {
  // Reviewed 2026-10-25: Stellar's issuer metadata names its Ethereum escrow;
  // Solana burn/Ethereum release pairs identify separate conserved custody.
  // shortcut: remote custody stays on Ethereum, split when mixed native/escrow accounting is supported.
  "jaaa-janus-henderson-anemoy": [
    { chain: "solana", address: "AAAJXeGjpKu7W3X4QTSU4pm1Wbj4G2LPcdg7A6xJLLyG", canonicalChain: "ethereum" },
    { chain: "stellar", address: "CDV6U7OEVY6KUEJ4WNS63AYB6RFU3BAE7AZJOQ7LPH447C6NWUXEZZSO", canonicalChain: "ethereum" },
  ],
  // Reviewed 2026-12-24: Stellar's 4,547,091.586899 shares (ledger 66163570) match the
  // 4,547,091.586898 in Ethereum escrow 0x528d…af25d (block 26699731).
  "jtrsy-anemoy": [
    { chain: "stellar", address: "CBHOEKLWTB6HR2A3IXHIIMQG5FOXWXS6EG4Q5YJDRPMXPCX7M24CYR2O", canonicalChain: "ethereum" },
  ],
  "eurc-circle": [
    { chain: "polygon", address: "0x8a037dbca8134ffc72c362e394e35e0cad618f85", canonicalChain: "ethereum" },
    { chain: "sonic", address: "0xe715cba7b5ccb33790cebff1436809d36cb17e57", canonicalChain: "ethereum" },
    { chain: "tempo", address: "0x20c0000000000000000000001621e21f71cf12fb", canonicalChain: "ethereum" },
    { chain: "cardano", address: "25c5de5f5b286073c593edfd77b48abc7a48e5a4f3d4cd9d428ff93545555243", canonicalChain: "ethereum" },
    { chain: "optimism", address: "0xdcb612005417dc906ff72c87df732e5a90d49e11", canonicalChain: "ethereum" },
  ],
};
