import { StablecoinLogo } from "@/components/stablecoin-logo";
import type { useCoinCombobox } from "@/hooks/use-coin-combobox";
import type { CoinOption } from "@/lib/compare-types";
import { cn } from "@/lib/utils";

type CoinListboxProps = ReturnType<typeof useCoinCombobox>["listboxProps"] & {
  logos?: Record<string, string>;
  selected?: CoinOption;
};

export function CoinListbox({
  listboxId, inputProps, filtered, activeId, optionId, isDisabled, select, logos, selected,
}: CoinListboxProps) {
  const label = selected ? `Replace ${selected.name}` : "Search coins";
  return (
    <div className={cn("absolute z-modal mt-1 w-full rounded-md border bg-popover shadow-md", selected && "min-w-56 border-border")}>
      <div className="p-2">
        <input
          {...inputProps}
          type="text"
          role="combobox"
          aria-label={label}
          aria-expanded="true"
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          placeholder={selected ? `Swap ${selected.symbol} with...` : "Search by name or symbol..."}
          className={cn(
            "min-h-11 w-full rounded-md border bg-transparent px-3 py-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:py-1.5",
            selected && "border-border",
          )}
        />
      </div>
      <ul id={listboxId} role="listbox" aria-label={label} className="max-h-56 overflow-y-auto px-1 pb-1">
        {filtered.length === 0 && (
          <li className="px-3 py-2 text-center text-sm text-muted-foreground">No stablecoin found.</li>
        )}
        {filtered.map((coin) => {
          const id = optionId(coin);
          const current = coin.id === selected?.id;
          const disabled = isDisabled(coin);
          return (
            <li
              key={coin.id}
              id={id}
              role="option"
              aria-selected={current}
              aria-disabled={disabled}
              className={cn(
                "flex min-h-11 items-center gap-2 rounded-sm px-2 py-2 text-sm sm:min-h-8 sm:py-1.5",
                disabled ? "cursor-not-allowed" : "cursor-pointer transition-colors hover:bg-accent",
                disabled && (selected ? "opacity-45" : "opacity-40"),
                !disabled && id === activeId && "bg-accent",
              )}
              onClick={() => select(coin)}
            >
              <StablecoinLogo src={logos?.[coin.id]} name={coin.name} size={18} />
              <span className="truncate">{coin.name}</span>
              <span className="text-xs text-muted-foreground">{coin.symbol}</span>
              {current && <span className="ml-auto text-3xs text-muted-foreground">Selected</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
