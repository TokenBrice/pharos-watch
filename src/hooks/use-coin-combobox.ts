"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CoinOption } from "@/lib/compare-types";

export interface CoinComboboxOptions {
  coins: CoinOption[];
  disabledIds?: Set<string>;
  disabled?: boolean;
  onSelect: (coin: CoinOption) => void;
}

export function useCoinCombobox({ coins, disabledIds, disabled = false, onSelect }: CoinComboboxOptions) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const listboxId = useId();
  const optionId = (coin: CoinOption) => `${listboxId}-option-${coin.id}`;

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query
      ? coins.filter((coin) => coin.name.toLowerCase().includes(query) || coin.symbol.toLowerCase().includes(query))
      : coins;
  }, [coins, search]);
  const active = filtered[focusedIndex];
  const activeId = active ? optionId(active) : undefined;

  const dismiss = useCallback(() => {
    composing.current = false;
    setOpen(false);
    setSearch("");
    setFocusedIndex(-1);
  }, []);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) dismiss();
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open, dismiss]);

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  const isDisabled = (coin: CoinOption) => disabled || disabledIds?.has(coin.id);
  function select(coin: CoinOption) {
    if (isDisabled(coin)) return;
    onSelect(coin);
    dismiss();
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (!open || disabled) return;
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        dismiss();
        triggerRef.current?.focus();
        break;
      case "ArrowDown":
        event.preventDefault();
        setFocusedIndex((prev) => {
          if (!filtered.length) return -1;
          return prev + 1 >= filtered.length ? 0 : prev + 1;
        });
        break;
      case "ArrowUp":
        event.preventDefault();
        setFocusedIndex((prev) => (prev <= 0 || prev >= filtered.length ? filtered.length - 1 : prev - 1));
        break;
      case "Enter":
        event.preventDefault();
        if (active) select(active);
        break;
      case "Tab":
        dismiss();
        break;
    }
  }

  return {
    open,
    dismiss,
    containerProps: { ref: containerRef, onKeyDown: handleKeyDown },
    triggerProps: {
      ref: triggerRef,
      disabled,
      "aria-expanded": open,
      "aria-haspopup": "listbox" as const,
      onClick: () => {
        if (open) dismiss();
        else setOpen(true);
      },
    },
    listboxProps: {
      listboxId, filtered, activeId, optionId, isDisabled, select,
      inputProps: {
        ref: inputRef,
        value: search,
        disabled,
        onCompositionStart: () => { composing.current = true; },
        onCompositionEnd: () => { composing.current = false; },
        onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
          setSearch(event.target.value);
          setFocusedIndex(-1);
        },
      },
    },
  };
}
