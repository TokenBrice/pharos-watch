import { JsonLdScript } from "@/components/json-ld-script";
import { safeJsonLd } from "@/lib/json-ld";
import { buildDefinedTermSetJsonLd } from "@/lib/page-metadata";

/**
 * `<script type="application/ld+json">` component for the mechanism hub
 * page. Emits the `DefinedTermSet` document covering every tracked archetype.
 */
export function MechanismJsonLd() {
  return <JsonLdScript json={safeJsonLd(buildDefinedTermSetJsonLd())} />;
}
