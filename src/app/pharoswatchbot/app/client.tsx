"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, LoaderCircle } from "lucide-react";
import { TELEGRAM_BOT_URL } from "@shared/lib/telegram-bot-registration";
import { isPausedSentinel, isTelegramBlockedFailureClass, isTelegramSnoozeActive } from "@shared/lib/telegram-delivery-policy";
import type { MiniAppPrimaryAction, MiniAppScreenProps, TelegramMiniAppOperation, TelegramMiniAppState } from "./types";
import { useTelegramMainButton } from "./use-telegram-main-button";
import { useTelegramBridge } from "./use-telegram-bridge";
import { useMiniAppContext } from "./use-mini-app-context";
import { useMiniAppMutations } from "./use-mini-app-mutations";
import { miniAppErrorMessage, type MiniAppRequestError } from "./error-messages";
import { useMiniAppSessionLoader } from "./use-mini-app-session-loader";
import { presetLabel as presetCopyLabel } from "./constants";
import { buildPresetMemberSetById, hasAnyCoverage } from "./format";
import { PrimaryActionContext } from "./primary-action";
import { MiniAppScreenRouter } from "./MiniAppScreenRouter";
import { useWriteAuthClock } from "./use-write-auth-clock";
import { ForgottenView } from "./components/ForgottenView";
import { PreviewState } from "./components/PreviewState";
import { MiniAppSessionStatus, type MiniAppSessionStatus as MiniAppSessionStatusValue } from "./components/MiniAppSessionStatus";
import { MiniAppHapticsContext } from "./components/List";
import { Snackbar, type SnackbarMessage } from "./components/Snackbar";
import type { TelegramMiniAppClientSnapshot } from "./mini-app-api";
import { relaunchPayloadForScreen, useMiniAppView, type MiniAppScreen } from "./use-mini-app-view";

/** Bot DM deep link that triggers the synthetic `/sample` alert (the Mini App cannot call the Bot API). */
const BOT_DM_SAMPLE_LINK = `${TELEGRAM_BOT_URL}?start=sample`;
/** Bot DM deep link for blocked-chat 1-tap recovery (`/start status`). */
const BOT_DM_STATUS_LINK = `${TELEGRAM_BOT_URL}?start=status`;
/** When the tab returns to visible after being hidden longer than this, refetch the session to avoid stale state. */
const VISIBILITY_REFRESH_THRESHOLD_MS = 10 * 60 * 1000;
/** Relative ages and "today" clocks stay live while the Mini App is open, without waiting for a state change. */
const CLOCK_TICK_MS = 30 * 1000;

const EMPTY_PRESET_MEMBER_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map();

/** No subscriber yet, or nothing followed at all: Home doubles as setup. */
function isNewUser(state: TelegramMiniAppState): boolean {
  return !state.subscriber.exists
    || (!hasAnyCoverage(state) && state.subscriptions.length === 0 && state.presets.length === 0);
}

function otherEntitySavingLabel(
  pendingOperation: TelegramMiniAppOperation | null,
  screen: MiniAppScreen,
  state: TelegramMiniAppState | null,
): string | null {
  if (!pendingOperation || !state) return null;
  if (pendingOperation.kind === "set-coin") {
    if (screen.name === "coin" && screen.coinId === pendingOperation.stablecoinId) return null;
    const symbol = state.subscriptions.find((coin) => coin.stablecoinId === pendingOperation.stablecoinId)?.symbol
      ?? state.catalog.searchableCoins.find((coin) => coin.stablecoinId === pendingOperation.stablecoinId)?.symbol
      ?? "coin";
    return `Saving ${symbol} changes…`;
  }
  if (pendingOperation.kind === "follow-preset") {
    if (screen.name === "group" && screen.groupId === pendingOperation.presetId) return null;
    const label = presetCopyLabel(
      pendingOperation.presetId,
      state.presets.find((preset) => preset.id === pendingOperation.presetId)?.label
        ?? state.catalog.recommendedPresets.find((preset) => preset.id === pendingOperation.presetId)?.label,
    );
    return `Saving ${label} changes…`;
  }
  return null;
}

