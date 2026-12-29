import { interpretCoinPatch, TUNED_COIN_FIELDS, type CoinPatch, type CoinPatchIntent } from "@shared/lib/telegram-mini-app-patch";
import type { PresetAlertType } from "./constants";
import { familyCoverage } from "./format";
import type { TelegramMiniAppClientSnapshot } from "./mini-app-api";
import type {
  CoalescibleMutationOperation,
  SubscribedCoin,
  TelegramAlertType,
  TelegramDepegStepBps,
  TelegramMiniAppOperation,
  TelegramMiniAppState,
} from "./types";

type SetCoinOperation = Extract<TelegramMiniAppOperation, { kind: "set-coin" }>;
export type FollowPresetOperation = Extract<TelegramMiniAppOperation, { kind: "follow-preset" }>;

interface NormalizedCoinTarget extends CoinPatchIntent {
  kind: "set-coin";
  stablecoinId: string;
}

interface NormalizedPresetTarget {
  kind: "follow-preset";
  presetId: FollowPresetOperation["presetId"];
  alertTypes: Partial<Record<PresetAlertType, boolean>>;
  depegStepBps?: TelegramDepegStepBps | null;
}

type NormalizedQueuedTarget = NormalizedCoinTarget | NormalizedPresetTarget;

export type MutationWaiter = (snapshot: TelegramMiniAppClientSnapshot | null) => void;

export type LaneState =
  | { phase: "idle" }
  | {
      phase: "inflight";
      epoch: number;
      operation: TelegramMiniAppOperation;
      waiters: MutationWaiter[];
    }
  | {
      phase: "inflight+queued";
      epoch: number;
      operation: CoalescibleMutationOperation;
      waiters: MutationWaiter[];
      queued: NormalizedQueuedTarget;
      queuedWaiters: MutationWaiter[];
    };

function canCoalesce(
  inflight: TelegramMiniAppOperation,
  incoming: TelegramMiniAppOperation,
): incoming is CoalescibleMutationOperation {
  if (inflight.kind === "set-coin" && incoming.kind === "set-coin") {
    return inflight.stablecoinId === incoming.stablecoinId;
  }
  if (inflight.kind === "follow-preset" && incoming.kind === "follow-preset") {
    return inflight.presetId === incoming.presetId;
  }
  return false;
}

function mergeCoinTarget(base: NormalizedCoinTarget | null, operation: SetCoinOperation): NormalizedCoinTarget {
  const intent = interpretCoinPatch(operation.patch);
  return {
    ...base,
    ...intent,
    kind: "set-coin",
    stablecoinId: operation.stablecoinId,
    alertTypes: { ...base?.alertTypes, ...intent.alertTypes },
    explicitFlags: { ...base?.explicitFlags, ...intent.explicitFlags },
  };
}

/**
 * Merge `follow-preset` fields strictly by field presence without ever
 * reconstructing untouched booleans from an older snapshot.
 */
function mergePresetTarget(base: NormalizedPresetTarget | null, operation: FollowPresetOperation): NormalizedPresetTarget {
  const next: NormalizedPresetTarget = base
    ? {
        kind: "follow-preset",
        presetId: base.presetId,
        alertTypes: { ...base.alertTypes },
        ...("depegStepBps" in base ? { depegStepBps: base.depegStepBps } : {}),
      }
    : {
        kind: "follow-preset",
        presetId: operation.presetId,
        alertTypes: {},
      };

  if (operation.alertTypes.dews !== undefined) {
    next.alertTypes.dews = operation.alertTypes.dews;
  }
  if (operation.alertTypes.safety !== undefined) {
    next.alertTypes.safety = operation.alertTypes.safety;
  }

  if (operation.alertTypes.depeg === false) {
    next.alertTypes.depeg = false;
    next.depegStepBps = null;
  } else {
    if (operation.alertTypes.depeg === true) {
      next.alertTypes.depeg = true;
    }
    if (operation.depegStepBps !== undefined) {
      next.depegStepBps = operation.depegStepBps;
      if (operation.depegStepBps !== null || next.alertTypes.depeg === false) {
        next.alertTypes.depeg = true;
      }
    }
  }

  return next;
}

export function mergeCoalescibleTarget(
  base: NormalizedQueuedTarget | null,
  operation: CoalescibleMutationOperation,
): NormalizedQueuedTarget {
  if (operation.kind === "set-coin") {
    return mergeCoinTarget(base?.kind === "set-coin" ? base : null, operation);
  }
  return mergePresetTarget(base?.kind === "follow-preset" ? base : null, operation);
}

