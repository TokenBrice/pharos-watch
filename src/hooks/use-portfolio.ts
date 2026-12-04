"use client";

import { useState, useMemo, useCallback, useEffect } from "react";
import {
  encodePortfolioHoldings,
  isPortfolioHolding,
  mergeCoinsParam,
  migratePortfolioIds,
  normalizePortfolioHolding,
  parsePortfolioUrlParam,
  type PortfolioHolding,
} from "@/lib/portfolio-codec";
import { getWindowStorage } from "@/lib/browser-storage";
import {
  parseStringSearchParam,
  readJsonStorageValue,
  writeJsonStorageValue,
} from "@/lib/url-storage-codecs";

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

const STORAGE_KEY = "pharos:portfolio";

function loadFromStorage(): PortfolioHolding[] {
  const storage = getWindowStorage("local");
  return readJsonStorageValue(
    storage,
    STORAGE_KEY,
    (parsed) => {
    if (!Array.isArray(parsed)) return [];
    const validated = parsed.filter(isPortfolioHolding);
    const migrated = migratePortfolioIds(validated);
    if (JSON.stringify(parsed) !== JSON.stringify(migrated)) {
      saveToStorage(migrated);
    }
    return migrated;
    },
    [],
    (error) => console.warn("[usePortfolio] Failed to parse stored portfolio, resetting:", error),
  );
}

function saveToStorage(holdings: PortfolioHolding[]): void {
  writeJsonStorageValue(getWindowStorage("local"), STORAGE_KEY, holdings);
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

function getInitialPortfolioState(
  initialUrlParam?: string | null,
  ignoreUrl = false,
): {
  holdings: PortfolioHolding[];
  isFromUrl: boolean;
  initialized: boolean;
} {
  if (typeof window === "undefined") {
    return { holdings: [], isFromUrl: false, initialized: false };
  }
  if (!ignoreUrl) {
    // Prefer a router-sourced param from the caller; fall back to the location
    // bar only when the caller does not supply one.
    const urlParam = initialUrlParam ?? readLocationPortfolioParam();
    if (urlParam) {
      return {
        holdings: parsePortfolioUrlParam(urlParam),
        isFromUrl: true,
        initialized: true,
      };
    }
  }
  return {
    holdings: loadFromStorage(),
    isFromUrl: false,
    initialized: true,
  };
}

export function usePortfolio(
  initialUrlParam?: string | null,
  urlReady = true,
  options?: UsePortfolioOptions,
): PortfolioState {
  const ignoreUrl = options?.ignoreUrl ?? false;
  // During hydration the caller has a server snapshot, not an empty shared URL.
  const [bootState] = useState(() =>
    getInitialPortfolioState(urlReady ? initialUrlParam : undefined, ignoreUrl),
  );
  const [holdings, setHoldings] = useState<PortfolioHolding[]>(bootState.holdings);
  const [isFromUrl, setIsFromUrl] = useState(bootState.isFromUrl);
  const initialized = bootState.initialized && urlReady;

  // Back/forward moves between a shared `?p=`/`?coins=` entry and the plain
  // locally owned route. Ownership and holdings switch in one batch so a
  // shared link never overwrites localStorage and local holdings reload.
  useEffect(() => {
    if (ignoreUrl) return;
    const handlePopState = () => {
      const urlParam = readLocationPortfolioParam();
      if (urlParam) {
        setHoldings(parsePortfolioUrlParam(urlParam));
        setIsFromUrl(true);
      } else {
        setHoldings(loadFromStorage());
        setIsFromUrl(false);
      }
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, [ignoreUrl]);

  // Persist to localStorage when holdings change (only if NOT from URL)
  useEffect(() => {
    if (initialized && !isFromUrl) {
      saveToStorage(holdings);
    }
  }, [holdings, isFromUrl, initialized]);

  const addCoin = useCallback((coinId: string, amount: number) => {
    const holding = normalizePortfolioHolding({ coinId, amount });
    if (!holding) return;

    setHoldings((prev) => {
      // Don't add duplicates
      if (prev.some((h) => h.coinId === holding.coinId)) return prev;
      return [...prev, holding];
    });
  }, []);

  const removeCoin = useCallback((coinId: string) => {
    setHoldings((prev) => prev.filter((h) => h.coinId !== coinId));
  }, []);

  const setAmount = useCallback((coinId: string, amount: number) => {
    const holding = normalizePortfolioHolding({ coinId, amount });
    if (!holding) return;

    setHoldings((prev) =>
      prev.map((h) => (h.coinId === holding.coinId ? { ...h, amount: holding.amount } : h)),
    );
  }, []);

  const clearAll = useCallback(() => {
    setHoldings([]);
  }, []);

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
