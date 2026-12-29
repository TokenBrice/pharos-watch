"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import type { PresetAlertType } from "./constants";
import {
  queueMutation, planQueuedMutation, toDisplayQueuedOperation,
  getIntendedCoinValue as intendedCoinValue, getIntendedPresetValue as intendedPresetValue,
  type FollowPresetOperation, type LaneState, type MutationWaiter,
} from "./mutation-queue";
import {
  mutationSuccessAnnouncement, staleAuthIntent,
  type MiniAppStaleAuthState, type MutationIntent,
} from "./mutation-feedback";
import { useMutationNotices } from "./use-mutation-notices";
import { useConfirmedMutationBridge, useMutationActions, type DispatchMutationOptions } from "./use-mutation-actions";
import {
  isAmbiguousMiniAppWriteError,
  miniAppErrorMessage,
  MiniAppRequestError,
} from "./error-messages";
import {
  postMiniAppSnapshot,
  refreshForVersionMismatch,
  type TelegramMiniAppClientSnapshot,
} from "./mini-app-api";
import type { TelegramWebAppSdk } from "./telegram-sdk";
import type { CoalescibleMutationOperation, TelegramAlertType, TelegramMiniAppOperation, TelegramMiniAppState } from "./types";

const MUTATE_ENDPOINT = API_PATHS.telegramMiniAppMutation();
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function createWaiter<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

export interface UseMiniAppMutationsArgs {
  /** Signed Telegram launch payload. The hook is a no-op until this is non-empty. */
  initData: string;
  /** Latest server snapshot, or `null` before the first successful session load. */
  state: TelegramMiniAppState | null;
  /** Opaque revision of the currently displayed snapshot (used to clear stale Undo proof). */
  stateRevision?: string | null;
  /** Telegram WebApp handle (for haptics, dialogs, requestWriteAccess, checkHomeScreenStatus). */
  webApp: TelegramWebAppSdk | null;
  /** Replace the confirmed server snapshot after a successful non-`forget-me` mutation. */
  onSnapshotReplaced: (next: TelegramMiniAppClientSnapshot) => void;
  /** Revoke the session and clear retained data after confirmed deletion. */
  onForgotten: () => void;
  /**
   * Telegram launch auth is known to be expired. Telegram never refreshes
   * `initData` inside a running Mini App, so edits are kept as visible intent
   * and never sent; only a fresh launch can save them.
   */
  authExpired: boolean;
  /** False while session state is refreshing, stale, or otherwise read-only. */
  mutationsAllowed: boolean;
  /** Invalid launch or expired signed read. No further signed request can succeed. */
  onSessionAuthExpired: (error: MiniAppRequestError) => void;
  /** Trigger a read-only session refresh (used after `409 stale-bulk-preview` drift, never replays writes). */
  onRefreshSession?: () => void;
  /** Enter terminal update-required state when a `409` version mismatch already ran its one-shot reload. */
  onUpdateRequired?: () => void;
  /** Advance the shell's monotonic snapshot epoch when a write is dispatched so older reads cannot clobber it. */
  onWriteDispatched?: () => void;
}

function resolveWaiters(waiters: readonly MutationWaiter[], value: TelegramMiniAppClientSnapshot | null): void {
  for (const resolve of waiters) resolve(value);
}

function resolveLaneWaiters(lane: LaneState, value: TelegramMiniAppClientSnapshot | null): void {
  if (lane.phase === "idle") return;
  resolveWaiters(lane.waiters, value);
  if (lane.phase === "inflight+queued") {
    resolveWaiters(lane.queuedWaiters, value);
  }
}

/**
 * Server-confirmed mutation coordinator (`idle` → `inflight` → `inflight+queued`)
 * with coalescing for `set-coin` (same coin) and `follow-preset` (same preset),
 * strict R2 server-confirmed UI truth, epoch invalidation, undo, and error resilience.
 */