export function toDisplayQueuedOperation(target: NormalizedQueuedTarget): CoalescibleMutationOperation {
  if (target.kind === "set-coin") {
    const patch: CoinPatch = {};
    if (Object.keys(target.alertTypes).length > 0) patch.alertTypes = { ...target.alertTypes };
    if ("dewsMinBand" in target && target.alertTypes.dews !== false) patch.dewsMinBand = target.dewsMinBand;
    if ("depegStepBps" in target && target.alertTypes.depeg !== false) patch.depegStepBps = target.depegStepBps;
    if ("safetyMode" in target && target.alertTypes.safety !== false) patch.safetyMode = target.safetyMode;
    return { kind: "set-coin", stablecoinId: target.stablecoinId, patch };
  }
  return {
    kind: "follow-preset",
    presetId: target.presetId,
    alertTypes: { ...target.alertTypes },
    ...("depegStepBps" in target && target.alertTypes.depeg !== false ? { depegStepBps: target.depegStepBps } : {}),
  };
}

function isCoinOverrideSatisfied(
  stablecoinId: string,
  coin: SubscribedCoin,
  family: TelegramAlertType,
  targetEnabled: boolean,
  snapshotState: TelegramMiniAppState,
): boolean {
  if (coin.alertOverrides !== undefined) {
    return coin.alertOverrides[family] === true;
  }
  if (targetEnabled) return true;
  return familyCoverage(
    stablecoinId,
    coin,
    family,
    snapshotState.subscriber.globalAlerts,
    snapshotState.presets,
  ).kind === "off";
}

function diffCoinTarget(target: NormalizedCoinTarget, snapshotState: TelegramMiniAppState): SetCoinOperation | null {
  const coin = snapshotState.subscriptions.find((entry) => entry.stablecoinId === target.stablecoinId) ?? null;
  const residualAlertTypes: Partial<Record<TelegramAlertType, boolean>> = {};
  const residualPatch: CoinPatch = {};

  for (const [family, tuningKey] of TUNED_COIN_FIELDS) {
    const desiredFlag = target.alertTypes[family];
    const tuningTouched = tuningKey in target;
    if (desiredFlag === undefined && !tuningTouched) continue;

    if (desiredFlag === false) {
      const satisfied = coin != null
        && coin.alertTypes[family] === false
        && isCoinOverrideSatisfied(target.stablecoinId, coin, family, false, snapshotState)
        && coin[tuningKey] === null;
      if (!satisfied) {
        residualAlertTypes[family] = false;
      }
      continue;
    }

    const flagSatisfied = coin != null
      && coin.alertTypes[family] === true
      && isCoinOverrideSatisfied(target.stablecoinId, coin, family, true, snapshotState);
    const tuningSatisfied = !tuningTouched || (coin != null && coin[tuningKey] === target[tuningKey]);

    if (!flagSatisfied || !tuningSatisfied) {
      if (tuningTouched) {
        if (tuningKey === "dewsMinBand") residualPatch.dewsMinBand = target.dewsMinBand;
        else if (tuningKey === "depegStepBps") residualPatch.depegStepBps = target.depegStepBps;
        else residualPatch.safetyMode = target.safetyMode;
      }
      if (desiredFlag === true && (!flagSatisfied || target.explicitFlags[family])) {
        residualAlertTypes[family] = true;
      }
    }
  }

  for (const plainType of ["reserve", "freeze", "launch"] as const) {
    const desired = target.alertTypes[plainType];
    if (desired === undefined) continue;
    const satisfied = coin != null
      && coin.alertTypes[plainType] === desired
      && isCoinOverrideSatisfied(target.stablecoinId, coin, plainType, desired, snapshotState);
    if (!satisfied) {
      residualAlertTypes[plainType] = desired;
    }
  }

  if (Object.keys(residualAlertTypes).length > 0) {
    residualPatch.alertTypes = residualAlertTypes;
  }
  if (Object.keys(residualPatch).length === 0) return null;
  return { kind: "set-coin", stablecoinId: target.stablecoinId, patch: residualPatch };
}

