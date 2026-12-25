import type { ReactNode } from "react";
import { DisclosurePanel } from "@/components/disclosure-panel";
import { buildFaqJsonLd, type FaqItem } from "@/lib/faq";
import { safeJsonLd } from "@/lib/json-ld";
import { JsonLdScript } from "@/components/json-ld-script";

interface FaqSectionProps {
  items: readonly FaqItem[];
  title?: string;
  includeJsonLd?: boolean;
  renderAnswer?: (answer: string) => ReactNode;
  /**
   * Folds the whole block behind one native disclosure whose summary carries
   * the title and question count. The answers stay in the server HTML, so the
   * content and its FAQPage JSON-LD remain crawlable.
   */
  collapsed?: boolean;
}

export function FaqSection({
  items,
  title = "Frequently asked questions",
  includeJsonLd = false,
  collapsed = false,
  renderAnswer,
}: FaqSectionProps) {
  const questions = items.map((item) => (
    <DisclosurePanel
      key={item.question}
      variant="outline"
      summary={item.question}
      wrapContent={false}
    >
      <p className="px-4 pb-4 text-sm leading-relaxed text-muted-foreground">
        {renderAnswer ? renderAnswer(item.answer) : item.answer}
      </p>
    </DisclosurePanel>
  ));
  return (
    <>
      {collapsed ? (
        <DisclosurePanel
          variant="plain"
          summaryClassName="flex w-full items-center gap-2 rounded-lg py-1 text-foreground sm:min-h-9"
          chevronClassName="h-4 w-4"
          contentClassName="mt-3 space-y-3"
          summary={
            <>
              <h2 className="text-lg font-semibold">{title}</h2>
              <span className="text-sm tabular-nums text-muted-foreground">{items.length}</span>
            </>
          }
        >
          {questions}
        </DisclosurePanel>
      ) : (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">{title}</h2>
          {questions}
        </section>
      )}
      {includeJsonLd && (
        <JsonLdScript json={safeJsonLd(buildFaqJsonLd(items))} />
      )}
    </>
  );
}
