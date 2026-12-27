"use client";

import { ArrowLeftRight, X } from "lucide-react";
import { CoinListbox } from "@/components/coin-listbox";
import { CoinSelector, type CoinSelectorProps } from "@/components/coin-selector";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { useCoinCombobox } from "@/hooks/use-coin-combobox";
import type { CoinOption } from "@/lib/compare-types";

export function CompareCoinSlot(props: CoinSelectorProps) {
  return props.selected ? <FilledCoinSlot {...props} selected={props.selected} /> : <CoinSelector {...props} />;
}

function FilledCoinSlot(props: CoinSelectorProps & { selected: CoinOption }) {
  const { selected, logos, disabled, onRemove } = props;
  const { open, dismiss, containerProps, triggerProps, listboxProps } = useCoinCombobox(props);

  return (
    <div {...containerProps} className="relative">
      <div className="flex min-h-11 items-center gap-1 rounded-lg border border-border bg-accent/30 pr-1 sm:min-h-9">
        <button
          {...triggerProps}
          type="button"
          aria-label={`Swap ${selected.name} (${selected.symbol})`}
          title={`Click to swap ${selected.name}`}
          className="pharos-focus-ring group flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-l-lg pl-3 pr-1.5 text-left transition-colors hover:bg-accent/60 sm:min-h-9"
        >
          <StablecoinLogo src={logos?.[selected.id]} name={selected.name} size={20} />
          <span className="truncate text-sm font-medium text-foreground">{selected.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{selected.symbol}</span>
          <ArrowLeftRight
            aria-hidden="true"
            className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-colors group-hover:text-foreground"
          />
        </button>
        <button
          type="button"
          onClick={() => {
            dismiss();
            onRemove();
          }}
          disabled={disabled}
          className="pharos-focus-ring flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground sm:min-h-8 sm:min-w-8"
          aria-label={`Remove ${selected.name}`}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {open && <CoinListbox {...listboxProps} logos={logos} selected={selected} />}
    </div>
  );
}
