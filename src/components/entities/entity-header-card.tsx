import Link from "next/link";
import {
  Building2,
  Cpu,
  ExternalLink,
  FileCheck,
  Landmark,
  Network,
  Radio,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import type { ClientEntitySummary } from "@shared/types/entities";
import {
  ENTITY_KIND_LABELS,
  ENTITY_ROLE_LABELS,
  REGULATORY_PERIMETER_LABELS,
  formatJurisdictionLabel,
} from "@/lib/entities/labels";
import type { EntityHubData } from "@/lib/entities/hub-model";
import { EntityHubKpis } from "./entity-hub-kpis";

function EntityKindIcon({ entity }: { entity: ClientEntitySummary }) {
  const iconClass = "h-3.5 w-3.5 text-muted-foreground";
  if (entity.kind === "sovereign-issuer") {
    return <Landmark className={iconClass} aria-hidden="true" />;
  }
  if (entity.kind === "protocol-network") {
    if (entity.roles.includes("oracle-network")) {
      return <Radio className={iconClass} aria-hidden="true" />;
    }
    if (entity.roles.includes("bridge-rail")) {
      return <Network className={iconClass} aria-hidden="true" />;
    }
    return <Cpu className={iconClass} aria-hidden="true" />;
  }
  if (
    entity.regulatoryPerimeter === "audit-or-attestation-firm" ||
    (entity.roles.includes("attestor") && entity.roles.length === 1)
  ) {
    return <FileCheck className={iconClass} aria-hidden="true" />;
  }
  if (entity.roles.includes("bank")) {
    return <Landmark className={iconClass} aria-hidden="true" />;
  }
  if (entity.roles.includes("custodian") || entity.roles.includes("subcustodian")) {
    return <ShieldCheck className={iconClass} aria-hidden="true" />;
  }
  return <Building2 className={iconClass} aria-hidden="true" />;
}

export function EntityHeaderCard({ data }: { data: EntityHubData }) {
  const { entity, corporateGroup, groupMembers, notToBeConfusedWith } = data;
  const perimeterLabel = REGULATORY_PERIMETER_LABELS[entity.regulatoryPerimeter];
  const jurisdictionLabel = formatJurisdictionLabel(entity.jurisdiction);

  const showCanonicalLegalName = entity.legalName !== entity.displayName;
  const showDirectSupply = data.activeDirectCoinCount > 0;
  const showDirectCustody =
    data.activeDirectCoinCount > 0 &&
    entity.kind !== "protocol-network" &&
    (data.activeDirectCustodianCoinCount > 0 ||
      entity.roles.includes("custodian") ||
      entity.roles.includes("subcustodian"));

  const isCompactHub =
    data.activeDirectCoinCount <= 1 &&
    data.sharedOracleFeedCount === 0 &&
    data.totalBorrowMarketRecordCount === 0 &&
    data.indirectCoinCount === 0;

  return (
    <section
      aria-label="Entity identity and regulatory perimeter"
      className="pharos-card-shell space-y-4 p-5 sm:p-6"
    >
      <div className="space-y-4">
        <div className="min-w-0 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs font-medium text-foreground">
              <EntityKindIcon entity={entity} />
              {ENTITY_KIND_LABELS[entity.kind]}
            </span>
            <span
              data-regulatory-perimeter={entity.regulatoryPerimeter}
              className="inline-flex items-center rounded-full border border-border/60 bg-muted/40 px-2.5 py-0.5 text-2xs font-medium text-foreground"
            >
              {perimeterLabel}
            </span>
            <span className="pharos-numeric inline-flex items-center rounded-full border border-border/60 bg-background px-2.5 py-0.5 text-2xs font-medium text-muted-foreground">
              {jurisdictionLabel}
            </span>
          </div>

          {showCanonicalLegalName ? (
            <div>
              <p className="pharos-label">Canonical legal name</p>
              <p className="mt-0.5 text-base font-semibold text-foreground">{entity.legalName}</p>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
            {entity.lei ? (
              <span>
                LEI: <span className="pharos-numeric font-medium text-foreground">{entity.lei}</span>
              </span>
            ) : null}
            {entity.website ? (
              <a
                href={entity.website}
                target="_blank"
                rel="noopener noreferrer"
                className="pharos-focus-ring inline-flex min-h-8 items-center gap-1 rounded-sm py-1 font-medium text-brand-accent-text underline-offset-4 hover:underline"
              >
                <span>Official site</span>
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5" aria-label="Entity roles">
            <span className="pharos-label mr-1">Roles</span>
            {entity.roles.map((role) => (
              <span
                key={role}
                className="rounded-sm border border-border/60 bg-muted/30 px-2 py-0.5 text-2xs font-medium text-foreground"
              >
                {ENTITY_ROLE_LABELS[role]}
              </span>
            ))}
          </div>
        </div>

        {isCompactHub ? (
          <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2 border-t border-border/50 pt-3">
            <div className="flex items-baseline gap-2">
              <dt className="pharos-label">Active direct coins</dt>
              <dd className="pharos-numeric text-sm font-semibold text-foreground">
                {data.activeDirectCoinCount}
                {data.totalDirectCoinCount > data.activeDirectCoinCount ? (
                  <span className="pharos-meta ml-1 font-normal">
                    / {data.totalDirectCoinCount} total
                  </span>
                ) : null}
              </dd>
            </div>
            {showDirectCustody ? (
              <div className="flex items-baseline gap-2">
                <dt className="pharos-label">Direct custody</dt>
                <dd className="pharos-numeric text-sm font-semibold text-foreground">
                  {data.activeDirectCustodianCoinCount}
                </dd>
              </div>
            ) : null}
            {showDirectSupply ? (
              <EntityHubKpis coinIds={data.activeDirectCoinIds} variant="inline" />
            ) : null}
          </dl>
        ) : (
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            <div className="pharos-inset px-3 py-2.5">
              <dt className="pharos-label">Active direct coins</dt>
              <dd className="pharos-numeric mt-1 text-xl font-semibold text-foreground">
                {data.activeDirectCoinCount}
                {data.totalDirectCoinCount > data.activeDirectCoinCount ? (
                  <span className="pharos-meta ml-1.5 text-xs font-normal">
                    / {data.totalDirectCoinCount} total
                  </span>
                ) : null}
              </dd>
            </div>

            {showDirectSupply ? (
              <EntityHubKpis coinIds={data.activeDirectCoinIds} variant="card" />
            ) : null}

            {showDirectCustody ? (
              <div className="pharos-inset px-3 py-2.5">
                <dt className="pharos-label">Direct custody</dt>
                <dd className="pharos-numeric mt-1 text-xl font-semibold text-foreground">
                  {data.activeDirectCustodianCoinCount}
                </dd>
              </div>
            ) : null}

            {data.sharedOracleFeedCount > 0 ? (
              <div className="pharos-inset px-3 py-2.5">
                <dt className="pharos-label">Shared oracle feeds</dt>
                <dd className="pharos-numeric mt-1 text-xl font-semibold text-foreground">
                  {data.sharedOracleFeedCount}
                </dd>
              </div>
            ) : null}

            {data.totalBorrowMarketRecordCount > 0 ? (
              <div className="pharos-inset px-3 py-2.5">
                <dt className="pharos-label">Borrow-market records</dt>
                <dd className="pharos-numeric mt-1 text-xl font-semibold text-foreground">
                  {data.totalBorrowMarketRecordCount}
                </dd>
                <p className="pharos-meta mt-0.5">Informational · non-scoring</p>
              </div>
            ) : null}

            {data.indirectCoinCount > 0 ? (
              <div className="pharos-inset px-3 py-2.5">
                <dt className="pharos-label">Indirect links</dt>
                <dd className="pharos-numeric mt-1 text-xl font-semibold text-foreground">
                  {data.indirectCoinCount}
                </dd>
                <p className="pharos-meta mt-0.5">Look-through / collateral</p>
              </div>
            ) : null}
          </dl>
        )}
      </div>

      {corporateGroup || groupMembers.length > 0 ? (
        <div className="space-y-2.5 rounded-lg border border-border/70 bg-muted/25 p-3.5">
          <div className="flex items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-state-info" aria-hidden="true" />
            <div className="space-y-1">
              <p className="text-xs font-semibold text-foreground">
                {corporateGroup ? (
                  <>
                    Corporate group:{" "}
                    <Link
                      href={`/entities/?group=${encodeURIComponent(corporateGroup.groupId)}&includeEmpty=true`}
                      prefetch={false}
                      className="pharos-focus-ring rounded-sm text-brand-accent-text underline-offset-4 hover:underline"
                    >
                      {corporateGroup.name}
                    </Link>{" "}
                    (ring-fenced legal entity)
                  </>
                ) : (
                  "Ring-fenced sibling legal entities"
                )}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {corporateGroup
                  ? corporateGroup.ringFencingNote
                  : "Separate legal entity & regulatory perimeter. Exposures are never merged across distinct legal entities."}
              </p>
            </div>
          </div>

          {groupMembers.length > 0 ? (
            <div className="space-y-1.5">
              <p className="pharos-meta">
                Separate legal entity &amp; regulatory perimeter ({groupMembers.length}{" "}
                {groupMembers.length === 1 ? "group sibling" : "group siblings"}):
              </p>
              <ul className="flex flex-wrap gap-2">
                {groupMembers.map((sibling) => (
                  <li key={sibling.id}>
                    <Link
                      href={sibling.href}
                      prefetch={false}
                      className="pharos-focus-ring pharos-control-pill inline-flex min-h-9 items-center gap-1.5 px-2.5 py-1 text-xs sm:min-h-8"
                      title={`${sibling.legalName} — Separate legal entity & regulatory perimeter`}
                    >
                      <span className="font-medium text-foreground">{sibling.displayName}</span>
                      <span className="pharos-numeric text-2xs text-muted-foreground">
                        {sibling.jurisdiction}
                      </span>
                      <span className="pharos-numeric text-2xs text-muted-foreground">
                        · {sibling.activeDirectCoinCount} active
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {notToBeConfusedWith.length > 0 ? (
        <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/20 p-3.5">
          <p className="text-xs font-semibold text-foreground">Not affiliated with</p>
          <p className="text-xs text-muted-foreground">
            Distinct, unrelated legal entities with similar names. Never merged in custody or corporate-group rollups.
          </p>
          <ul className="flex flex-wrap gap-2">
            {notToBeConfusedWith.map((other) => (
              <li key={other.id}>
                <Link
                  href={other.href}
                  prefetch={false}
                  className="pharos-focus-ring pharos-control-pill inline-flex min-h-9 items-center gap-1.5 px-2.5 py-1 text-xs sm:min-h-8"
                  title={`${other.legalName} — Unrelated legal entity`}
                >
                  <span className="font-medium text-foreground">{other.displayName}</span>
                  <span className="pharos-numeric text-2xs text-muted-foreground">
                    {other.jurisdiction}
                  </span>
                  <span className="pharos-numeric text-2xs text-muted-foreground">
                    · {other.activeDirectCoinCount} active
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
