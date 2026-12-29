"use client";

import { ExternalLink } from "lucide-react";
import { TELEGRAM_BOT_URL } from "@shared/lib/telegram-bot-registration";
import { canUseTelegramPopup, type TelegramWebAppSdk } from "./telegram-sdk";
import type { MiniAppPrimaryAction, MiniAppScreenProps } from "./types";
import type { useMiniAppContext } from "./use-mini-app-context";
import type { UseMiniAppMutationsResult } from "./use-mini-app-mutations";
import type { MiniAppScreen, useMiniAppView } from "./use-mini-app-view";
import { HomeScreen } from "./components/HomeScreen";
import { SetupScreen } from "./components/SetupScreen";
import { CoinScreen } from "./components/CoinScreen";
import { AddCoinsScreen } from "./components/AddCoinsScreen";
import { AddGroupScreen, GroupScreen } from "./components/GroupScreens";
import { SettingsScreen } from "./components/SettingsScreen";

/** Personal Mini App launch link shown inside the read-only group card. */
const PERSONAL_MINI_APP_LINK = `${TELEGRAM_BOT_URL}?startapp=home`;

interface ScreenRouterProps {
  screenProps: MiniAppScreenProps;
  view: ReturnType<typeof useMiniAppView>;
  context: ReturnType<typeof useMiniAppContext>;
  mutations: UseMiniAppMutationsResult;
  webApp: TelegramWebAppSdk | null;
  newUser: boolean;
  readOnlyGroup: boolean;
  primaryAction: MiniAppPrimaryAction | null;
  handleSendSample?: () => void;
  setHasUnsavedDraft: (dirty: boolean) => void;
  registerBackGuard: (guard: ((onProceed: () => void) => boolean) | null) => void;
}

export function MiniAppScreenRouter({
  screenProps, view, context, mutations, webApp, newUser, readOnlyGroup,
  primaryAction, handleSendSample, setHasUnsavedDraft, registerBackGuard,
}: ScreenRouterProps) {
  const { state } = screenProps;
  const hasMainButton = Boolean(webApp?.MainButton);
  const {
    screen, depth, homeCoinsExpanded, setHomeCoinsExpanded, presetMembersExpanded,
    expandPresetMembers, push, back, backFrom,
  } = view;
  const { homePegContext, coinLiveContext, presetsLiveContext } = context;
  const {
    homeScreenStatus, applyBulkWatchlist, remove, showError, addToHomeScreen,
    unfollowPreset, pause, unsubscribeAll, forgetMe,
  } = mutations;
  if (readOnlyGroup) {
    return (
      <section className="rounded-xl bg-[var(--mini-card)] px-4 py-4">
        <h1 tabIndex={-1} className="outline-none text-base font-semibold text-foreground">
          Group alerts are managed in the group
        </h1>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          Send <code className="pharos-numeric rounded-sm bg-muted px-1 py-0.5 text-xs text-foreground">/settings@PharosWatchBot</code> in the group chat. Only group admins can change its alerts.
        </p>
        <div className="mt-3 -ml-2">
          {webApp?.openTelegramLink ? (
            <button
              type="button"
              onClick={() => webApp.openTelegramLink?.(PERSONAL_MINI_APP_LINK)}
              className="pharos-focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-[color:var(--telegram-link,var(--mini-accent))] active:opacity-70"
            >
              Open your personal alerts
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : (
            <a
              href={PERSONAL_MINI_APP_LINK}
              target="_blank"
              rel="noopener noreferrer"
              className="pharos-focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-sm font-medium text-[color:var(--telegram-link,var(--mini-accent))]"
            >
              Open your personal alerts
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </a>
          )}
        </div>
      </section>
    );
  }
  switch (screen.name) {
    case "home":
      return newUser
        ? <SetupScreen {...screenProps} push={push} />
        : (
          <HomeScreen
            {...screenProps}
            push={push}
            webApp={webApp}
            primaryActionKind={primaryAction?.kind ?? null}
            hasMainButton={hasMainButton}
            coinsExpanded={homeCoinsExpanded}
            onExpandCoins={() => setHomeCoinsExpanded(true)}
            homePegContext={homePegContext}
          />
        );
    case "coin": {
      const expectedScreen: MiniAppScreen = { name: "coin", coinId: screen.coinId };
      return (
        <CoinScreen
          {...screenProps}
          coinId={screen.coinId}
          webApp={webApp}
          push={push}
          liveContext={coinLiveContext}
          onRemove={(coin, coveredBySource) => void remove(coin, coveredBySource).then((removed) => { if (removed) backFrom(expectedScreen); })}
        />
      );
    }
    case "add-coins":
      return (
        <AddCoinsScreen
          {...screenProps}
          webApp={webApp}
          hasInlineBack={depth > 1 && !webApp?.BackButton && !readOnlyGroup}
          onApply={applyBulkWatchlist}
          onDone={back}
          onDirtyChange={setHasUnsavedDraft}
          registerBackGuard={registerBackGuard}
        />
      );
    case "group": {
      const expectedScreen: MiniAppScreen = { name: "group", groupId: screen.groupId };
      return (
        <GroupScreen
          {...screenProps}
          groupId={screen.groupId}
          webApp={webApp}
          push={push}
          membersExpanded={Boolean(presetMembersExpanded[screen.groupId])}
          onExpandMembers={() => expandPresetMembers(screen.groupId)}
          onUnfollow={(preset) => void unfollowPreset(preset).then((unfollowed) => { if (unfollowed) backFrom(expectedScreen); })}
        />
      );
    }
    case "add-group":
      return <AddGroupScreen state={state} push={push} presetsLiveContext={presetsLiveContext} />;
    case "settings":
      return (
        <SettingsScreen
          {...screenProps}
          onPause={pause}
          onSendSample={handleSendSample}
          onAddToHomeScreen={homeScreenStatus === "missed" ? addToHomeScreen : undefined}
          onUnsubscribeAll={unsubscribeAll}
          onForgetMe={forgetMe}
          hasShowConfirm={Boolean(webApp?.showConfirm)}
          hasForgetConfirm={Boolean(canUseTelegramPopup(webApp) || webApp?.showConfirm)}
          onInvalid={showError}
        />
      );
  }
}
