"use client";

import Link from "next/link";
import type {
  DigestChangeSummary,
  DigestForwardLookOutcome,
  DigestNextTrigger,
  DigestRiskTapeItem,
  DigestSignalChange,
  DigestStandingCondition,
} from "@shared/types/digest";
import { DIGEST_FORWARD_LOOK_OUTCOME_STYLES, DIGEST_RISK_TAPE_TONE_CLASSES } from "@shared/lib/classification";
import { buildStablecoinUrl } from "@shared/lib/urls";
import { cn } from "@/lib/utils";

/** Stored tape values glue units to figures ("5070bps"); print the house "5,070 bps" form. */
function formatTapeValue(value: string): string {
  return value.replace(/(\d[\d,]*)\s*bps\b/gi, (_, digits: string) => `${Number(digits.replaceAll(",", "")).toLocaleString("en-US")} bps`);
}

interface DigestIntelligencePanelProps {
  changeSummary?: DigestChangeSummary | null;
  nextTriggers?: DigestNextTrigger[] | null;
  forwardLookOutcomes?: DigestForwardLookOutcome[] | null;
  riskTape?: DigestRiskTapeItem[] | null;
  standingConditions?: DigestStandingCondition[] | null;
  compact?: boolean;
  /** Above-the-fold article strip: renders RiskTape, StandingConditions, OutcomeStrip, and NextTriggers without WhatChanged. */
  variant?: "full" | "strip" | "changes-only";
}

function StandingConditionsStrip({ conditions }: { conditions: DigestStandingCondition[] }) {
  return (
    <p className="text-xs leading-relaxed text-muted-foreground">
      <span className="font-medium text-foreground/80">Standing:</span>{" "}
      {conditions.slice(0, 5).map((condition, index) => (
        <span key={condition.stablecoinId ?? condition.symbol}>
          {index > 0 && " · "}
          {condition.stablecoinId ? (
            <Link
              href={buildStablecoinUrl(condition.stablecoinId)}
              prefetch={false}
              className="pharos-prose-link font-medium"
            >
              {condition.symbol}
            </Link>
          ) : (
            <span className="font-medium text-foreground/85">{condition.symbol}</span>
          )}
          {` d${condition.ageDays}`}
          {condition.currentBps != null && ` ${condition.currentBps > 0 ? "+" : ""}${condition.currentBps.toLocaleString("en-US")} bps`}
        </span>
      ))}
    </p>
  );
}

function hasChanges(changeSummary: DigestChangeSummary | null | undefined): boolean {
  return !!changeSummary && (
    changeSummary.newSignals.length > 0
    || changeSummary.worsenedSignals.length > 0
    || changeSummary.improvedSignals.length > 0
    || changeSummary.resolvedSignals.length > 0
    || changeSummary.repeatedSignals.length > 0
  );
}

function changeGroup(label: string, changes: DigestSignalChange[]): { label: string; changes: DigestSignalChange[] } | null {
  return changes.length > 0 ? { label, changes: changes.slice(0, 2) } : null;
}

function RiskTape({ items }: { items: DigestRiskTapeItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((item) => (
        <div
          key={item.id}
          title={item.detail}
          className={cn(
            "rounded-md border px-2 py-1 text-2xs",
            DIGEST_RISK_TAPE_TONE_CLASSES[item.tone],
          )}
        >
          <span className="mr-1 text-muted-foreground/80">{item.label}</span>
          <span className="font-mono font-semibold">{formatTapeValue(item.value)}</span>
        </div>
      ))}
    </div>
  );
}

