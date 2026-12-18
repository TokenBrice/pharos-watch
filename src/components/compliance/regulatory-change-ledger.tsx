import { ACTIVE_STABLECOINS } from "@shared/lib/stablecoins/registry";
import { GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES } from "@shared/lib/genius";
import { MICA_STATUS_BADGE_STYLES } from "@shared/lib/mica";
import { HubCoinCell, RegimeHubTable } from "./regime-hub-sections";

// Server-only. The compact workbench projection omits GENIUS evidence.
export function RegulatoryChangeLedger() {
  const reviews = ACTIVE_STABLECOINS.flatMap((coin) => {
    const { mica, genius } = coin;
    return [
      ...(mica?.reviewedAt ? [{
        coin, regime: "MiCA", date: mica.reviewedAt, status: MICA_STATUS_BADGE_STYLES[mica.status].label,
        negative: false, source: mica.references?.[0],
      }] : []),
      ...(genius?.reviewedAt ? [{
        coin, regime: "GENIUS", date: genius.reviewedAt,
        status: GENIUS_AUTHORIZATION_STATUS_BADGE_STYLES[genius.authorizationStatus].label,
        negative: !!genius.negativeEvidenceReview,
        source: genius.references?.[0] ?? genius.negativeEvidenceReview?.references?.[0] ?? genius.applicabilityBasis?.references?.[0],
      }] : []),
    ];
  }).sort((a, b) => b.date.localeCompare(a.date) || a.coin.id.localeCompare(b.coin.id));
  const recent = reviews.slice(0, 8);
  return (
    <section aria-labelledby="ledger-heading" className="space-y-2">
      <h2 id="ledger-heading" className="text-lg font-semibold tracking-tight">Regulatory Change Ledger</h2>
      <p className="text-sm text-muted-foreground">
        Latest {recent.length} of {reviews.length} dated assessments for active stablecoins. A review may confirm an existing status.
        Negative evidence means the reviewer searched for authorization and found no public record.
      </p>
      <RegimeHubTable tableId="regulatory-change-ledger" caption="Recent regulatory assessments"
        headers={["Reviewed", "Regime", "Stablecoin", "Assessment", "Reference"]}>
        {recent.length === 0 && (
          <tr><td colSpan={5} className="text-muted-foreground">No dated assessments</td></tr>
        )}
        {recent.map(({ coin, regime, date, status, negative, source }) => (
          <tr key={coin.id + regime}>
            <td className="pharos-numeric"><time dateTime={date}>{date}</time></td>
            <td><span className="rounded-sm border px-1.5 py-0.5 text-xs font-medium">{regime}</span></td>
            <HubCoinCell coin={coin} />
            <td>{status}{negative && <small>Negative evidence</small>}</td>
            <td>{source ? <a className="pharos-prose-link" href={source.url} target="_blank" rel="noopener noreferrer">{source.label}</a> : "Not recorded"}</td>
          </tr>
        ))}
      </RegimeHubTable>
    </section>
  );
}
