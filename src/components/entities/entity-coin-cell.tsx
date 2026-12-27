import type { ReactNode } from "react";
import Link from "next/link";
import { STABLECOIN_STATUS_LABELS } from "@shared/lib/classification";
import type { CoinState } from "@shared/lib/coin-state";
import { CoinStateChip } from "@/components/coin-state-chip";
import { StablecoinLogo } from "@/components/stablecoin-logo";
import { TableCell } from "@/components/table";
import type { EntityExposedCoinRow } from "@/lib/entities/hub-model";
import { getLogoSrc, logosById } from "@/lib/logos";

export function EntityCoinCell({
  row,
  states = [],
  children,
}: {
  row: Pick<EntityExposedCoinRow, "coinId" | "href" | "name" | "symbol" | "status">;
  states?: readonly CoinState[];
  children?: ReactNode;
}) {
  const labels: Readonly<Record<string, string>> = STABLECOIN_STATUS_LABELS;
  const showLifecycle = row.status !== "active" && !states.some((state) => state.kind === row.status);

  return (
    <TableCell>
      <div className="flex flex-wrap items-center gap-1.5">
        <Link
          href={row.href}
          prefetch={false}
          className="pharos-focus-ring inline-flex min-h-8 items-center gap-2 rounded-sm font-medium text-foreground hover:text-brand-accent-text hover:underline"
        >
          <StablecoinLogo src={getLogoSrc(logosById, row.coinId)} name={row.name} size={20} />
          <span>{row.symbol}</span>
          <span className="text-xs font-normal text-muted-foreground">{row.name}</span>
        </Link>
        {states[0] ? <CoinStateChip state={states[0]} /> : null}
        {showLifecycle ? (
          <span className="inline-flex rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-2xs font-medium text-muted-foreground">
            {labels[row.status] ?? row.status}
          </span>
        ) : null}
        {children}
      </div>
    </TableCell>
  );
}
