import Link from "next/link";
import { getPegHealthPreview } from "@/lib/hub-static-snapshots";
import { depegDirectionLabel } from "@/lib/depeg-event-display";
import { hasUnverifiedDepegPeak } from "@/lib/depeg-event-config";
import { formatDeviationBps, formatIsoDate } from "@shared/lib/format";
import { API_PATHS } from "@shared/lib/api-endpoints/paths";
import { API_ORIGIN } from "@shared/lib/runtime-origins";
import { AlertsHeaderLink } from "@/components/alerts-header-link";
import { FaqSection } from "@/components/faq-section";
import { JsonLdScript } from "@/components/json-ld-script";
import { ShareButton } from "@/components/share-button";
import { DepegEventArchivePreview } from "@/app/depeg/depeg-event-archive";
import { DepegContentLoadingState } from "@/app/depeg/loading-state";
import { createClientFeaturePage } from "@/lib/client-feature-page";
import { buildPublicDatasetMirrorJsonLd } from "@/lib/analytics-dataset-json-ld";
import { safeJsonLd } from "@/lib/json-ld";
import type { FaqItem } from "@/lib/faq";
import { DEPEG_THRESHOLD_BPS, DEPEG_THRESHOLD_BPS_NON_USD } from "@shared/lib/depeg-config";
import {
  DEPEG_LONG_RUNNING_AGE_DAYS,
  DEPEG_PENDING_MIN_AGE_SEC,
  DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC,
  DEPEG_REESCALATION_WINDOW_DAYS,
} from "@shared/lib/depeg-operational-config";
import { isDisputedAuditVerdict } from "@shared/lib/depeg-audit";
import { CRON_INTERVALS } from "@shared/lib/cron-jobs";
import { DEWS_SIGNAL_WEIGHTS } from "@shared/lib/dews-config";
import {
  DEPEG_DEWS_METHODOLOGY_CHANGELOG_PATH,
  DEPEG_DEWS_METHODOLOGY_VERSION_LABEL,
} from "@shared/lib/methodology-versions/depeg-dews.generated";
import { HEADLINE_STABLECOIN_COUNT } from "@/lib/universe-vocabulary";
import { DEPEG_EVENT_ENTRIES } from "@/lib/depeg-event-page-data";

const RECORDED_DEPEG_EVENT_COUNT = DEPEG_EVENT_ENTRIES
  .filter((event) => !isDisputedAuditVerdict(event.provenance?.auditVerdict)).length;

const depegDescription = `Track stablecoin depegs across ${HEADLINE_STABLECOIN_COUNT} coins: live peg deviations, early warnings, active incidents, recovery forecasts and ${RECORDED_DEPEG_EVENT_COUNT} recorded depeg events.`;

const FAQ_ITEMS = [
  {
    question: "What is the DEWS score?",
    answer:
      `DEWS (Depeg Early Warning System) is a per-coin stress score from 0 to 100, computed every ${CRON_INTERVALS["compute-dews"] / 60} minutes from ${Object.keys(DEWS_SIGNAL_WEIGHTS).length} sub-signals: supply velocity, pool balance drift, liquidity erosion, price confidence, cross-source divergence, blacklist activity, mint/burn flow, and yield anomaly. It is designed to surface pre-price and live-market stress signals, with scores amplified by up to 30% during periods of broader ecosystem instability (low PSI), plus a bounded same-peg contagion multiplier from current WARNING/DANGER peers (currently 1.08/1.15, capped at 1.2).`,
  },
  {
    question: "How is the peg score calculated?",
    answer:
      "The peg score (0–100) combines two equally weighted components: peg percentage (the share of tracked history spent at peg) and severity score (100 minus per-event penalties based on peak deviation magnitude, duration, and recency). An active depeg penalty of up to 50 points and a spread penalty of up to 15 points are subtracted. The score returns null for coins with fewer than 7 days of tracking history.",
  },
  {
    question: "What counts as a depeg event on Pharos?",
    answer:
      `A depeg event is triggered when a stablecoin's price deviates from its peg by more than ${DEPEG_THRESHOLD_BPS / 100}% (${DEPEG_THRESHOLD_BPS} bps) for USD-pegged coins, or ${DEPEG_THRESHOLD_BPS_NON_USD / 100}% (${DEPEG_THRESHOLD_BPS_NON_USD} bps) for non-USD pegs. Every new event is pending at first: the deviation must hold for at least ${DEPEG_PENDING_MIN_AGE_SEC / 60} minutes and be backed by a trusted or multi-source primary price, or by same-direction secondary evidence, before it is confirmed. Opposite-direction evidence never counts as confirmation and can reject a pending event. Open incidents older than ${DEPEG_LONG_RUNNING_AGE_DAYS} days stay in the full active count but are split out as long-running unless two trusted primary or native observations at least ${DEPEG_REESCALATION_CONFIRM_MIN_AGE_SEC / 60} minutes apart confirm a fresh re-escalation, which promotes them back into Recent for ${DEPEG_REESCALATION_WINDOW_DAYS} days.`,
  },
] as const satisfies readonly FaqItem[];

