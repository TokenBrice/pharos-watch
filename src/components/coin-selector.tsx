"use client";

import { X, ChevronsUpDown } from "lucide-react";
import { CoinListbox } from "@/components/coin-listbox";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { Button } from "@/components/ui/button";
import { useCoinCombobox, type CoinComboboxOptions } from "@/hooks/use-coin-combobox";
import type { CoinOption } from "@/lib/compare-types";

export interface CoinSelectorProps extends CoinComboboxOptions {
  selected: CoinOption | null;
  logos?: Record<string, string>;
  onRemove: () => void;
}

export function CoinSelector(props: CoinSelectorProps) {
  const { selected, logos, disabled, onRemove } = props;
  const { open, containerProps, triggerProps, listboxProps } = useCoinCombobox(props);

  if (selected) {
    return (
      <div className="flex min-h-11 items-center gap-2 rounded-lg border bg-accent/30 px-3 py-2 sm:min-h-9">
        <StablecoinLogo
          src={logos?.[selected.id]}
          name={selected.name}
          size={20}
        />
        <span className="text-sm font-medium truncate">{selected.name}</span>
        <span className="text-xs text-muted-foreground">
          {selected.symbol}
        </span>
        <button
          type="button"
          onClick={onRemove}
          disabled={disabled}
          className="pharos-focus-ring ml-auto flex min-h-11 min-w-11 items-center justify-center text-muted-foreground hover:text-foreground transition-colors rounded-sm sm:min-h-9 sm:min-w-9"
          aria-label={`Remove ${selected.name}`}
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div {...containerProps} className="relative">
      <Button
        {...triggerProps}
        variant="outline"
        className="min-h-11 w-full justify-between font-normal text-muted-foreground sm:min-h-9"
      >
        Add stablecoin...
        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
      </Button>
      {open && <CoinListbox {...listboxProps} logos={logos} />}
    </div>
  );
}
