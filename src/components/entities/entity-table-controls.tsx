import { Search, X } from "lucide-react";
import { ControlPillToggle } from "@/components/control-pill-toggle";
import { Input } from "@/components/ui/input";

export const ENTITY_TABLE_SEARCH_THRESHOLD = 15;
export const ENTITY_TABLE_PAGE_SIZE = 25;

export function EntityTableFilter<T extends string>({
  label,
  ariaLabel,
  options,
  value,
  onChange,
}: {
  label?: string;
  ariaLabel: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <ControlPillToggle
      ariaLabel={ariaLabel}
      leadingContent={label ? <span className="pharos-label mr-1">{label}</span> : null}
      className="flex flex-wrap items-center gap-1.5"
      buttonClassName="px-2.5 py-1 text-xs"
      options={options}
      value={value}
      onChange={onChange}
    />
  );
}

export function EntityTableSearch({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  clearLabel: string;
}) {
  return (
    <div className="relative w-full sm:w-64">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        className="h-9 pl-8 pr-8 text-xs sm:h-8"
      />
      {value.length > 0 ? (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label={clearLabel}
          className="pharos-focus-ring absolute top-1/2 right-2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
