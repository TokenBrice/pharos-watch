/**
 * Mint/Burn Bridge Classifier — Pure Logic
 *
 * Thin dispatcher that applies the default classification and forwards to the
 * right per-protocol helper in `./mint-burn-bridge-classifier-protocols.ts`.
 * Shared types live in `./mint-burn-bridge-classifier-types.ts` (re-exported
 * here so existing import paths keep working).
 *
 * Pure function: no I/O, no DB access.
 * Async orchestration wrapper: ../mint-burn-pipeline/classification.ts
 */
import { normalizeMintBurnBridgeDetections, type MintBurnBridgeDetection } from "./mint-burn-contracts-types";
import type {
  MintBurnBridgeClassifiableRow,
  MintBurnTxContext,
} from "./mint-burn-bridge-classifier-types";
import {
  classifyCompositeBridge,
  setDefaultClassification,
} from "./mint-burn-bridge-classifier-protocols";

export type {
  MintBurnBridgeClassifiableRow,
  MintBurnTxContext,
} from "./mint-burn-bridge-classifier-types";

export function classifyBridgeAwareBurnRows(
  rows: MintBurnBridgeClassifiableRow[],
  detection: MintBurnBridgeDetection | undefined,
  txContextByHash: Map<string, MintBurnTxContext | null>,
): void {
  for (const row of rows) {
    setDefaultClassification(row);
  }

  const detectors = normalizeMintBurnBridgeDetections(detection);
  if (detectors.length === 0) return;

  classifyCompositeBridge(rows, detectors, txContextByHash);
}
