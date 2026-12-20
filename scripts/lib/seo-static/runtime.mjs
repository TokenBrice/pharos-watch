import { isMainThread, workerData } from "node:worker_threads";

export const IS_PAGE_RECORD_WORKER = !isMainThread && workerData?.kind === "pharos-seo-page-records";

export let JSDOM;
export let API_HOSTNAME;
export let dossierOgFallbackPath;
export let isEvergreenImageHash;
export let socialPreviewAssetIdentity;
export let admitSafetyScoresPreviewRows;
export let SAFETY_SCORES_PREVIEW_PROJECTION_VERSIONS;
export let SAFETY_SCORES_PREVIEW_MAX_ROWS;
if (!IS_PAGE_RECORD_WORKER) {
  ({ JSDOM } = await import("jsdom"));
  const [{ register: registerCommonJs }, { register: registerEsm }] = await Promise.all([
    import("tsx/cjs/api"),
    import("tsx/esm/api"),
  ]);
  registerCommonJs();
  registerEsm();
  ({ API_HOSTNAME } = await import("../../../shared/lib/runtime-origins.ts"));
  ({ dossierOgFallbackPath, isEvergreenImageHash, socialPreviewAssetIdentity } = await import("../../../shared/lib/social-preview-asset.ts"));
  ({ admitSafetyScoresPreviewRows, SAFETY_SCORES_PREVIEW_PROJECTION_VERSIONS, SAFETY_SCORES_PREVIEW_MAX_ROWS } =
    await import("../../../src/lib/safety-grade-snapshot.ts"));
}
