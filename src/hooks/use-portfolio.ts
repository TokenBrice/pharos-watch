"use client";

import { useState, useMemo, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  encodePortfolioHoldings,
  mergeCoinsParam,
  migratePortfolioIds,
  normalizePortfolioHolding,
  parsePortfolioUrlParam,
  type PortfolioHolding,
} from "@/lib/portfolio-codec";
import {
  decodePortfolioRevision,
  mutatePortfolio,
  readPortfolioRevision,
  subscribePortfolio,
  type PortfolioChange,
  type PortfolioEdit,
} from "@/lib/portfolio-storage";
import { parseStringSearchParam } from "@/lib/url-storage-codecs";

interface PortfolioState {
  initialized: boolean;
  invalidRevision?: string;
  holdings: PortfolioHolding[];
  totalUsd: number;
  isFromUrl: boolean;
  ownerKey: number;
  addHoldings: (holdings: readonly PortfolioHolding[], options?: { onlyIfEmpty: boolean }) => Promise<PortfolioHolding[]>;
  mergeHoldings: (holdings: readonly PortfolioHolding[]) => Promise<number>;
  addCoin: (coinId: string, amount: number) => void;
  removeCoin: (coinId: string) => void;
  setAmount: (coinId: string, amount: number, originalAmount?: number) => void;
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
  const [source, setSource] = useState(() => ({
    ownerKey: 0,
    urlHoldings: ignoreUrl ? null : readUrlHoldings(urlReady ? initialUrlParam : undefined),
  }));
  // Consecutive URL edits need the latest accepted value even before React renders.
  const sourceRef = useRef(source);
  const { ownerKey, urlHoldings } = source;
  const clientReady = useSyncExternalStore(noSubscription, () => true, () => false);
  const initialized = clientReady && urlReady;
  const isFromUrl = clientReady && urlHoldings !== null;
  const local = initialized && !isFromUrl;
  const revision = useSyncExternalStore(
    local ? subscribePortfolio : noSubscription,
    local ? readPortfolioRevision : noRevision,
    noRevision,
  );
  const decoded = useMemo(() => decodePortfolioRevision(revision), [revision]);
  const holdings = (clientReady ? urlHoldings : null) ?? decoded.holdings;

  // A null URL state switches back to the live local snapshot, while an
  // explicitly cleared shared portfolio stays URL-owned.
  useEffect(() => {
    if (ignoreUrl) return;
    const handlePopState = () => {
      const next = readUrlHoldings();
      if (next === null && sourceRef.current.urlHoldings === null) return;
      sourceRef.current = { ownerKey: sourceRef.current.ownerKey + 1, urlHoldings: next };
      setSource(sourceRef.current);
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [ignoreUrl]);

  const editHoldings = useCallback(async (edit: PortfolioEdit): Promise<PortfolioChange | null> => {
    if (!initialized || ownerKey !== sourceRef.current.ownerKey) return null;
    const previous = sourceRef.current.urlHoldings;
    if (previous === null) return mutatePortfolio(edit);
    const next = edit(previous);
    if (next === previous) return null;
    sourceRef.current = { ownerKey, urlHoldings: next };
    setSource(sourceRef.current);
    return { previous, next };
  }, [initialized, ownerKey]);

  const addHoldings = useCallback<PortfolioState["addHoldings"]>(async (items, options) => {
    const candidates = migratePortfolioIds(items);
    const change = await editHoldings((prev) => {
      if (options?.onlyIfEmpty && prev.length) return prev;
      const held = new Set(prev.map((h) => h.coinId));
      const additions = candidates.filter((h) => !held.has(h.coinId));
      return additions.length ? [...prev, ...additions] : prev;
    });
    return change ? change.next.slice(change.previous.length) : [];
  }, [editHoldings]);

  const mergeHoldings = useCallback<PortfolioState["mergeHoldings"]>(async (items) => {
    const ids = new Set(items.map((item) => item.coinId));
    if (!ids.size || items.some((item) => !normalizePortfolioHolding(item))) return 0;
    const change = await editHoldings((previous) => {
      // Recompute on the revision actually being committed, including on a retry.
      const next = migratePortfolioIds([...previous, ...items]);
      // Overflow drops a coin during normalization. Reject the entire edit instead.
      if (next.length !== new Set([...previous.map((item) => item.coinId), ...ids]).size) return previous;
      return next;
    });
    if (!change) return 0;
    const prior = new Map(change.previous.map((item) => [item.coinId, item.amount]));
    return change.next.filter((item) => prior.get(item.coinId) !== item.amount).length;
  }, [editHoldings]);

  const addCoin = useCallback((coinId: string, amount: number) => {
    void addHoldings([{ coinId, amount }]);
  }, [addHoldings]);

  const removeCoin = useCallback((coinId: string) => {
    void editHoldings((prev) => {
      const next = prev.filter((h) => h.coinId !== coinId);
      return next.length === prev.length ? prev : next;
    });
  }, [editHoldings]);

  const setAmount = useCallback((coinId: string, amount: number, originalAmount?: number) => {
    const holding = normalizePortfolioHolding({ coinId, amount });
    if (!holding) return;

    void editHoldings((prev) => {
      const existing = prev.find((h) => h.coinId === holding.coinId);
      // Absolute edits cannot be rebased over a newer value, even on a storage retry.
      if (!existing || existing.amount === holding.amount) return prev;
      if (originalAmount !== undefined && existing.amount !== originalAmount) return prev;
      return prev.map((h) => h === existing ? holding : h);
    });
  }, [editHoldings]);

  const clearAll = useCallback(() => {
    void editHoldings(() => []);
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
    invalidRevision: local && revision != null && decoded.status === "invalid" ? revision : undefined,
    holdings: initialized ? holdings : [],
    totalUsd: initialized ? totalUsd : 0,
    isFromUrl: initialized && isFromUrl,
    ownerKey,
    addHoldings,
    mergeHoldings,
    addCoin,
    removeCoin,
    setAmount,
    clearAll,
    shareUrl,
  };
}
