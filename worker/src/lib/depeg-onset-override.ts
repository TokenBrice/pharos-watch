/**
 * Reviewed public onset for one sealed incident whose detector start was late.
 *
 * `depeg_resolver_incidents.first_started_at` is immutable, so a repaired
 * `depeg_events` row alone would stay masked by the sealed onset. The override
 * applies only once the reviewed D1 repair has moved the first event itself:
 * deploying it early, or restoring D1 to before the repair, changes nothing.
 *
 * Decision: DEC-20261230-10 (#2669). Repair job: `repair-depeg-onset`.
 */
export const REVIEWED_ONSET_REPAIR = {
  decision: "DEC-20261230-10",
  issue: 2669,
  eventId: 91068,
  publicPredictionId: 148,
  stablecoinId: "hyusd-hylo",
  symbol: "HYUSD",
  direction: "below",
  incidentKey: "ddr2:d3554cec13fd2a3603ac9cb323334877",
  sourceFingerprint: "04e817cf0648a82d14b14a4b58ea2dbe2b516700e5627a434ed255dfe62f406a",
  /** 2026-12-29T00:17:54Z, the detector's first observation. */
  detectedStartedAt: 1798503474,
  detectedStartPrice: 0.9882718289310571,
  detectedPeakBps: -821,
  /** 2026-12-12T00:00:00Z, the first hourly reading below the threshold and the low. */
  startedAt: 1797033600,
  startPrice: 0.6715,
  peakBps: -3285,
} as const;

/** `first_started_at` of a `depeg_resolver_incidents` alias, with the reviewed onset applied. */
export function incidentFirstStartedAtSql(incidentAlias: string): string {
  const { incidentKey, eventId, detectedStartedAt, startedAt } = REVIEWED_ONSET_REPAIR;
  return `CASE WHEN ${incidentAlias}.incident_key = '${incidentKey}'
          AND ${incidentAlias}.first_event_id = ${eventId}
          AND ${incidentAlias}.first_started_at = ${detectedStartedAt}
          AND EXISTS (SELECT 1 FROM depeg_events onset_event WHERE onset_event.id = ${eventId} AND onset_event.started_at = ${startedAt})
          THEN ${startedAt} ELSE ${incidentAlias}.first_started_at END`;
}