export function useMiniAppMutations(args: UseMiniAppMutationsArgs) {
  const {
    initData,
    state,
    stateRevision,
    webApp,
    authExpired,
    mutationsAllowed,
  } = args;

  const [isMutating, setIsMutating] = useState(false);
  const { notice, clearUndo, showNotice, dismissNotice, showError, readUndo } =
    useMutationNotices(webApp, stateRevision, isMutating);
  const [announcement, setAnnouncement] = useState("");
  const { homeScreenStatus, setHomeScreenStatus, afterConfirmedWrite } = useConfirmedMutationBridge();
  const [forgottenView, setForgottenView] = useState(false);
  const [updateRequired, setUpdateRequired] = useState(false);
  const [pendingOperation, setPendingOperation] = useState<TelegramMiniAppOperation | null>(null);
  const [queuedOperation, setQueuedOperation] = useState<CoalescibleMutationOperation | null>(null);
  const [mutationRetryAfterSec, setMutationRetryAfterSec] = useState(0);
  const [staleAuth, setStaleAuth] = useState<MiniAppStaleAuthState | null>(null);

  const staleAuthIdRef = useRef(0);
  const mutationLimitWasActiveRef = useRef(false);
  const terminalRef = useRef(false);
  const mountedRef = useRef(true);
  const launchEpochRef = useRef(0);
  const laneRef = useRef<LaneState>({ phase: "idle" });

  // Live refs so the async coalescing drain loop always checks fresh shell state.
  const argsRef = useRef(args);
  const stateRef = useRef(state);
  const staleAuthRef = useRef(staleAuth);
  const mutationRetryAfterSecRef = useRef(mutationRetryAfterSec);
  const lastInitDataRef = useRef(initData);
  const lastViewerUserIdRef = useRef<string | null>(state?.viewer.userId ?? null);

  useIsomorphicLayoutEffect(() => {
    argsRef.current = args;
    stateRef.current = state;
    staleAuthRef.current = staleAuth;
    mutationRetryAfterSecRef.current = mutationRetryAfterSec;
  });

  const recordStaleAuthIntent = useCallback((operation: MutationIntent) => {
    staleAuthIdRef.current += 1;
    const next: MiniAppStaleAuthState = {
      id: staleAuthIdRef.current,
      intent: staleAuthIntent(operation, stateRef.current),
    };
    staleAuthRef.current = next;
    setStaleAuth(next);
  }, []);

  const discardQueueOnly = useCallback((recordAuthExpiryIntent = false) => {
    const lane = laneRef.current;
    if (lane.phase !== "inflight+queued") return;
    const droppedQueued = lane.queued;
    const droppedWaiters = lane.queuedWaiters;
    laneRef.current = {
      phase: "inflight",
      epoch: lane.epoch,
      operation: lane.operation,
      waiters: lane.waiters,
    };
    setQueuedOperation(null);
    if (recordAuthExpiryIntent) {
      recordStaleAuthIntent(toDisplayQueuedOperation(droppedQueued));
    }
    for (const resolve of droppedWaiters) resolve(null);
  }, [recordStaleAuthIntent]);

  const settleLaneIdle = useCallback(() => {
    laneRef.current = { phase: "idle" };
    setIsMutating(false);
    setPendingOperation(null);
    setQueuedOperation(null);
  }, []);

  const invalidateLaunchEpoch = useCallback(() => {
    launchEpochRef.current += 1;
    const lane = laneRef.current;
    if (lane.phase !== "idle") {
      settleLaneIdle();
      resolveLaneWaiters(lane, null);
    }
  }, [settleLaneIdle]);

  // Invalidate in-flight & queued mutations when launch initData or viewer account changes.
  useEffect(() => {
    const prevInit = lastInitDataRef.current;
    const prevUserId = lastViewerUserIdRef.current;
    const nextUserId = state?.viewer.userId ?? null;
    const initChanged = Boolean(prevInit && initData !== prevInit);
    const userChanged = Boolean(prevUserId && nextUserId && nextUserId !== prevUserId);
    lastInitDataRef.current = initData;
    if (nextUserId) lastViewerUserIdRef.current = nextUserId;
    if (initChanged || userChanged) {
      invalidateLaunchEpoch();
      clearUndo();
    }
  }, [clearUndo, initData, invalidateLaunchEpoch, state?.viewer.userId]);

  // Discard any queued patch immediately if auth expires or mutations become disallowed (e.g. stale session).
  useEffect(() => {
    if (authExpired || !mutationsAllowed) {
      discardQueueOnly(authExpired || staleAuthRef.current != null);
    }
  }, [authExpired, discardQueueOnly, mutationsAllowed]);

  useEffect(() => {
    if (mutationRetryAfterSec <= 0) {
      if (mutationLimitWasActiveRef.current) {
        mutationLimitWasActiveRef.current = false;
        setAnnouncement("Pharos editing is available again.");
      }
      return;
    }
    mutationLimitWasActiveRef.current = true;
    const timer = setTimeout(() => {
      setMutationRetryAfterSec((current) => Math.max(0, current - 1));
    }, 1_000);
    return () => clearTimeout(timer);
  }, [mutationRetryAfterSec]);

  const getIntendedCoinValue = useCallback((coinId: string, family: TelegramAlertType, confirmed: boolean) =>
    intendedCoinValue(laneRef.current, coinId, family, confirmed), []);
  const getIntendedPresetValue = useCallback((id: FollowPresetOperation["presetId"], family: PresetAlertType, confirmed: boolean) =>
    intendedPresetValue(laneRef.current, id, family, confirmed), []);

  const handleRequestFailure = useCallback((
    err: unknown,
    operation: TelegramMiniAppOperation,
  ): boolean => {
    if (refreshForVersionMismatch(err, () => {
      terminalRef.current = true;
      setUpdateRequired(true);
      argsRef.current.onUpdateRequired?.();
    })) {
      return false;
    }

    let shouldAutoRefresh = false;
    if (err instanceof MiniAppRequestError && err.status === 429 && err.code === "rate-limited") {
      const retryAfterSec = err.retryAfterSec ?? 1;
      setMutationRetryAfterSec((current) => Math.max(current, retryAfterSec));
      setAnnouncement(`Pharos edit limit reached. Settings are disabled for ${retryAfterSec} ${retryAfterSec === 1 ? "second" : "seconds"}.`);
    } else if (err instanceof MiniAppRequestError && err.status === 401) {
      if (err.code === "stale-auth") {
        recordStaleAuthIntent(operation);
      } else {
        terminalRef.current = true;
        clearUndo();
        argsRef.current.onSessionAuthExpired(err);
      }
    } else if (err instanceof MiniAppRequestError && err.code === "stale-bulk-preview") {
      showNotice("error", miniAppErrorMessage(err, "mutation"));
      shouldAutoRefresh = true;
    } else {
      showNotice("error", miniAppErrorMessage(err, "mutation"), {
        refreshAction: isAmbiguousMiniAppWriteError(err),
      });
    }
    argsRef.current.webApp?.HapticFeedback?.notificationOccurred?.("error");
    return shouldAutoRefresh;
  }, [clearUndo, recordStaleAuthIntent, showNotice]);

  const runMutationLane = useCallback(async (
    epoch: number,
    capturedInitData: string,
    initialOptions?: DispatchMutationOptions,
  ): Promise<void> => {
    let currentOptions = initialOptions;

    while (true) {
      const activeLane = laneRef.current;
      if (activeLane.phase === "idle" || activeLane.epoch !== epoch) return;
      const currentOp = activeLane.operation;
      const preState = stateRef.current;
      const preViewerUserId = preState?.viewer.userId ?? null;

      try {
        const next = await postMiniAppSnapshot(MUTATE_ENDPOINT, {
          initData: capturedInitData,
          operation: currentOp,
        });

        // An invalidated launch epoch or terminal state must never install a late
        // response, fire success side effects, or drain queued work.
        if (terminalRef.current || launchEpochRef.current !== epoch) {
          return;
        }

        const currentLane = laneRef.current;
        if (currentLane.phase === "idle" || currentLane.epoch !== epoch) {
          return;
        }

        if (currentOp.kind === "forget-me") {
          terminalRef.current = true;
          launchEpochRef.current += 1;
          const completedWaiters = currentLane.waiters;
          const droppedWaiters = currentLane.phase === "inflight+queued" ? currentLane.queuedWaiters : [];
          settleLaneIdle();
          dismissNotice();
          argsRef.current.onForgotten();
          setForgottenView(true);
          setAnnouncement(mutationSuccessAnnouncement(currentOp, next.state));
          argsRef.current.webApp?.HapticFeedback?.notificationOccurred?.("success");
          resolveWaiters(completedWaiters, next);
          resolveWaiters(droppedWaiters, null);
          return;
        }

        // Install the confirmed snapshot once immediately.
        stateRef.current = next.state;
        argsRef.current.onSnapshotReplaced(next);

        const activeWebApp = argsRef.current.webApp;
        afterConfirmedWrite(currentOp, preState, activeWebApp);

        const completedWaiters = currentLane.waiters;
        if (currentLane.phase === "inflight+queued") {
          const plan = planQueuedMutation(currentLane.queued, next.state, {
            accountChanged: preViewerUserId != null && next.state.viewer.userId !== preViewerUserId,
            sameLaunch: !terminalRef.current && launchEpochRef.current === epoch && argsRef.current.initData === capturedInitData,
            authExpired: argsRef.current.authExpired || staleAuthRef.current != null,
            writesAllowed: argsRef.current.mutationsAllowed && mutationRetryAfterSecRef.current === 0,
          });
          const { queuedWaiters } = currentLane;
          if (plan.kind !== "dispatch") {
            settleLaneIdle();
            if (plan.kind === "account-changed") clearUndo();
            else if (plan.kind === "stale-auth") recordStaleAuthIntent(plan.residual);
            else showNotice("success", mutationSuccessAnnouncement(currentOp, preState ?? next.state));
            if (plan.kind === "satisfied") {
              const haptics = activeWebApp?.HapticFeedback;
              if (currentOp.kind === "set-coin") haptics?.notificationOccurred?.("success");
              else haptics?.impactOccurred?.("light");
            }
            resolveWaiters(completedWaiters, next);
            resolveWaiters(queuedWaiters, plan.kind === "satisfied" ? next : null);
            return;
          }
          const { residual } = plan;
          // Dispatch exactly 1 residual compound patch; keep `isMutating` true continuously.
          laneRef.current = {
            phase: "inflight",
            epoch,
            operation: residual,
            waiters: queuedWaiters,
          };
          currentOptions = undefined;
          argsRef.current.onWriteDispatched?.();
          setPendingOperation(residual);
          setQueuedOperation(null);
          resolveWaiters(completedWaiters, next);
          continue;
        }

        // Lane drained cleanly with no queued patch.
        settleLaneIdle();
        const undoOp = currentOptions?.useResponseUndo && next.undo
          ? { kind: "undo-bulk-watchlist" as const, ...next.undo }
          : undefined;
        const noticeText = currentOptions?.successMessage
          ?? mutationSuccessAnnouncement(currentOp, preState ?? next.state, next.bulkResult);
        showNotice("success", noticeText, {
          undo: undoOp,
          undoRevision: undoOp ? next.stateRevision : undefined,
        });
        const haptics = activeWebApp?.HapticFeedback;
        if (
          currentOp.kind === "recommended-setup"
          || currentOp.kind === "set-coin"
          || currentOp.kind === "remove-coin"
          || currentOp.kind === "apply-bulk-watchlist"
        ) {
          haptics?.notificationOccurred?.("success");
        } else {
          haptics?.impactOccurred?.("light");
        }
        resolveWaiters(completedWaiters, next);
        return;
      } catch (err) {
        if (terminalRef.current || launchEpochRef.current !== epoch) {
          return;
        }
        const currentLane = laneRef.current;

        // Discard any queued patch immediately on ANY error (zero auto-replay).
        settleLaneIdle();

        const shouldAutoRefresh = handleRequestFailure(err, currentOp);
        resolveLaneWaiters(currentLane, null);
        if (shouldAutoRefresh) {
          argsRef.current.onRefreshSession?.();
        }
        return;
      }
    }
  }, [afterConfirmedWrite, clearUndo, dismissNotice, handleRequestFailure, recordStaleAuthIntent, settleLaneIdle, showNotice]);

  const launchBlocksEdit = useCallback((intent: MutationIntent) => {
    if (terminalRef.current || !mountedRef.current) return true;
    if (!argsRef.current.authExpired && !staleAuthRef.current) return false;
    recordStaleAuthIntent(intent);
    argsRef.current.webApp?.HapticFeedback?.notificationOccurred?.("warning");
    return true;
  }, [recordStaleAuthIntent]);

  const dispatchMutation = useCallback((
    operation: TelegramMiniAppOperation,
    options?: DispatchMutationOptions,
  ): Promise<TelegramMiniAppClientSnapshot | null> => {
    if (launchBlocksEdit(operation)) return Promise.resolve(null);
    if (
      !argsRef.current.initData
      || !argsRef.current.mutationsAllowed
      || stateRef.current?.viewer.canMutate !== true
      || mutationRetryAfterSecRef.current > 0
    ) {
      return Promise.resolve(null);
    }

    const currentLane = laneRef.current;
    if (currentLane.phase !== "idle") {
      const waiter = createWaiter<TelegramMiniAppClientSnapshot | null>();
      const queuedLane = queueMutation(currentLane, operation, waiter.resolve);
      if (queuedLane) {
        laneRef.current = queuedLane;
        setQueuedOperation(toDisplayQueuedOperation(queuedLane.queued));
        return waiter.promise;
      }
      // Never drop a non-coalescible or cross-entity edit silently: say why it did not go out.
      showNotice("error", "Still saving your last change. Try again in a moment.");
      return Promise.resolve(null);
    }

    const waiter = createWaiter<TelegramMiniAppClientSnapshot | null>();
    const epoch = launchEpochRef.current;
    laneRef.current = {
      phase: "inflight",
      epoch,
      operation,
      waiters: [waiter.resolve],
    };
    argsRef.current.onWriteDispatched?.();
    setIsMutating(true);
    setPendingOperation(operation);
    setQueuedOperation(null);
    void runMutationLane(epoch, argsRef.current.initData, options);
    return waiter.promise;
  }, [launchBlocksEdit, runMutationLane, showNotice]);

  const undo = useCallback(() => {
    // Never queue Undo behind a generation-advancing write.
    if (laneRef.current.phase !== "idle") return;
    const captured = readUndo(argsRef.current.stateRevision ?? null);
    if (captured) void dispatchMutation(captured);
  }, [dispatchMutation, readUndo]);

  const actions = useMutationActions({
    webApp, dispatchMutation, launchBlocksEdit, clearUndo, stateRef, launchEpochRef,
    mountedRef, terminalRef, setHomeScreenStatus,
  });

  // Unmount cleanup: mark unmounted, invalidate launch epoch, discard queued work,.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      launchEpochRef.current += 1;
      const lane = laneRef.current;
      laneRef.current = { phase: "idle" };
      resolveLaneWaiters(lane, null);
    };
  }, []);

  return {
    isMutating,
    pendingOperation,
    queuedOperation,
    mutationRetryAfterSec,
    notice,
    announcement,
    forgottenView,
    updateRequired,
    homeScreenStatus,
    staleAuth,
    getIntendedCoinValue,
    getIntendedPresetValue,
    ...actions,
    performMutation: dispatchMutation,
    undo,
    dismissNotice,
    showError,
  };
}

export type UseMiniAppMutationsResult = ReturnType<typeof useMiniAppMutations>;
