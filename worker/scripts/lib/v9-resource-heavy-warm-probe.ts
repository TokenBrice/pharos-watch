// Diagnostic-only `heavy-warm` resource entry (never a PR gate): reuses the
// compute probe lifecycle and loads the capture/observer graph only inside
// `prepare`, after cycle-0 `module-initialized`, so that boundary is unchanged.
import { runResourceComputeProbe } from "../../src/lib/__tests__/safety-score-v9-resource-probe.test-support";

await runResourceComputeProbe(async ({ db, install, observer }) => {
  install(1);
  // Deliberately exercise the heavy module-loading boundary only in this profile.
  const { buildNativeSafetyScoreV9Capture } = await import("../../src/lib/__tests__/safety-score-v9-capture.test-support");
  const { observeSafetyScoreV9TransferMaterialityGeneration } = await import("../../src/lib/safety-score-v9/transfer-materiality-observer");
  const { offlineTransferMaterialityDependencies } = await import("@shared/test-utils/v9-resource-offline");
  const { input } = await buildNativeSafetyScoreV9Capture(db);
  await observeSafetyScoreV9TransferMaterialityGeneration({
    activeAssetIds: input.activeAssetIds, baseInputGenerationId: input.baseInputGenerationId,
    registryFingerprint: input.registryFingerprint, scoringClockSec: input.clockSec,
    providerSupplyInput: input, chainRpcs: new Map(),
  }, offlineTransferMaterialityDependencies);
  observer?.("prep-complete");
});
