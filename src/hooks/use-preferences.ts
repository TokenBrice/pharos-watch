"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import {
  getWindowStorage,
  readJsonStorageValue,
  safeStorageRemoveItem,
  writeJsonStorageValue,
} from "@/lib/browser-storage";
export {
  ALL_COLUMNS,
  DEFAULT_VISIBLE_COLUMNS,
  MOBILE_DEFAULT_COLUMNS,
  normalizeVisibleColumns,
  LOCKED_COLUMNS,
  type ColumnId,
} from "@/lib/column-visibility";

interface UsePreferenceOptions<T> {
  decode?: (raw: unknown) => T;
  encode?: (value: T) => unknown;
}

/**
 * Generic hook that persists a value to localStorage.
 * SSR-safe: returns defaultValue during hydration, syncs after mount.
 */
export function usePreference<T>(
  key: string,
  defaultValue: T,
  options: UsePreferenceOptions<T> = {},
): [T, (value: T | ((prev: T) => T)) => void, () => void] {
  const { decode, encode } = options;
  const [value, setValue] = useState<T>(defaultValue);
  const current = useRef<{ key: string; value: T } | null>(null);
  const codec = useRef({ defaultValue, decode, encode });
  useEffect(() => { codec.current = { defaultValue, decode, encode }; }, [defaultValue, decode, encode]);

  const read = useCallback(() => {
    if (current.current?.key === key) return current.current.value;
    const storage = getWindowStorage("local");
    const { defaultValue: fallback, decode, encode } = codec.current;
    const stored = readJsonStorageValue(storage, key, (raw) => {
      const decoded = decode ? decode(raw) : raw as T;
      if (encode && JSON.stringify(encode(decoded)) !== JSON.stringify(raw)) {
        writeJsonStorageValue(storage, key, encode(decoded));
      }
      return decoded;
    }, fallback);
    current.current = { key, value: stored };
    return stored;
  }, [key]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const stored = read();
      setValue(() => stored);
    }, 0);
    return () => { window.clearTimeout(timer); current.current = null; };
  }, [read]);

  const update = useCallback((next: T | ((previous: T) => T)) => {
    const resolved = typeof next === "function" ? (next as (previous: T) => T)(read()) : next;
    current.current = { key, value: resolved };
    setValue(() => resolved);
    writeJsonStorageValue(getWindowStorage("local"), key, codec.current.encode ? codec.current.encode(resolved) : resolved);
  }, [key, read]);

  const reset = useCallback(() => {
    const fallback = codec.current.defaultValue;
    current.current = { key, value: fallback };
    setValue(() => fallback);
    safeStorageRemoveItem(getWindowStorage("local"), key);
  }, [key]);

  return [value, update, reset];
}
