import Link from "next/link";
import { Term } from "@/components/term";
import type { CoinMentionPart } from "@/lib/coin-mentions";

/**
 * Renders `parseCoinMentionText()` parts: glossary terms as `Term`, first coin
 * mentions as profile links. Parse in the page body (not here) so one shared
 * `seen` set walks the text in reading order.
 */
export function CoinMentionText({ parts }: { parts: readonly CoinMentionPart[] }) {
  return (
    <>
      {parts.map((part, index) => {
        if (part.type === "term") {
          return (
            <Term key={`term-${index}`} slug={part.slug}>
              {part.label}
            </Term>
          );
        }
        if (part.type === "coin") {
          return (
            <Link key={`coin-${part.coin.id}`} href={part.coin.href} title={part.coin.name} prefetch={false} className="pharos-prose-link">
              {part.text}
            </Link>
          );
        }
        return part.text;
      })}
    </>
  );
}