function diffPresetTarget(target: NormalizedPresetTarget, snapshotState: TelegramMiniAppState): FollowPresetOperation | null {
  const followed = snapshotState.presets.find((preset) => preset.id === target.presetId) ?? null;
  const residualAlertTypes: Partial<Record<PresetAlertType, boolean>> = {};
  let residualStep: TelegramDepegStepBps | null | undefined;
  let includeStep = false;

  for (const family of ["dews", "depeg", "safety"] as const) {
    const desired = target.alertTypes[family];
    if (desired === undefined) continue;
    if (!followed || followed.alertTypes[family] !== desired) {
      residualAlertTypes[family] = desired;
    }
  }

  if ("depegStepBps" in target) {
    if (target.alertTypes.depeg === false) {
      if (!followed || followed.alertTypes.depeg !== false || followed.depegStepBps !== null) {
        residualAlertTypes.depeg = false;
        residualStep = null;
        includeStep = true;
      }
    } else if (!followed || followed.depegStepBps !== target.depegStepBps) {
      residualStep = target.depegStepBps;
      includeStep = true;
      if (target.alertTypes.depeg === true && residualAlertTypes.depeg === undefined) {
        residualAlertTypes.depeg = true;
      }
    }
  }

  if (Object.keys(residualAlertTypes).length === 0 && !includeStep) return null;
  return {
    kind: "follow-preset",
    presetId: target.presetId,
    alertTypes: residualAlertTypes,
    ...(includeStep ? { depegStepBps: residualStep } : {}),
  };
}

export function diffQueuedTarget(
  target: NormalizedQueuedTarget,
  snapshotState: TelegramMiniAppState,
): CoalescibleMutationOperation | null {
  return target.kind === "set-coin"
    ? diffCoinTarget(target, snapshotState)
    : diffPresetTarget(target, snapshotState);
}

export function getIntendedCoinValue(
  lane: LaneState,
  coinId: string,
  family: TelegramAlertType,
  confirmedValue: boolean,
): boolean {
  if (lane.phase === "idle") return confirmedValue;
  if (lane.phase === "inflight+queued" && lane.queued.kind === "set-coin" && lane.queued.stablecoinId === coinId) {
    const queuedFlag = lane.queued.alertTypes[family];
    if (queuedFlag !== undefined) return queuedFlag;
  }
  if (lane.operation.kind === "set-coin" && lane.operation.stablecoinId === coinId) {
    const inflightTarget = mergeCoinTarget(null, lane.operation);
    const inflightFlag = inflightTarget.alertTypes[family];
    if (inflightFlag !== undefined) return inflightFlag;
  }
  return confirmedValue;
}

export function getIntendedPresetValue(
  lane: LaneState,
  presetId: FollowPresetOperation["presetId"],
  family: PresetAlertType,
  confirmedValue: boolean,
): boolean {
  if (lane.phase === "idle") return confirmedValue;
  if (lane.phase === "inflight+queued" && lane.queued.kind === "follow-preset" && lane.queued.presetId === presetId) {
    const queuedFlag = lane.queued.alertTypes[family];
    if (queuedFlag !== undefined) return queuedFlag;
  }
  if (lane.operation.kind === "follow-preset" && lane.operation.presetId === presetId) {
    const inflightTarget = mergePresetTarget(null, lane.operation);
    const inflightFlag = inflightTarget.alertTypes[family];
    if (inflightFlag !== undefined) return inflightFlag;
  }
  return confirmedValue;
}

/** A non-coalescible write must leave the active lane and all its waiters untouched. */
export function queueMutation(
  lane: Exclude<LaneState, { phase: "idle" }>,
  incoming: TelegramMiniAppOperation,
  waiter: MutationWaiter,
): Extract<LaneState, { phase: "inflight+queued" }> | null {
  if (!canCoalesce(lane.operation, incoming)) return null;
  const previous = lane.phase === "inflight+queued" ? lane : null;
  return {
    phase: "inflight+queued",
    epoch: lane.epoch,
    operation: lane.operation as CoalescibleMutationOperation,
    waiters: lane.waiters,
    queued: mergeCoalescibleTarget(previous?.queued ?? null, incoming),
    queuedWaiters: [...(previous?.queuedWaiters ?? []), waiter],
  };
}

export function planQueuedMutation(
  target: NormalizedQueuedTarget,
  next: TelegramMiniAppState,
  guards: { accountChanged: boolean; sameLaunch: boolean; authExpired: boolean; writesAllowed: boolean },
) {
  if (guards.accountChanged) return { kind: "account-changed" } as const;
  const residual = diffQueuedTarget(target, next);
  if (!residual) return { kind: "satisfied" } as const;
  if (guards.sameLaunch && !guards.authExpired && guards.writesAllowed && next.viewer.canMutate) {
    return { kind: "dispatch", residual } as const;
  }
  if (guards.authExpired || next.viewer.mutationBlockReason === "stale-auth") {
    return { kind: "stale-auth", residual } as const;
  }
  return { kind: "discard" } as const;
}
