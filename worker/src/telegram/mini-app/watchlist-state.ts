/**
 * Packed watchlist row state used by the Mini App bulk watchlist editor and
 * its preview/undo fingerprints. Each row packs to `<id>~<base36 bitfield>`.
 */

import { fnv1a32Hex } from "@shared/lib/fnv1a";
import { TELEGRAM_MINI_APP_CATALOG_VERSION } from "@shared/lib/telegram-mini-app-catalog";

export const WATCHLIST_REGISTRY_VERSION = TELEGRAM_MINI_APP_CATALOG_VERSION;

export interface WatchlistDirectState {
  stablecoinId: string;
  alertDews: boolean;
  alertDepeg: boolean;
  alertSafety: boolean;
  alertLaunch: boolean;
  alertReserve: boolean;
  alertFreeze?: boolean;
  overrideDews: boolean;
  overrideDepeg: boolean;
  overrideSafety: boolean;
  overrideLaunch: boolean;
  overrideReserve: boolean;
  overrideFreeze?: boolean;
  dewsMinBand: "ALERT" | "WARNING" | "DANGER" | null;
  safetyMode: "all" | "downgrade-only" | "upgrade-only" | null;
  depegWorseningBpsStep: 100 | 250 | 500 | null;
}

export interface WatchlistPresetState {
  presetId: string;
  alertDews: boolean;
  alertDepeg: boolean;
  alertSafety: boolean;
  depegWorseningBpsStep: 100 | 250 | 500 | null;
}

export interface WatchlistState {
  registryVersion: string;
  direct: WatchlistDirectState[];
  presets: WatchlistPresetState[];
}

function bit(value: boolean, position: number): number {
  return value ? (1 << position) : 0;
}

function encodeDewsBand(value: WatchlistDirectState["dewsMinBand"]): number {
  return value === "ALERT" ? 1 : value === "WARNING" ? 2 : value === "DANGER" ? 3 : 0;
}

function encodeSafetyMode(value: WatchlistDirectState["safetyMode"]): number {
  return value === "all" ? 1 : value === "downgrade-only" ? 2 : value === "upgrade-only" ? 3 : 0;
}

function encodeDepegStep(value: 100 | 250 | 500 | null): number {
  return value === 100 ? 1 : value === 250 ? 2 : value === 500 ? 3 : 0;
}

export function packWatchlistDirectState(row: WatchlistDirectState): string {
  const packed = bit(row.alertDews, 0)
    | bit(row.alertDepeg, 1)
    | bit(row.alertSafety, 2)
    | bit(row.alertLaunch, 3)
    | bit(row.alertReserve, 4)
    | bit(Boolean(row.alertFreeze), 16)
    | bit(row.overrideDews, 5)
    | bit(row.overrideDepeg, 6)
    | bit(row.overrideSafety, 7)
    | bit(row.overrideLaunch, 8)
    | bit(row.overrideReserve, 9)
    | bit(Boolean(row.overrideFreeze), 17)
    | (encodeDewsBand(row.dewsMinBand) << 10)
    | (encodeSafetyMode(row.safetyMode) << 12)
    | (encodeDepegStep(row.depegWorseningBpsStep) << 14);
  return `${row.stablecoinId}~${packed.toString(36)}`;
}

export interface StoredDirectFingerprintRow extends WatchlistDirectState {
  snoozeUntilTs: number | null;
}

export function emptyWatchlistDirectState(stablecoinId: string): WatchlistDirectState {
  return {
    stablecoinId,
    alertDews: false,
    alertDepeg: false,
    alertSafety: false,
    alertLaunch: false,
    alertReserve: false,
    alertFreeze: false,
    overrideDews: false,
    overrideDepeg: false,
    overrideSafety: false,
    overrideLaunch: false,
    overrideReserve: false,
    overrideFreeze: false,
    dewsMinBand: null,
    safetyMode: null,
    depegWorseningBpsStep: null,
  };
}

/**
 * Deterministic direct-state fingerprint covering ALL stored direct rows
 * (including dormant/retired-launch and inert rows: 6 enable bits, 6 override
 * bits, normalized tunings, raw snooze timestamp) plus `subscriberExists` to
 * distinguish an absent subscriber from an existing subscriber at generation 0.
 */
export function computeDirectStateFingerprint(input: {
  subscriberExists: boolean;
  rows: readonly StoredDirectFingerprintRow[];
}): string {
  const canonicalRows = [...input.rows]
    .sort((left, right) => (left.stablecoinId < right.stablecoinId ? -1 : left.stablecoinId > right.stablecoinId ? 1 : 0))
    .map((row) => [packWatchlistDirectState(row), row.snoozeUntilTs ?? null] as const);
  const serialized = JSON.stringify({
    v: 1,
    subscriberExists: input.subscriberExists,
    rows: canonicalRows,
  });
  return `direct-v1-${serialized.length}-${fnv1a32Hex(serialized)}`;
}