function OutcomeStrip({ outcomes }: { outcomes: DigestForwardLookOutcome[] }) {
  if (outcomes.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <p className="pharos-label">
        Previous edition&apos;s checks
      </p>
      <ul className="space-y-1.5">
        {outcomes.slice(0, 3).map((outcome) => {
          const style = DIGEST_FORWARD_LOOK_OUTCOME_STYLES[outcome.status];
          const detail = outcome.detail.trim();
          return (
            <li key={outcome.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs leading-relaxed">
              <span
                className={cn(
                  "shrink-0 rounded-full border px-2 py-0.5 text-2xs font-medium",
                  style.className,
                )}
              >
                {style.label}: {outcome.label}
              </span>
              {detail && (
                <span className="text-muted-foreground">{detail}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function WhatChanged({ changeSummary }: { changeSummary: DigestChangeSummary }) {
  const groups = [
    changeGroup("New", changeSummary.newSignals),
    changeGroup("Worse", changeSummary.worsenedSignals),
    changeGroup("Better", changeSummary.improvedSignals),
    changeGroup("Cleared", changeSummary.resolvedSignals),
  ].filter((group): group is { label: string; changes: DigestSignalChange[] } => group !== null);

  if (groups.length === 0) return null;
  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 p-3">
      <p className="pharos-label">
        What changed
      </p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {groups.slice(0, 4).map((group) => (
          <div key={group.label} className="space-y-1">
            <p className="text-2xs font-medium text-muted-foreground">
              {group.label}
            </p>
            {group.changes.map((change) => (
              <p key={change.id} className="text-xs leading-relaxed text-foreground/80">
                <span className="font-medium">{change.label}</span>
                <span className="text-muted-foreground">, {change.detail}</span>
              </p>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function NextTriggers({ triggers, compactList = false }: { triggers: DigestNextTrigger[]; compactList?: boolean }) {
  if (triggers.length === 0) return null;
  return (
    <div className={cn(compactList ? "space-y-1" : "rounded-lg border border-border/60 bg-background/70 p-3")}>
      <p className="pharos-label">
        Watch levels
      </p>
      <ol className={cn("space-y-1", !compactList && "mt-2 space-y-1.5")}>
        {triggers.slice(0, 3).map((trigger, index) => (
          <li key={trigger.id} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-1.5 text-xs leading-relaxed text-foreground/82">
            <span className="font-mono text-muted-foreground">{index + 1}.</span>
            <span>
              {trigger.stablecoinId ? (
                <Link
                  href={buildStablecoinUrl(trigger.stablecoinId)}
                  prefetch={false}
                  className="pharos-prose-link font-medium"
                >
                  {trigger.label}
                </Link>
              ) : (
                <span className="font-medium">{trigger.label}</span>
              )}
              <span className="text-muted-foreground">
                {" "}— {trigger.thresholdLabel}
                {!compactList && trigger.rationale ? `. ${trigger.rationale}` : ""}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function DigestIntelligencePanel({
  changeSummary,
  nextTriggers,
  forwardLookOutcomes,
  riskTape,
  standingConditions,
  compact = false,
  variant = "full",
}: DigestIntelligencePanelProps) {
  const riskTapeItems = riskTape ?? [];
  const outcomeItems = forwardLookOutcomes ?? [];
  const triggerItems = nextTriggers ?? [];
  const standingItems = standingConditions ?? [];
  const hasRiskTape = riskTapeItems.length > 0;
  const hasOutcomes = outcomeItems.length > 0;
  const hasNextTriggers = triggerItems.length > 0;
  const hasStanding = standingItems.length > 0;
  const hasChangeSummary = hasChanges(changeSummary);

  if (variant === "changes-only") {
    return hasChangeSummary && changeSummary ? <WhatChanged changeSummary={changeSummary} /> : null;
  }

  if (compact) {
    if (!hasRiskTape && !hasNextTriggers) return null;
    return (
      <div className="space-y-2">
        {hasRiskTape && <RiskTape items={riskTapeItems} />}
        {hasNextTriggers && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            <span className="font-medium text-foreground/80">Next:</span>{" "}
            {triggerItems[0].detail}
          </p>
        )}
      </div>
    );
  }

  if (variant === "strip") {
    if (!hasRiskTape && !hasOutcomes && !hasNextTriggers && !hasStanding) return null;
    return (
      <section aria-label="Edition at a glance" className="space-y-2.5 rounded-xl border border-border/60 bg-muted/15 px-4 py-3.5">
        {hasRiskTape && <RiskTape items={riskTapeItems} />}
        {hasStanding && <StandingConditionsStrip conditions={standingItems} />}
        {hasOutcomes && <OutcomeStrip outcomes={outcomeItems} />}
        {hasNextTriggers && <NextTriggers triggers={triggerItems} compactList />}
      </section>
    );
  }

  if (!hasRiskTape && !hasOutcomes && !hasNextTriggers && !hasChangeSummary && !hasStanding) return null;

  return (
    <div className="space-y-3">
      {hasRiskTape && <RiskTape items={riskTapeItems} />}
      {hasStanding && <StandingConditionsStrip conditions={standingItems} />}
      {hasOutcomes && <OutcomeStrip outcomes={outcomeItems} />}
      {hasChangeSummary && changeSummary && <WhatChanged changeSummary={changeSummary} />}
      {hasNextTriggers && <NextTriggers triggers={triggerItems} />}
    </div>
  );
}
