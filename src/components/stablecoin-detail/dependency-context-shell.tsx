import type { ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { IntentLink } from "@/components/intent-link";
import { StablecoinModuleTitle } from "@/components/stablecoin-detail/module-title";
import {
  DETAIL_MODULE_BODY_CLASS,
  DETAIL_MODULE_HEADER_CLASS,
  DETAIL_MODULE_SHELL_CLASS,
  DETAIL_MODULE_TITLE_CLASS,
} from "@/components/stablecoin-detail/section-title-class";

/** The exported variant links and the live lists share a single module frame. */
export function DependencyContextShell({ stablecoinId, children }: { stablecoinId: string; children: ReactNode }) {
  return (
    <section className={DETAIL_MODULE_SHELL_CLASS}>
      <div className={DETAIL_MODULE_HEADER_CLASS}>
        <StablecoinModuleTitle className={DETAIL_MODULE_TITLE_CLASS}>Dependency context</StablecoinModuleTitle>
        <IntentLink
          href={`/dependency-map/?focus=${encodeURIComponent(stablecoinId)}`}
          className="pharos-focus-ring inline-flex min-h-11 items-center gap-1 rounded-sm text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          Open in Dependency Map
          <ArrowRight className="h-3 w-3" aria-hidden="true" />
        </IntentLink>
      </div>
      <div className={`${DETAIL_MODULE_BODY_CLASS} space-y-5`}>{children}</div>
    </section>
  );
}