export function PharosWatchBotMiniAppClient() {
  const [state, setState] = useState<TelegramMiniAppState | null>(null);
  const [stateRevision, setStateRevision] = useState<string | null>(null);
  const [forgotten, setForgotten] = useState(false);
  const [nowSec, setNowSec] = useState(0);
  const [hasUnsavedDraft, setHasUnsavedDraft] = useState(false);
  const terminalRef = useRef(false);
  const snapshotEpochRef = useRef(0);
  const backGuardRef = useRef<((onProceed: () => void) => boolean) | null>(null);
  const lastViewerUserIdRef = useRef<string | null>(null);
  const view = useMiniAppView();
  const { screen, depth, resetExpanded, initializeFromStartParam, back, showSettings } = view;
  // Session network status. The bridge hook owns the Telegram probe lifecycle; this state only
  // tracks the session fetch + the "missing launch data" terminal error after the bridge resolves.
  const [sessionStatus, setSessionStatus] = useState<MiniAppSessionStatusValue>("loading");
  const [loadMessage, setLoadMessage] = useState<string | null>(null);
  const [refreshedAtMs, setRefreshedAtMs] = useState<number | null>(null);
  // A rejected launch cannot refresh its initData inside the same WebView.
  const [sessionAuthFailure, setSessionAuthFailure] = useState<"expired" | "invalid" | null>(null);
  const sessionAuthExpired = sessionAuthFailure != null;
  const invalidLaunch = sessionAuthFailure === "invalid";
  const [contextRefreshGeneration, setContextRefreshGeneration] = useState(0);
  const [sessionUpdateRequired, setSessionUpdateRequired] = useState(false);
  const { clockAuthExpired, resetWriteAuthClock, syncWriteAuthClock } = useWriteAuthClock(forgotten, sessionUpdateRequired);
  const [screenAction, setScreenAction] = useState<MiniAppPrimaryAction | null>(null);
  const [dismissedIntentId, setDismissedIntentId] = useState<number | null>(null);
  const stateRef = useRef<TelegramMiniAppState | null>(null);
  const lastHiddenAtRef = useRef<number | null>(null);

  const registerBackGuard = useCallback((guard: ((onProceed: () => void) => boolean) | null) => {
    backGuardRef.current = guard;
  }, []);

  const handleBack = useCallback(() => {
    if (terminalRef.current) return;
    if (backGuardRef.current && !backGuardRef.current(back)) return;
    back();
  }, [back]);

  const onTelegramSettings = useCallback(() => {
    if (terminalRef.current) return;
    if (backGuardRef.current && !backGuardRef.current(showSettings)) return;
    showSettings();
  }, [showSettings]);

  const readOnlyGroup = Boolean(state && state.viewer.mutationBlockReason === "not-private");

  const { webApp, initData, startParam, previewName, status: bridgeStatus } = useTelegramBridge({
    onBack: forgotten || invalidLaunch || readOnlyGroup ? undefined : handleBack,
    backButtonVisible: !forgotten && !invalidLaunch && !readOnlyGroup && depth > 1,
    onSettings: forgotten || readOnlyGroup || !state ? undefined : onTelegramSettings,
  });
  const status: MiniAppSessionStatusValue = bridgeStatus === "preview"
    ? "preview"
    : bridgeStatus === "missing"
      ? "error"
      : sessionStatus;
  const sessionMessage = bridgeStatus === "missing"
    ? "Telegram didn't pass your launch details. Close and reopen from PharosWatchBot."
    : loadMessage;

  const beginSnapshotEpoch = useCallback(() => {
    snapshotEpochRef.current += 1;
    return snapshotEpochRef.current;
  }, []);

  const isCurrentSnapshotEpoch = useCallback((epoch: number) => epoch === snapshotEpochRef.current, []);

  const applyConfirmedSnapshot = useCallback((snapshot: TelegramMiniAppClientSnapshot, readEpoch?: number): boolean => {
    if (terminalRef.current) return false;
    if (readEpoch !== undefined) {
      if (readEpoch < snapshotEpochRef.current) return false;
    } else {
      snapshotEpochRef.current += 1;
      setSessionStatus("ready");
      setLoadMessage(null);
    }
    const nextUserId = snapshot.state.viewer.userId;
    if (lastViewerUserIdRef.current != null && lastViewerUserIdRef.current !== nextUserId) {
      resetExpanded();
    }
    lastViewerUserIdRef.current = nextUserId;
    stateRef.current = snapshot.state;
    setState(snapshot.state);
    setStateRevision(snapshot.stateRevision);
    setRefreshedAtMs(Date.now());
    if (readEpoch !== undefined) {
      // Explicit session read/refresh refreshes live context cache too.
      setContextRefreshGeneration((current) => current + 1);
    }
    syncWriteAuthClock(snapshot);
    return true;
  }, [resetExpanded, syncWriteAuthClock]);

  const clearSession = useCallback(() => {
    terminalRef.current = true;
    stateRef.current = null;
    setState(null);
    setStateRevision(null);
    setRefreshedAtMs(null);
    resetWriteAuthClock();
    setHasUnsavedDraft(false);
  }, [resetWriteAuthClock]);

  const enterForgottenState = useCallback(() => {
    clearSession();
    setForgotten(true);
  }, [clearSession]);

  const markSessionAuthExpired = useCallback((error: MiniAppRequestError) => {
    if (terminalRef.current) return;
    if (error.code === "stale-auth") {
      setSessionAuthFailure("expired");
      return;
    }
    clearSession();
    setSessionAuthFailure("invalid");
    setLoadMessage(miniAppErrorMessage(error, "session"));
  }, [clearSession]);
  const markUpdateRequired = useCallback(() => {
    terminalRef.current = true;
    setSessionUpdateRequired(true);
  }, []);

  const loadSession = useMiniAppSessionLoader({
    terminalRef,
    stateRef,
    beginSnapshotEpoch,
    isCurrentSnapshotEpoch,
    applyConfirmedSnapshot,
    setStatus: setSessionStatus,
    setSessionMessage: setLoadMessage,
    onSessionAuthExpired: markSessionAuthExpired,
    setUpdateRequired: markUpdateRequired,
  });

  const refreshAfterDrift = useCallback(() => {
    if (terminalRef.current || sessionUpdateRequired || sessionAuthExpired || !initData) return;
    void loadSession(initData);
  }, [initData, loadSession, sessionAuthExpired, sessionUpdateRequired]);

  const mutations = useMiniAppMutations({
    initData: invalidLaunch ? "" : initData,
    state,
    stateRevision,
    webApp,
    onSnapshotReplaced: applyConfirmedSnapshot,
    onForgotten: enterForgottenState,
    authExpired: sessionAuthExpired || clockAuthExpired || state?.viewer.mutationBlockReason === "stale-auth",
    mutationsAllowed: status === "ready" && !invalidLaunch && !sessionUpdateRequired,
    onSessionAuthExpired: markSessionAuthExpired,
    onRefreshSession: refreshAfterDrift,
    onUpdateRequired: markUpdateRequired,
    onWriteDispatched: beginSnapshotEpoch,
  });
  const {
    isMutating,
    pendingOperation,
    queuedOperation,
    mutationRetryAfterSec,
    notice,
    announcement,
    forgottenView,
    updateRequired: mutationUpdateRequired,
    staleAuth,
    getIntendedCoinValue,
    getIntendedPresetValue,
    mutate,
    undo,
    dismissNotice,
  } = mutations;

  const updateRequired = sessionUpdateRequired || mutationUpdateRequired;

  // Single owner for closing confirmation across both in-flight mutations and unsaved drafts.
  const closingConfirmationNeeded = !forgotten && !forgottenView && !updateRequired && (isMutating || hasUnsavedDraft);
  useEffect(() => {
    if (!webApp) return;
    if (closingConfirmationNeeded) {
      webApp.enableClosingConfirmation?.();
      return () => {
        webApp.disableClosingConfirmation?.();
      };
    }
    webApp.disableClosingConfirmation?.();
    return undefined;
  }, [closingConfirmationNeeded, webApp]);

  // Escape pops the visible screen stack inside the Mini App (consistent with BackButton).
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (depth <= 1 || forgotten || forgottenView || readOnlyGroup || status === "preview") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape"
        || event.defaultPrevented
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || event.shiftKey
      ) {
        return;
      }
      if (event.target instanceof HTMLSelectElement) return;
      if (
        event.target instanceof HTMLInputElement
        && event.target.type === "search"
        && event.target.value.length > 0
      ) {
        return;
      }
      event.preventDefault();
      handleBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [depth, forgotten, forgottenView, handleBack, readOnlyGroup, status]);

  useEffect(() => {
    let timer: number | undefined;
    const updateClock = () => {
      const nowMs = Date.now();
      const currentSec = Math.floor(nowMs / 1000);
      setNowSec(currentSec);
      const deadlines = [state?.subscriber.snoozeUntilTs, ...(state?.subscriptions.map((coin) => coin.snoozeUntilTs) ?? [])]
        .filter((ts): ts is number => ts != null && !isPausedSentinel(ts) && ts > currentSec);
      if (deadlines.length > 0) {
        timer = window.setTimeout(updateClock, Math.min(Math.min(...deadlines) * 1000 - nowMs, 2_147_483_647));
      }
    };
    updateClock();
    return () => window.clearTimeout(timer);
  }, [state]);

  // The effect above only wakes for timed snooze deadlines; keep every other
  // relative label advancing while the session stays mounted.
  useEffect(() => {
    const timer = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // Kick off the initial fetch once the bridge resolves; downstream session reloads go through `loadSession`.
  // Preview and missing-launch-data outcomes are derived above, not stored.
  useEffect(() => {
    if (bridgeStatus === "loading") return;
    initializeFromStartParam(startParam);
    if (bridgeStatus === "ready" && initData) void loadSession(initData);
  }, [bridgeStatus, initData, initializeFromStartParam, loadSession, startParam]);

  // Eruda debug toggle (?debug=eruda) — dev-only; the production short-circuit and
  // dynamic-import-from-string pattern below keep the CDN URL out of the production bundle.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (process.env.NODE_ENV === "production") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("debug") !== "eruda") return;
    let cancelled = false;
    (async () => {
      try {
        // Magic comments: `webpackIgnore: true` covers webpack/Next dev builds, `@vite-ignore` covers Vite
        // (Turbopack honors webpackIgnore today). The `as string` cast prevents static URL analysis so
        // the bundler leaves the import as a runtime fetch instead of trying to resolve the CDN URL.
        const erudaModule = await import(/* @vite-ignore */ /* webpackIgnore: true */ "https://cdn.jsdelivr.net/npm/eruda" as string);
        if (cancelled) return;
        // Cast to unknown first because the dynamic CDN module has no static type and we only probe `init`.
        const eruda = (erudaModule as { default?: { init?: () => void } }).default ?? (erudaModule as unknown as { init?: () => void });
        eruda?.init?.();
      } catch {
        // Eruda load failed (offline, blocked CDN); fail silent.
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Edits expire after 5 minutes (`authExpired`), but signed reads stay valid for
  // 24h unless Telegram rejects the launch itself.
  const authExpired = sessionAuthExpired || clockAuthExpired || state?.viewer.mutationBlockReason === "stale-auth" || staleAuth != null;
  const triggerRefresh = useCallback(() => {
    if (forgotten || updateRequired || sessionAuthExpired || !initData || status === "loading" || isMutating) return;
    void loadSession(initData);
  }, [forgotten, initData, isMutating, loadSession, sessionAuthExpired, status, updateRequired]);

  const handleNoticeRefresh = useCallback(() => {
    dismissNotice();
    triggerRefresh();
  }, [dismissNotice, triggerRefresh]);

  // visibilitychange — refetch when returning after >10 min hidden
  useEffect(() => {
    if (typeof document === "undefined") return;
    const handler = () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAtRef.current = Date.now();
        return;
      }
      if (document.visibilityState !== "visible") return;
      const hiddenAt = lastHiddenAtRef.current;
      lastHiddenAtRef.current = null;
      if (hiddenAt == null) return;
      if (Date.now() - hiddenAt < VISIBILITY_REFRESH_THRESHOLD_MS) return;
      if (!initData) return;
      triggerRefresh();
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  }, [initData, triggerRefresh]);

  const handleClose = useCallback(() => {
    webApp?.close?.();
  }, [webApp]);

  // Sample-alert deep link: the Mini App cannot call the Bot API, so open the
  // bot DM with `?start=sample` to trigger the synthetic `/sample` preview.
  // Undefined when `openTelegramLink` is unavailable so the row stays hidden.
  const handleSendSample = useMemo(() => {
    if (!webApp?.openTelegramLink) return undefined;
    return () => {
      webApp.HapticFeedback?.impactOccurred?.("light");
      webApp.openTelegramLink?.(BOT_DM_SAMPLE_LINK);
    };
  }, [webApp]);

  // TGB-022 stale-auth recovery: Telegram never refreshes `initData` for an
  // open Mini App, so an expired 5-minute mutation window (or 24h session
  // window) requires a fresh launch. Deep-link back through `?startapp=` with the
  // visible screen so the relaunch reopens where the user left off.
  // Undefined when `openTelegramLink` is unavailable so the CTA stays hidden.
  const handleStaleAuthRelaunch = useMemo(() => {
    if (!webApp?.openTelegramLink) return undefined;
    const payload = relaunchPayloadForScreen(screen);
    return () => {
      webApp.HapticFeedback?.impactOccurred?.("light");
      webApp.openTelegramLink?.(`${TELEGRAM_BOT_URL}?startapp=${payload}`);
    };
  }, [screen, webApp]);

  // Terminal version-mismatch recovery: deep-link a fresh launch and close the outdated WebView.
  const handleUpdateReopen = useMemo(() => {
    if (!webApp?.openTelegramLink && !webApp?.close) return undefined;
    const payload = relaunchPayloadForScreen(screen);
    return () => {
      webApp.HapticFeedback?.impactOccurred?.("light");
      webApp.openTelegramLink?.(`${TELEGRAM_BOT_URL}?startapp=${payload}`);
      webApp.close?.();
    };
  }, [screen, webApp]);

  const handleOpenChat = useMemo(() => {
    if (!webApp?.openTelegramLink) return undefined;
    return () => {
      webApp.HapticFeedback?.impactOccurred?.("light");
      webApp.openTelegramLink?.(BOT_DM_STATUS_LINK);
    };
  }, [webApp]);

  const canMutate = Boolean(!forgotten && !updateRequired && !authExpired && initData && status === "ready" && state?.viewer.canMutate);
  // Expired private sessions keep edit controls live (not greyed out); the
  // mutations hook turns each attempt into visible unsaved intent instead of a request.
  const canEdit = canMutate || Boolean(!invalidLaunch && !forgotten && !updateRequired && authExpired && state?.viewer.chatId != null);
  const rateLimited = mutationRetryAfterSec > 0;
  const busy = isMutating || rateLimited;
  const newUser = Boolean(state && !readOnlyGroup && isNewUser(state));
  const hasMainButton = Boolean(webApp?.MainButton);

  const context = useMiniAppContext({
    enabled: Boolean(
      status === "ready"
      && initData
      && state
      && !readOnlyGroup
      && !forgotten
      && !forgottenView
      && !sessionAuthExpired
      && !updateRequired,
    ),
    initData,
    state,
    screen,
    isNewUser: newUser,
    refreshGeneration: contextRefreshGeneration,
    onSessionAuthExpired: markSessionAuthExpired,
    onUpdateRequired: markUpdateRequired,
  });

  const presetMemberSetById = useMemo(
    () => (state ? buildPresetMemberSetById(state.presets) : EMPTY_PRESET_MEMBER_MAP),
    [state],
  );

  // Exactly one primary action per state, in priority order. Screens register
  // their own (Follow, Add N coins, setup); the shell owns recovery actions.
  const primaryAction = useMemo<MiniAppPrimaryAction | null>(() => {
    if (forgotten || forgottenView) return null;
    if (updateRequired) {
      return handleUpdateReopen
        ? { kind: "reopen", text: "Reopen", onClick: handleUpdateReopen }
        : null;
    }
    if (authExpired) {
      return handleStaleAuthRelaunch
        ? {
          kind: "reopen",
          text: state?.viewer.chatId != null ? "Reopen to edit" : "Reopen Mini App",
          onClick: handleStaleAuthRelaunch,
        }
        : null;
    }
    if ((status === "error" || status === "stale") && initData) {
      return { kind: "retry", text: "Try again", onClick: () => triggerRefresh() };
    }
    if (!canMutate || !state || readOnlyGroup) return null;
    const failure = state.health.recentFailureClass;
    if (
      (screen.name === "home" || screen.name === "settings")
      && isTelegramBlockedFailureClass(failure)
      && handleOpenChat
    ) {
      return { kind: "open-chat", text: "Open PharosWatchBot chat", onClick: handleOpenChat };
    }
    if (screen.name === "home" && !newUser && isTelegramSnoozeActive(state.subscriber.snoozeUntilTs, nowSec)) {
      return {
        kind: "resume",
        text: "Resume alerts",
        progress: pendingOperation?.kind === "clear-snooze",
        onClick: () => mutate({ kind: "clear-snooze" }),
      };
    }
    return screenAction;
  }, [
    authExpired,
    canMutate,
    forgotten,
    forgottenView,
    handleOpenChat,
    handleStaleAuthRelaunch,
    handleUpdateReopen,
    initData,
    mutate,
    newUser,
    nowSec,
    pendingOperation,
    readOnlyGroup,
    screen.name,
    screenAction,
    state,
    status,
    triggerRefresh,
    updateRequired,
  ]);

  const mainButtonActive = !busy || authExpired || updateRequired;
  useTelegramMainButton({
    webApp,
    text: primaryAction?.text ?? null,
    handler: primaryAction?.onClick ?? null,
    visible: primaryAction != null,
    active: mainButtonActive,
    progress: primaryAction?.progress,
  });

  const staleIntent = staleAuth?.intent ? staleAuth : null;
  const snackbar: SnackbarMessage | null = updateRequired || invalidLaunch
    ? null
    : mutationRetryAfterSec > 0
      ? {
        key: "rate-limit",
        tone: "warning",
        live: "off",
        text: <>Too many changes in a row. Try again in <span className="pharos-numeric">{mutationRetryAfterSec}</span> s.</>,
      }
      : staleIntent && staleIntent.id !== dismissedIntentId
        ? {
          key: `stale-intent-${staleIntent.id}`,
          tone: "warning",
          text: `${staleIntent.intent} Reopen to edit.`,
          onDismiss: () => setDismissedIntentId(staleIntent.id),
        }
        : notice
          ? {
            key: notice.id,
            tone: notice.tone,
            text: notice.text,
            // Undo waits for any in-flight save rather than racing it; ambiguous write errors offer Refresh.
            action: notice.undoLabel
              ? { label: notice.undoLabel, onClick: undo, disabled: isMutating }
              : notice.refreshAction && initData && !sessionAuthExpired
                ? { label: "Refresh", onClick: handleNoticeRefresh, disabled: isMutating || status === "loading" }
                : undefined,
            onDismiss: dismissNotice,
          }
          : null;

  if (status === "preview") return <PreviewState previewName={previewName} startParam={startParam} />;
  if (forgottenView) return <ForgottenView onClose={webApp?.close ? handleClose : undefined} />;

  const openPrivacy = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (webApp?.openLink) {
      event.preventDefault();
      webApp.openLink(event.currentTarget.href);
    }
  };

  const screenProps: MiniAppScreenProps | null = state ? {
    state,
    nowSec,
    canEdit,
    busy,
    rateLimited,
    pendingOperation,
    queuedOperation,
    getIntendedCoinValue,
    getIntendedPresetValue,
    presetMemberSetById,
    onMutate: mutate,
  } : null;

  const otherEntitySavingCue = isMutating && !updateRequired
    ? otherEntitySavingLabel(pendingOperation, screen, state)
    : null;

  const showInlineFallbackCta = !hasMainButton
    && primaryAction != null
    && primaryAction.kind !== "reopen"
    && primaryAction.kind !== "retry"
    && primaryAction.kind !== "resume";
  const showPrivacyFooter = !readOnlyGroup
    && (screen.name === "settings" || (screen.name === "home" && newUser));

  return (
    <MiniAppHapticsContext.Provider value={webApp?.HapticFeedback ?? null}>
      <PrimaryActionContext.Provider value={setScreenAction}>
        <section className="pharos-mini-app min-h-[max(var(--telegram-viewport-height,100svh),100svh)] bg-[var(--mini-panel)] text-[var(--telegram-text,var(--foreground))]">
          <div className="mx-auto flex max-w-lg flex-col pt-[calc(var(--mini-safe-top)+0.75rem)] pb-[calc(var(--mini-safe-bottom)+6rem)] pl-[calc(var(--mini-safe-left)+0.75rem)] pr-[calc(var(--mini-safe-right)+0.75rem)] sm:pl-[calc(var(--mini-safe-left)+1rem)] sm:pr-[calc(var(--mini-safe-right)+1rem)]">
            <span className="sr-only" aria-live="polite">{announcement}</span>

            <MiniAppSessionStatus
              status={status}
              screenName={screen.name}
              hasDisplayState={Boolean(state)}
              refreshedAtMs={refreshedAtMs}
              message={sessionMessage}
              canClose={Boolean(webApp?.close)}
              retryAvailable={Boolean(initData) && !sessionAuthExpired && !updateRequired}
              relaunchInMainButton={hasMainButton && primaryAction?.kind === "reopen"}
              updateRequired={updateRequired}
              staleAuth={authExpired ? { sessionExpired: sessionAuthExpired, invalidLaunch } : null}
              onClose={handleClose}
              // The native MainButton carries these actions; render them inline when it is showing a different action.
              onRetry={(hasMainButton && primaryAction?.kind === "retry") || !initData || sessionAuthExpired || updateRequired ? undefined : triggerRefresh}
              onStaleAuthRelaunch={hasMainButton ? undefined : handleStaleAuthRelaunch}
              onUpdateReopen={hasMainButton ? undefined : handleUpdateReopen}
            />

            {otherEntitySavingCue ? (
              <div
                role="status"
                aria-live="polite"
                className="mb-3 flex items-center gap-2 rounded-xl bg-[var(--mini-card)] px-3.5 py-2 text-xs text-muted-foreground"
              >
                <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin text-[color:var(--telegram-link,var(--mini-accent))]" aria-hidden="true" />
                <span>{otherEntitySavingCue}</span>
              </div>
            ) : null}

            {state ? (
              <>
                {depth > 1 && !webApp?.BackButton && !readOnlyGroup ? (
                  <div className="mb-1">
                    <button
                      type="button"
                      onClick={handleBack}
                      className="pharos-focus-ring -ml-2 inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm font-medium text-[color:var(--telegram-link,var(--mini-accent))] active:opacity-70"
                    >
                      <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                      Back
                    </button>
                  </div>
                ) : null}
                {screenProps && (
                  <MiniAppScreenRouter
                    screenProps={screenProps}
                    view={view}
                    context={context}
                    mutations={mutations}
                    webApp={webApp}
                    newUser={newUser}
                    readOnlyGroup={readOnlyGroup}
                    primaryAction={primaryAction}
                    handleSendSample={handleSendSample}
                    setHasUnsavedDraft={setHasUnsavedDraft}
                    registerBackGuard={registerBackGuard}
                  />
                )}
                {showInlineFallbackCta ? (
                  <button
                    type="button"
                    onClick={primaryAction.onClick}
                    disabled={busy}
                    aria-busy={primaryAction.progress || undefined}
                    className="pharos-focus-ring mt-6 min-h-12 w-full rounded-xl bg-[var(--telegram-button,var(--mini-accent))] px-4 text-base font-semibold text-[color:var(--telegram-button-text,white)] disabled:opacity-50"
                  >
                    {primaryAction.text}
                  </button>
                ) : null}
                {showPrivacyFooter ? (
                  <p className="mt-8 px-4 text-center text-xs leading-relaxed text-muted-foreground">
                    Pharos stores your Telegram user ID and chat ID to deliver alerts.
                    {" "}
                    <a href="/privacy/" target="_blank" rel="noopener noreferrer" onClick={openPrivacy} className="pharos-focus-ring -my-3 inline-block py-3 underline">What we keep</a>
                  </p>
                ) : null}
              </>
            ) : null}
          </div>
          <Snackbar message={snackbar} mainButtonVisible={hasMainButton && primaryAction != null} />
        </section>
      </PrimaryActionContext.Provider>
    </MiniAppHapticsContext.Provider>
  );
}
