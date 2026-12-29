// A Morpho vault requires both probes. Import the pair only for these two
// liquidity sources, then run the lender census after ordinary I/O settles.
export { fetchMorphoVaultV1Liquidity, fetchMorphoVaultV2Liquidity } from "./capacity-morpho";
export { accruedMorphoLenderAssets, observeMorphoLenderBook } from "./morpho-lender-book";
