import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import { cn } from "@/lib/utils";

export type CalloutTone = "danger" | "caution" | "info" | "neutral";

/** The one flat notice callout: hairline border, severity tint, leading icon, title, scope pills and kicker, then the body. */
export function NoticeCallout({
  tone,
  Icon,
  title,
  scope,
  kicker,
  className,
  children,
}: {
  tone: CalloutTone;
  Icon: LucideIcon;
  title?: string;
  scope?: ReactNode;
  kicker?: string | null;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex items-start gap-3 rounded-lg border px-4 py-3", SEVERITY_TONE_CLASS[tone].banner, className)}>
      <Icon aria-hidden="true" className={cn("mt-0.5 h-4 w-4 shrink-0", SEVERITY_TONE_CLASS[tone].text)} />
      <div className="min-w-0 flex-1">
        {title || scope || kicker ? (
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            {title ? (
              <span className={cn("text-sm font-semibold", tone === "danger" ? SEVERITY_TONE_CLASS.danger.text : "text-foreground")}>{title}</span>
            ) : null}
            {scope}
            {kicker ? <span className={cn("basis-full text-2xs font-medium sm:basis-auto", SEVERITY_TONE_CLASS[tone].text)}>{kicker}</span> : null}
          </p>
        ) : null}
        {children}
      </div>
    </div>
  );
}
