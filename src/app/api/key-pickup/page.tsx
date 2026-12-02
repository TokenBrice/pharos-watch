import { FeaturePageShell } from "@/components/feature-page-shell";
import { buildPageMetadata } from "@/lib/page-metadata";
import { API_KEY_PICKUP_PATH } from "@shared/lib/public-api-contract";
import { KeyPickupClient } from "./key-pickup-client";

const title = "API key pickup";
const description = "Enter the pickup code from your Pharos API email.";

export const metadata = buildPageMetadata({
  title,
  description,
  canonical: API_KEY_PICKUP_PATH,
  robots: { index: false, follow: false },
});

export default function ApiKeyPickupPage() {
  return (
    <FeaturePageShell
      breadcrumbName={title}
      path={API_KEY_PICKUP_PATH}
      title={title}
      variant="longform"
      containerClassName="max-w-xl"
      leadParagraphs={[description]}
    >
      <KeyPickupClient />
    </FeaturePageShell>
  );
}
