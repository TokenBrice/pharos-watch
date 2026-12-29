"use client";

import { useCallback, useRef, useState, type RefObject } from "react";
import { presetLabel as presetCopyLabel } from "./constants";
import type { TelegramMiniAppClientSnapshot } from "./mini-app-api";
import type { MutationIntent } from "./mutation-feedback";
import { canUseTelegramPopup, type TelegramWebAppSdk } from "./telegram-sdk";
import type { FollowedPreset, SubscribedCoin, TelegramMiniAppOperation, TelegramMiniAppState } from "./types";

export interface DispatchMutationOptions {
  successMessage?: string;
  /** Derive undo from the server response snapshot (used by `remove-coin`). */
  useResponseUndo?: boolean;
}

function confirmThenFire(
  confirmFn: TelegramWebAppSdk["showConfirm"] | undefined,
  message: string,
  fire: () => void,
  cancel?: () => void,
) {
  if (!confirmFn) {
    fire();
    return;
  }
  confirmFn(message, (confirmed) => {
    if (confirmed) fire();
    else cancel?.();
  });
}

interface MutationActionsArgs {
  webApp: TelegramWebAppSdk | null;
  dispatchMutation: (operation: TelegramMiniAppOperation, options?: DispatchMutationOptions) => Promise<TelegramMiniAppClientSnapshot | null>;
  launchBlocksEdit: (intent: MutationIntent) => boolean;
  clearUndo: () => void;
  stateRef: RefObject<TelegramMiniAppState | null>;
  launchEpochRef: RefObject<number>;
  mountedRef: RefObject<boolean>;
  terminalRef: RefObject<boolean>;
  setHomeScreenStatus: (status: string) => void;
}

