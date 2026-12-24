"use client";

import Link from "next/link";
import { getDigestBodyParagraphs, EDITORIAL_BODY_STYLE, parseDigestParagraph } from "@/lib/digest";
import { DigestIntelligencePanel } from "@/components/digest/digest-intelligence";
import { TermText } from "@/components/term-text";
import { digestDisplay } from "@/lib/fonts/digest";
import { cn } from "@/lib/utils";
import { formatCurrency } from "@shared/lib/format";
import { buildStablecoinUrl } from "@shared/lib/urls";
import type { DailyDigestResponse, DigestRiskSignal } from "@shared/types/digest";

function formatRiskSignal(signal: DigestRiskSignal): string {
  const severity = signal.severity === "critical" ? "Critical depeg" : "Depeg watch";
  const signedBps = `${signal.bps > 0 ? "+" : ""}${signal.bps.toLocaleString("en-US")} bps`;
  const basis = signal.severityBasis === "peak-fallback"
    ? (signal.peakBasis === "peer-relative" ? " (peak vs peer median)" : " (historical peak)")
    : signal.peakBasis === "peer-relative" && signal.severityBasis == null
      ? " (vs peer median)"
      : "";
  const mcap = signal.mcapUsd != null ? `, ${formatCurrency(signal.mcapUsd, 0)} mcap` : "";
  return `${severity}: ${signal.symbol} ${signedBps}${basis}${mcap}`;
}

function DigestRiskSignalPill({ signal }: { signal: DigestRiskSignal | null | undefined }) {
  if (!signal) return null;
  const className = cn(
    "inline-flex w-fit items-center rounded-full border px-2.5 py-1 font-mono text-2xs font-semibold",
    signal.severity === "critical"
      ? "border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300"
      : "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  );
  const label = formatRiskSignal(signal);
  if (signal.stablecoinId) {
    return (
      <Link
        href={buildStablecoinUrl(signal.stablecoinId)}
        prefetch={false}
        className={cn(className, "pharos-focus-ring transition-opacity hover:opacity-85")}
      >
        {label}
      </Link>
    );
  }
  return <div className={className}>{label}</div>;
}

interface DailyDigestProps {
  data: Partial<DailyDigestResponse> & Pick<DailyDigestResponse, "digest">;
  detailHref: string;
}

export function DailyDigest({ data, detailHref }: DailyDigestProps) {
  const paragraphs = getDigestBodyParagraphs({
    digest: data?.digest,
    digestExtended: data?.digestExtended,
  });
  const visibleParagraphs = paragraphs.slice(0, 1);
  const title = data?.digestTitle?.trim() || "Daily Digest";

  return (
    <div className="animate-in fade-in duration-300 space-y-5">
      <div className="py-4 space-y-4">
        <h2
          className={cn(
            digestDisplay.className,
            "text-[clamp(2rem,4.5vw,3rem)] font-semibold leading-[0.95] tracking-[-0.03em] text-foreground/98 [text-wrap:balance]",
          )}
        >
          {title}
        </h2>
        <div className="flex min-w-0 flex-col gap-4">
          {visibleParagraphs.map((paragraph, index) => {
            const { headerText, bodyText } = parseDigestParagraph(paragraph);
            return (
              <p
                key={`${index}-${paragraph.slice(0, 16)}`}
                className={cn(
                  "text-[1.06rem] leading-[1.8] text-foreground/88 sm:text-[1.12rem]",
                  index === 0 && "border-l border-border/70 pl-5 sm:pl-6",
                )}
                style={EDITORIAL_BODY_STYLE}
              >
                {headerText && (
                  <span className="font-semibold tracking-wide" style={{ fontFamily: "inherit" }}>
                    {headerText}.{" "}
                  </span>
                )}
                <TermText text={bodyText} />
              </p>
            );
          })}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1">
            <Link
              href={detailHref}
              className="pharos-label pharos-focus-ring rounded-sm transition-colors hover:text-foreground"
            >
              Continue reading &rarr;
            </Link>
          </div>
        </div>
        <DigestRiskSignalPill signal={data?.riskSignal} />
        <DigestIntelligencePanel compact nextTriggers={data?.nextTriggers} riskTape={data?.riskTape} />
      </div>
    </div>
  );
}
