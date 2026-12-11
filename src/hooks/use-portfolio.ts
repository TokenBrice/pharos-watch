"use client";

import { useState, useMemo, useCallback, useEffect, useSyncExternalStore } from "react";
import {
  encodePortfolioHoldings,
  mergeCoinsParam,
  normalizePortfolioHolding,
  parsePortfolioUrlParam,
  type PortfolioHolding,
} from "@/lib/portfolio-codec";
import {
  decodePortfolioRevision,
  mutatePortfolio,
  readPortfolioRevision,
  subscribePortfolio,
  type PortfolioEdit,
} from "@/lib/portfolio-storage";
import { parseStringSearchParam } from "@/lib/url-storage-codecs";

interface PortfolioState {
  initialized: boolean;
  holdings: PortfolioHolding[];
  totalUsd: number;
  isFromUrl: boolean;
  addCoin: (coinId: string, amount: number) => void;
  removeCoin: (coinId: string) => void;
  setAmount: (coinId: string, amount: number) => void;
  clearAll: () => void;
  shareUrl: () => string;
}

export interface UsePortfolioOptions {
  ignoreUrl?: boolean;
}

function readLocationPortfolioParam(): string | undefined {
  return mergeCoinsParam(
    parseStringSearchParam(window.location.search, "p"),
    parseStringSearchParam(window.location.search, "coins"),
  );
}

function readUrlHoldings(param?: string | null): PortfolioHolding[] | null {
  if (typeof window === "undefined") return null;
  const value = param ?? readLocationPortfolioParam();
  return value ? parsePortfolioUrlParam(value) : null;
}

const noRevision = () => null;
const noSubscription = () => () => {};

export function usePortfolio(
  initialUrlParam?: string | null,
  urlReady = true,
  options?: UsePortfolioOptions,
): PortfolioState {
  const ignoreUrl = options?.ignoreUrl ?? false;
  // During hydration the caller has a server snapshot, not an empty shared URL.
  const [urlHoldings, setUrlHoldings] = useState(() =>
    ignoreUrl ? null : readUrlHoldings(urlReady ? initialUrlParam : undefined),
  );
  const initialized = typeof window !== "undefined" && urlReady;
  const isFromUrl = urlHoldings !== null;
  const local = initialized && !isFromUrl;
  const revision = useSyncExternalStore(
    local ? subscribePortfolio : noSubscription,
    local ? readPortfolioRevision : noRevision,
    noRevision,
  );
  const holdings = useMemo(
    () => urlHoldings ?? decodePortfolioRevision(revision).holdings,
    [urlHoldings, revision],
  );

  // A null URL state switches back to the live local snapshot, while an
  // explicitly cleared shared portfolio stays URL-owned.
  useEffect(() => {
    if (ignoreUrl) return;
    const handlePopState = () => setUrlHoldings(readUrlHoldings());
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [ignoreUrl]);

  const editHoldings = useCallback((edit: PortfolioEdit) => {
    if (!initialized) return;
    if (isFromUrl) setUrlHoldings((prev) => prev && edit(prev));
    else mutatePortfolio(edit);
  }, [initialized, isFromUrl]);

  const addCoin = useCallback((coinId: string, amount: number) => {
    const holding = normalizePortfolioHolding({ coinId, amount });
    if (!holding) return;

    editHoldings((prev) => {
      // Don't add duplicates
      if (prev.some((h) => h.coinId === holding.coinId)) return prev;
      return [...prev, holding];
    });
  }, [editHoldings]);

  const removeCoin = useCallback((coinId: string) => {
    editHoldings((prev) => {
      const next = prev.filter((h) => h.coinId !== coinId);
      return next.length === prev.length ? prev : next;
    });
  }, [editHoldings]);

  const setAmount = useCallback((coinId: string, amount: number) => {
    const holding = normalizePortfolioHolding({ coinId, amount });
    if (!holding) return;

    editHoldings((prev) => {
      const existing = prev.find((h) => h.coinId === holding.coinId);
      if (!existing || existing.amount === holding.amount) return prev;
      return prev.map((h) => h === existing ? holding : h);
    });
  }, [editHoldings]);

  const clearAll = useCallback(() => {
    editHoldings(() => []);
  }, [editHoldings]);

  const shareUrl = useCallback((): string => {
    const encoded = encodePortfolioHoldings(holdings);
    if (typeof window === "undefined") return "";
    const url = new URL(window.location.href);
    url.searchParams.delete("coins");
    if (encoded) {
      url.searchParams.set("p", encoded);
    } else {
      url.searchParams.delete("p");
    }
    return url.toString();
  }, [holdings]);

  const totalUsd = useMemo(
    () => holdings.reduce((sum, h) => sum + h.amount, 0),
    [holdings],
  );

  return {
    initialized,
    holdings: initialized ? holdings : [],
    totalUsd: initialized ? totalUsd : 0,
    isFromUrl: initialized && isFromUrl,
    addCoin,
    removeCoin,
    setAmount,
    clearAll,
    shareUrl,
  };
}
