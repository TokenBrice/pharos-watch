// Wrangler's Text rule (`worker/wrangler.heavy.toml`) and Vitest's raw alias expose
// the packed full catalog JSON as raw UTF-8 text parsed by `worker/src/lib/full-stablecoin-catalog.ts`.
declare const packedAssetText: string;
export default packedAssetText;
