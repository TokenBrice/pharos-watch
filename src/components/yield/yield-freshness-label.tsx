"use client";

import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { YieldSourceFreshnessDisplay } from "@/lib/yield-source-risk";

type YieldFreshnessLabelMode = "interactive" | "plain-title";

const YIELD_FRESHNESS_LABEL_CLASS_NAMES: Record<YieldFreshnessLabelMode, string | undefined> = {
  interactive: "pharos-focus-ring cursor-help rounded-xs",
  "plain-title": undefined,
};

interface YieldFreshnessLabelRenderProps {
  className: string;
  label: string;
}

export function YieldFreshnessLabel({
  freshness,
  mode = "interactive",
  className,
  render,
}: {
  freshness: YieldSourceFreshnessDisplay;
  mode?: YieldFreshnessLabelMode;
  className?: string;
  render?: (props: YieldFreshnessLabelRenderProps) => ReactNode;
}) {
  const labelClassName = cn(YIELD_FRESHNESS_LABEL_CLASS_NAMES[mode], freshness.textClassName, className);
  const rendered = render ? render({ className: labelClassName, label: freshness.displayText }) : null;

  if (mode === "plain-title") {
    return rendered ?? <span className={labelClassName} title={freshness.tooltipText}>{freshness.displayText}</span>;
  }

  const trigger = rendered
    ? isValidElement<{ tabIndex?: number }>(rendered)
      ? cloneElement(rendered as ReactElement<{ tabIndex?: number }>, {
          tabIndex: rendered.props.tabIndex ?? 0,
        })
      : <span tabIndex={0} className={labelClassName}>{rendered}</span>
    : <span tabIndex={0} className={labelClassName}>{freshness.displayText}</span>;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent className="text-2xs">{freshness.tooltipText}</TooltipContent>
    </Tooltip>
  );
}
