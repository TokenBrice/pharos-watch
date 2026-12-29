import type { DdrPredictionErratum } from "../../types/depeg-resolver";

/** The highest id breaks ties when multiple corrections share a publication second. */
export function newestErratumFirst(left: DdrPredictionErratum, right: DdrPredictionErratum): number {
  return right.createdAt - left.createdAt || right.id - left.id;
}