function buildPegHealthPreview() {
  const monitored = getPegHealthPreview();
  const events = DEPEG_EVENT_ENTRIES.filter((event) =>
    !isDisputedAuditVerdict(event.provenance?.auditVerdict) && !hasUnverifiedDepegPeak(event)
    && (event.confirmationSources || event.provenance?.auditVerdict === "confirmed")
    && Number.isFinite(event.startedAt) && Number.isFinite(event.peakDeviationBps));
  const recent = events.slice(0, 3);
  if (!monitored && !recent.length) return null;
  return (
    <section aria-labelledby="peg-preview" className="pharos-card-shell space-y-3 p-4 text-sm">
      <h2 id="peg-preview" className="pharos-section-title">Peg monitoring and confirmed depegs</h2>
      {monitored && (
        <>
          <p className="pharos-meta">
            Top {monitored.rows.length} of {monitored.count} tracked pegged coins by observed supply as of{" "}
            <time>{monitored.date}</time>. DEWS bands measure stress and can change before a price breaks its peg.
          </p>
          <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {monitored.rows.map(({ coin, href, dews }) => (
              <li key={coin.id}>
                <Link href={href} prefetch={false} className="pharos-prose-link">{coin.symbol}</Link>{" "}
                {dews ? <>{dews.label}<time className="pharos-meta block">{dews.date}</time></> : "DEWS unavailable"}
              </li>
            ))}
          </ul>
        </>
      )}
      {events.length > 0 && (
        <>
          <p className="pharos-meta">Showing the latest {recent.length} of {events.length} confirmed archive events with recorded peak deviations, by start date</p>
          <ul className="grid gap-2 sm:grid-cols-3">
            {recent.map((event) => (
              <li key={event.slug}>
                <time className="pharos-meta block">{formatIsoDate(event.startedAt)}</time>
                <Link href={`/depeg/${event.slug}/`} prefetch={false} className="pharos-prose-link">
                  {event.symbol} · {formatDeviationBps(event.peakDeviationBps)} {depegDirectionLabel(event.direction, event.peakBasis)}
                  {event.peakBasis === "peer-relative" && " (lower confidence)"}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const DEPEG_STAGE_CLASS = "min-h-[68rem] space-y-6";
const preview = buildPegHealthPreview();
const route = createClientFeaturePage({
  path: "/depeg/",
  metadata: {
    title: "Live Stablecoin Depeg Tracker & Alerts",
    description: depegDescription,
  },
  loadClient: () => import("./client").then((m) => ({ default: m.DepegClient })),
  clientProps: { preview, stageClassName: DEPEG_STAGE_CLASS },
  loading: <div className={DEPEG_STAGE_CLASS}>{preview ?? <DepegContentLoadingState />}</div>,
  shell: {
    breadcrumbName: "Depeg Tracker",
    title: "Depeg Tracker",
    methodology: {
      version: DEPEG_DEWS_METHODOLOGY_VERSION_LABEL,
      changelogPath: DEPEG_DEWS_METHODOLOGY_CHANGELOG_PATH,
      docsPath: "/docs/depeg-detection/",
    },
    header: "instrument",
    headerActions: (
      <>
        <AlertsHeaderLink
          href="/pharoswatchbot/#bot"
          description="Get instant Telegram alerts for depeg events and DEWS threat level changes"
        />
        <ShareButton depegBriefingUrl={`${API_ORIGIN}${API_PATHS.ogDepegBriefing()}`} />
      </>
    ),
    preface: (
      <JsonLdScript json={safeJsonLd(buildPublicDatasetMirrorJsonLd("depeg-history"))} />
    ),
    leadParagraphs: [
      "Live stablecoin depegs, pending confirmations, and early stress warnings, with recovery forecasts.",
    ],
  },
  afterClient: (
    <>
      <DepegEventArchivePreview />
      <FaqSection items={FAQ_ITEMS} includeJsonLd />
    </>
  ),
});

export const metadata = route.metadata;
export default route.Page;
