import { ALERT_LABELS, SNOOZE_DURATION_LABELS, presetLabel as presetCopyLabel } from "./constants";
import { formatQuietHoursRange } from "./format";
import type { TelegramMiniAppClientSnapshot } from "./mini-app-api";
import type { TelegramMiniAppOperation, TelegramMiniAppState } from "./types";

export type MutationIntent = TelegramMiniAppOperation | Pick<
  Extract<TelegramMiniAppOperation, { kind: "apply-bulk-watchlist" }>,
  "kind" | "addStablecoinIds" | "removeStablecoinIds"
>;
type BulkResult = NonNullable<TelegramMiniAppClientSnapshot["bulkResult"]>;

function coinSymbol(state: TelegramMiniAppState | null, stablecoinId: string): string {
  return state?.subscriptions.find((c) => c.stablecoinId === stablecoinId)?.symbol
    ?? state?.catalog.searchableCoins.find((c) => c.stablecoinId === stablecoinId)?.symbol
    ?? "Coin";
}

function presetLabel(state: TelegramMiniAppState | null, presetId: string): string {
  return presetCopyLabel(presetId, state?.presets.find((preset) => preset.id === presetId)?.label
    ?? state?.catalog.recommendedPresets.find((preset) => preset.id === presetId)?.label
    ?? "Preset");
}

function countCoins(count: number): string {
  return `${count} ${count === 1 ? "coin" : "coins"}`;
}

function formatRemovalSourceImpact(
  state: TelegramMiniAppState | null,
  sourceImpact: BulkResult["sourceImpact"] | undefined,
): string {
  if (!sourceImpact || sourceImpact.length === 0) return "";
  const stillCovered = sourceImpact.filter(
    (entry) => entry.action === "remove" && entry.inheritedSourcesAfter.length > 0,
  );
  if (stillCovered.length === 0) return "";
  if (stillCovered.length === 1) {
    const entry = stillCovered[0]!;
    const hasPreset = entry.inheritedSourcesAfter.includes("preset");
    const hasGlobal = entry.inheritedSourcesAfter.includes("global");
    const sourceText = hasPreset && hasGlobal
      ? "a preset and All stablecoins"
      : hasPreset
        ? "a preset"
        : "All stablecoins";
    return ` ${coinSymbol(state, entry.stablecoinId)} is still covered by ${sourceText}.`;
  }
  return ` ${stillCovered.length} still covered by presets or All stablecoins.`;
}

/** User-facing confirmation for a saved change; also the stale-auth "Not saved" intent. */
export function mutationSuccessAnnouncement(
  operation: MutationIntent,
  state: TelegramMiniAppState | null,
  appliedBulk?: BulkResult,
): string {
  switch (operation.kind) {
    case "preview-bulk-watchlist":
    case "confirm-bulk-watchlist":
    case "apply-bulk-watchlist": {
      // The server may classify part of the selection as already matching; report
      // the actual applied adds/removes and any remaining inherited coverage.
      const added = appliedBulk?.adds.length ?? operation.addStablecoinIds.length;
      const removed = appliedBulk?.removes.length ?? operation.removeStablecoinIds.length;
      const impactSuffix = formatRemovalSourceImpact(state, appliedBulk?.sourceImpact);
      if (removed === 0) return `Added ${countCoins(added)}.`;
      if (added === 0) return `Removed ${countCoins(removed)}.${impactSuffix}`;
      return `Added ${countCoins(added)}, removed ${removed}.${impactSuffix}`;
    }
    case "undo-bulk-watchlist":
      return "Change undone.";
    case "recommended-setup":
      return "Following USD Top 25: early warnings and depegs.";
    case "set-global":
      return `All stablecoins: ${ALERT_LABELS[operation.alertType]} ${operation.enabled ? "on" : "off"}.`;
    case "set-global-depeg-step":
      return "All stablecoins: depeg alerts updated.";
    case "set-quiet-hours":
      return operation.enabled
        ? operation.startHourUtc != null && operation.endHourUtc != null
          ? `Quiet hours ${formatQuietHoursRange(operation.startHourUtc, operation.endHourUtc)}.`
          : "Quiet hours on."
        : "Quiet hours off.";
    case "clear-snooze":
      return "Alerts resumed.";
    case "set-coin": {
      const symbol = coinSymbol(state, operation.stablecoinId);
      const changed = Object.entries(operation.patch.alertTypes ?? {});
      if (changed.length === 1 && Object.keys(operation.patch).length === 1) {
        const [type, enabled] = changed[0] as [keyof typeof ALERT_LABELS, boolean];
        return `${symbol}: ${ALERT_LABELS[type]} ${enabled ? "on" : "off"}.`;
      }
      if ("depegStepBps" in operation.patch && Object.keys(operation.patch).length === 1) {
        return `${symbol}: depeg alerts updated.`;
      }
      return `${symbol} updated.`;
    }
    case "remove-coin":
      return `${coinSymbol(state, operation.stablecoinId)} removed.`;
    case "set-snooze":
      return `Paused for ${SNOOZE_DURATION_LABELS[operation.durationToken]}.`;
    case "pause":
      return "Alerts paused until you resume.";
    case "set-coin-snooze": {
      const symbol = coinSymbol(state, operation.stablecoinId);
      return operation.durationToken === "clear"
        ? `${symbol} snooze cleared.`
        : `${symbol} snoozed for ${SNOOZE_DURATION_LABELS[operation.durationToken]}.`;
    }
    case "set-timezone":
      return operation.timezone == null ? "Time zone cleared." : `Time zone set to ${operation.timezone}.`;
    case "unsubscribe-all":
      return "Unsubscribed from all alerts.";
    case "forget-me":
      return "All your data has been deleted.";
    case "follow-preset":
      return state?.presets.some((preset) => preset.id === operation.presetId)
        ? `${presetLabel(state, operation.presetId)} updated.`
        : `Following ${presetLabel(state, operation.presetId)}.`;
    case "unfollow-preset":
      return `Unfollowed ${presetLabel(state, operation.presetId)}.`;
  }
}

export function staleAuthIntent(operation: MutationIntent, state: TelegramMiniAppState | null): string {
  if (operation.kind === "forget-me") return "Data deletion was not run.";
  return `Not saved: ${mutationSuccessAnnouncement(operation, state)}`;
}

/** One snackbar message. Errors persist until dismissed; success hides itself. */
export interface MiniAppNotice {
  id: number;
  tone: "success" | "error";
  text: string;
  /** Present while an undo for this change is still valid. */
  undoLabel?: string;
  /** Present on ambiguous write failures so the user can refresh server truth inline. */
  refreshAction?: boolean;
}

export interface MiniAppStaleAuthState {
  /** Monotonic ID so repeating an unsaved edit on the same control re-shows the snackbar. */
  id: number;
  intent: string | null;
}