export function useMutationActions({
  webApp, dispatchMutation, launchBlocksEdit, clearUndo, stateRef, launchEpochRef,
  mountedRef, terminalRef, setHomeScreenStatus,
}: MutationActionsArgs) {
  const showConfirm = webApp?.showConfirm;
  const mutate = useCallback((operation: TelegramMiniAppOperation) => {
    void dispatchMutation(operation);
  }, [dispatchMutation]);

  const applyBulkWatchlist = useCallback(async (addStablecoinIds: string[], removeStablecoinIds: string[]): Promise<boolean> => {
    const proof = stateRef.current?.directStateProof;
    if (proof == null) {
      launchBlocksEdit({ kind: "apply-bulk-watchlist", addStablecoinIds, removeStablecoinIds });
      return false;
    }
    const next = await dispatchMutation(
      {
        kind: "apply-bulk-watchlist",
        addStablecoinIds,
        removeStablecoinIds,
        expectedPreferenceGeneration: proof.preferenceGeneration,
        expectedDirectFingerprint: proof.directFingerprint,
      },
      { useResponseUndo: true },
    );
    return next != null;
  }, [dispatchMutation, launchBlocksEdit, stateRef]);

  const isDialogStillValid = useCallback((originEpoch: number) =>
    mountedRef.current && !terminalRef.current && launchEpochRef.current === originEpoch,
  [launchEpochRef, mountedRef, terminalRef]);

  const remove = useCallback((coin: SubscribedCoin, coveredBySource?: string | null) => new Promise<boolean>((resolve) => {
    const originEpoch = launchEpochRef.current;
    const fire = () => {
      if (!isDialogStillValid(originEpoch)) {
        resolve(false);
        return;
      }
      void (async () => {
        const message = coveredBySource
          ? `${coin.symbol} reset to ${coveredBySource} settings.`
          : `${coin.symbol} removed.`;
        const next = await dispatchMutation(
          { kind: "remove-coin", stablecoinId: coin.stablecoinId },
          { successMessage: message, useResponseUndo: true },
        );
        resolve(next != null);
      })();
    };
    const confirmMessage = coveredBySource
      ? `${coin.symbol} goes back to ${coveredBySource} alerts. Your changes for ${coin.symbol} are removed.`
      : `Remove ${coin.symbol} from your coins?`;
    confirmThenFire(showConfirm, confirmMessage, fire, () => resolve(false));
  }), [dispatchMutation, isDialogStillValid, launchEpochRef, showConfirm]);

  const unfollowPreset = useCallback((preset: FollowedPreset) => new Promise<boolean>((resolve) => {
    const originEpoch = launchEpochRef.current;
    // Group membership is dynamic, so always confirm when the bridge exposes a native sheet (T-48).
    confirmThenFire(showConfirm, `Unfollow ${presetCopyLabel(preset.id, preset.label)}? Coins you added yourself stay as they are.`, () => {
      if (!isDialogStillValid(originEpoch)) {
        resolve(false);
        return;
      }
      void dispatchMutation({ kind: "unfollow-preset", presetId: preset.id }).then((next) => resolve(next != null));
    }, () => resolve(false));
  }), [dispatchMutation, isDialogStillValid, launchEpochRef, showConfirm]);

  const pause = useCallback(() => {
    void dispatchMutation({ kind: "pause" });
  }, [dispatchMutation]);

  const unsubscribeAll = useCallback(() => {
    const originEpoch = launchEpochRef.current;
    // R3 fix: clear any pending undo before unsubscribing-all so the snackbar cannot
    // re-add a coin to a now-empty subscriber row.
    const fire = () => {
      if (!isDialogStillValid(originEpoch)) return;
      clearUndo();
      void dispatchMutation({ kind: "unsubscribe-all" });
    };
    confirmThenFire(showConfirm, "Unsubscribe from all alerts? This clears every coin, preset, and All stablecoins setting.", fire);
  }, [clearUndo, dispatchMutation, isDialogStillValid, launchEpochRef, showConfirm]);

  const forgetMe = useCallback(() => {
    const originEpoch = launchEpochRef.current;
    // Destructive, irreversible op: keep the confirmed state visible until
    // the server accepts deletion, then switch to the terminal view.
    const fire = () => {
      if (!isDialogStillValid(originEpoch)) return;
      void dispatchMutation({ kind: "forget-me" });
    };
    if (canUseTelegramPopup(webApp)) {
      webApp!.showPopup!(
        {
          title: "Delete all my data?",
          message: "This removes your alerts, presets, and settings from Pharos. It cannot be undone.",
          buttons: [
            { id: "delete", type: "destructive", text: "Delete all my data" },
            { type: "cancel" },
          ],
        },
        (buttonId) => {
          if (buttonId === "delete") fire();
        },
      );
      return;
    }
    confirmThenFire(showConfirm, "Delete all your Pharos alert data? This cannot be undone.", () => {
      if (!isDialogStillValid(originEpoch)) return;
      confirmThenFire(showConfirm, "Are you absolutely sure? Your alerts and settings will be deleted.", fire);
    });
  }, [dispatchMutation, isDialogStillValid, launchEpochRef, showConfirm, webApp]);

  const addToHomeScreen = useCallback(() => {
    webApp?.addToHomeScreen?.();
    webApp?.HapticFeedback?.impactOccurred?.("light");
    webApp?.checkHomeScreenStatus?.((nextStatus) => {
      setHomeScreenStatus(nextStatus);
    });
  }, [setHomeScreenStatus, webApp]);

  return { mutate, applyBulkWatchlist, remove, unfollowPreset, pause, unsubscribeAll, forgetMe, addToHomeScreen };
}

/** Telegram bridge prompts run once per session and only after a confirmed write. */
export function useConfirmedMutationBridge() {
  const [homeScreenStatus, setHomeScreenStatus] = useState<string | null>(null);
  const hasRequestedWriteAccessRef = useRef(false);
  const hasMutatedThisSessionRef = useRef(false);
  const afterConfirmedWrite = useCallback((
    operation: TelegramMiniAppOperation,
    previous: TelegramMiniAppState | null,
    webApp: TelegramWebAppSdk | null,
  ) => {
    if (operation.kind === "recommended-setup"
      && !hasRequestedWriteAccessRef.current
      && !previous?.subscriber.exists
      && previous?.viewer.chatType === "sender"
      && webApp?.isVersionAtLeast?.("6.9")
      && typeof webApp.requestWriteAccess === "function"
    ) {
      hasRequestedWriteAccessRef.current = true;
      webApp.requestWriteAccess();
    }
    if (!hasMutatedThisSessionRef.current) {
      hasMutatedThisSessionRef.current = true;
      if (webApp?.isVersionAtLeast?.("8.0")) webApp.checkHomeScreenStatus?.(setHomeScreenStatus);
    }
  }, []);
  return { homeScreenStatus, setHomeScreenStatus, afterConfirmedWrite };
}
