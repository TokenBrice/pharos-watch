"use client";

import { DisclosurePanel } from "@/components/disclosure-panel";
import { EventCard } from "@/components/tape/event-card";
import { tapeClassRowBg } from "@/lib/tape-class-style";
import type { DigestedClass } from "@/lib/tape-digest";
import { SEVERITY_LABEL_INCLUSIVE as SEVERITY_LABEL, SEVERITY_TEXT_CLASS } from "@shared/lib/classification/tape";
import { getLogoSrc } from "@/lib/logos";

interface ClassDigestRowProps {
  digest: DigestedClass;
  nowMs: number;
  logos: Record<string, string>;
  highlightedId: string | null;
  eventDomId: (id: string) => string;
}

export function ClassDigestRow({ digest, nowMs, logos, highlightedId, eventDomId }: ClassDigestRowProps) {
  const tint = tapeClassRowBg(digest.classSlug);
  const severityText = SEVERITY_TEXT_CLASS[digest.maxSeverity];
  const severityLabel = SEVERITY_LABEL[digest.maxSeverity];
  const eventNoun = digest.rawCount === 1 ? "event" : "events";
  const summaryAriaLabel = `${digest.classLabel} group, ${digest.rawCount} ${eventNoun}, max severity ${severityLabel}`;

  const rows = (
    <>
      {digest.collapsed.map(({ key, event, count }) => (
        <EventCard
          key={key}
          event={event}
          nowMs={nowMs}
          count={count}
          logoSrc={event.coinId ? getLogoSrc(logos, event.coinId) : undefined}
          highlighted={highlightedId === event.id}
          domId={eventDomId(event.id)}
        />
      ))}
    </>
  );

  if (!digest.useDigestWrapper) {
    return <div className="border-b border-border/30">{rows}</div>;
  }

  return (
    <DisclosurePanel
      variant="plain"
      chevronPosition="none"
      className="border-b border-border/30"
      summaryAriaLabel={summaryAriaLabel}
      summaryClassName={`flex w-full min-h-0 flex-wrap items-center gap-x-2.5 gap-y-1 rounded-none px-3 py-2 font-mono text-xs font-normal transition-colors hover:bg-muted/30 sm:min-h-0 ${tint}`}
      contentClassName="mt-0 border-t border-border/20"
      summary={
        <>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground transition-transform group-open/disclosure:rotate-90">▸</span>
          <span className="shrink-0 font-semibold uppercase tracking-wide text-foreground">{digest.classLabel}</span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {digest.rawCount} {digest.rawCount === 1 ? "event" : "events"}
          </span>
          {digest.summary ? (
            <span className="order-2 min-w-0 flex-[1_1_100%] break-words text-muted-foreground lg:order-none lg:flex-[1_1_12rem]">· {digest.summary}</span>
          ) : null}
          <span className="hidden flex-1 sm:block" aria-hidden="true" />
          <span className={`order-1 ml-auto shrink-0 uppercase tracking-wide lg:order-none ${severityText}`} aria-label={`max severity ${severityLabel}`}>
            max {severityLabel}
          </span>
        </>
      }
    >
      {rows}
    </DisclosurePanel>
  );
}
