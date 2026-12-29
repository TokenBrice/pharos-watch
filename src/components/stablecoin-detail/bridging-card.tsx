"use client";

import Link from "next/link";
import { CircleCheck, CircleDashed } from "lucide-react";
import { pluralize } from "@shared/lib/plural";
import { Badge } from "@/components/ui/badge";
import { ControlRoleTag } from "@/components/stablecoin-detail/control-role-tag";
import { DeploymentRouteGroups } from "@/components/stablecoin-detail/deployment-strip";
import { EvidenceFooter } from "@/components/stablecoin-detail/evidence-footer";
import { EvidenceModule, type EvidenceModuleVariant } from "@/components/stablecoin-detail/evidence-module";
import { ModuleDisclosure } from "@/components/stablecoin-detail/module-disclosure";
import { StationLabel } from "@/components/stablecoin-detail/rail-station";
import { SECTION_SCROLL_MT } from "@/components/stablecoin-detail/section-title-class";
import type { FailureDomainRow, FailureDomainShareSummary, FailureDomainsView } from "@/lib/failure-domains";
import type { ControlComponentRoles, ControlStripComponent } from "@/lib/pillar-evidence-strips";
import { SEVERITY_TONE_CLASS } from "@/lib/severity-tone";
import {
  bindBridgeRouteControlComponents,
  type BridgeRouteClientRow,
  type BridgeRouteRiskClientSummary,
} from "@/lib/stablecoin-detail-bridge-client";
import { cn } from "@/lib/utils";
import { CONTROL_COMPONENT_ROLE_LABELS, type ControlComponentRole } from "@shared/lib/classification";
import {
  formatPreciseShare,
  describeDomainShare,
  modeledNote,
  resolveBridgingDeploymentsForm,
  resolveBridgeRoles,
  resolveBridgingHeader,
  resolveUncelledLimiting,
  buildBridgingDeploymentsVerdict,
  buildTierDisagreementNote,
  buildListedRoutes,
  buildLegendTotals,
} from "./bridging-model";

const ROLE_ORDER: readonly ControlComponentRole[] = ["limiting", "eligible", "diagnostic", "excluded"];

const CHIP_CLASS = "border-border/60 bg-muted/30 text-2xs font-medium text-muted-foreground";

export interface BridgingDeploymentsModuleProps {
  /** Static projection (`coin.bridgeRouteRiskSummary`); null when the coin has no bridge review. */
  summary: BridgeRouteRiskClientSummary | null | undefined;
  /** `buildFailureDomainsView(card)`: deduped domains with the route spans they cover. */
  failureDomains: FailureDomainsView | null | undefined;
  /**
   * `card.breakdowns.control.components`; joins each route to its bridge
   * component (`bindBridgeRouteControlComponents`). Defaults to the
   * `controlRoles` components, which carry the same keys.
   */
  controlComponents?: readonly { key: string; kind: string }[] | null;
  /** `resolveControlComponentRoles(card)`: the only source of limiting / diagnostic roles. */
  controlRoles?: ControlComponentRoles | null;
  variant: EvidenceModuleVariant;
  stripForm?: boolean;
}

function DomainShare({ share }: { share: FailureDomainShareSummary }) {
  const caption = describeDomainShare(share);
  if (caption === null) return <span className="text-muted-foreground">Share unquantified</span>;
  return (
    <span className="text-muted-foreground">
      <span className="font-mono tabular-nums">{caption.label}</span>
      {caption.note ? ` · ${caption.note}` : null}
    </span>
  );
}

function ScoringBreakdown({
  components,
  minimum,
  routeByComponentKey,
}: {
  components: readonly ControlStripComponent[];
  minimum: number | null;
  routeByComponentKey: ReadonlyMap<string, BridgeRouteClientRow>;
}) {
  const groups = ROLE_ORDER.flatMap((role) => {
    const members = components.filter((component) => component.role === role);
    if (members.length === 0) return [];
    const scores = members.flatMap((member) => (member.score === null ? [] : [Math.round(member.score)]));
    const low = scores.length > 0 ? Math.min(...scores) : null;
    const high = scores.length > 0 ? Math.max(...scores) : null;
    // A component bound to a route counts as a route; the engine's fallbacks are bridge controls.
    const unit = members.every((member) => routeByComponentKey.has(member.key)) ? "route" : "bridge control";
    return [{
      role,
      count: members.length,
      unit,
      range: low === null ? "–" : low === high ? String(low) : `${low}–${high}`,
      names: [...new Set(members.map((member) => routeByComponentKey.get(member.key)?.chainLabel ?? member.label))].join(", "),
    }];
  });

  return (
    <ModuleDisclosure label="Scoring breakdown">
      <div className="mt-2 space-y-3 pb-1 text-xs">
        {minimum !== null ? (
          <p className="text-muted-foreground">
            Control minimum <span className="font-mono tabular-nums text-foreground">{Math.round(minimum)}</span>, before
            adjustments.
          </p>
        ) : null}
        <ul aria-label="Bridge components by role" className="space-y-2.5">
          {groups.map((group) => (
            <li key={group.role} className="space-y-0.5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 font-medium text-foreground">{CONTROL_COMPONENT_ROLE_LABELS[group.role]}</span>
                <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                  {pluralize(group.count, group.unit)} · {group.range}
                </span>
              </div>
              <p className="leading-snug text-muted-foreground">{group.names}</p>
            </li>
          ))}
        </ul>
      </div>
    </ModuleDisclosure>
  );
}

function DomainMemberList({ row }: { row: FailureDomainRow }) {
  return (
    <ul aria-label={`${row.label} members`} className="mt-1 space-y-1.5 border-l border-border/60 pl-3">
      {row.members.map((member) => {
        const note = `${member.reason ?? ""}${modeledNote(member.exposureShare, member.modeledExposureShare)}`.trim();
        return (
          <li key={member.key} data-domain-member="" className="space-y-0.5 text-2xs">
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 text-foreground">
                {member.label}
                <span className="sr-only">: </span>
              </span>
              <span className="flex shrink-0 items-baseline gap-2 text-muted-foreground">
                {member.adjustmentPoints !== null && member.adjustmentPoints > 0 ? (
                  <span className="font-mono tabular-nums text-foreground">−{member.adjustmentPoints.toFixed(1)} pts</span>
                ) : null}
                {member.exposureShare === null ? (
                  <span>share unquantified</span>
                ) : (
                  <span className="font-mono tabular-nums">{formatPreciseShare(member.exposureShare)}</span>
                )}
                <span className="sr-only">. </span>
              </span>
            </div>
            {note ? <p className="leading-snug text-muted-foreground">{note}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * One entry per domain. A domain the engine traced through several entries
 * lists every member with its own share and reason, so a partly quantified
 * domain never hides the shares that are known.
 */
function DomainList({
  view,
  protocolEntityByKey,
}: {
  view: FailureDomainsView;
  protocolEntityByKey?: Readonly<Record<string, string>>;
}) {
  return (
    <div className="space-y-3">
      <ul aria-label="Shared failure domains" className="space-y-2.5">
        {view.rows.map((row) => {
          const lone = row.members.length === 1 ? row.members[0] : undefined;
          const rowModeled = row.share.status === "quantified"
            ? modeledNote(row.share.exposureShare, row.share.modeledExposureShare)
            : "";
          const rowNote = `${lone?.reason ?? ""}${rowModeled}`.trim();
          const resolvedEntityIds = [
            ...new Set(
              row.span.protocolKeys
                .map((protocolKey) => protocolEntityByKey?.[protocolKey])
                .filter((id): id is string => Boolean(id)),
            ),
          ];
          const domainEntityId = resolvedEntityIds.length === 1 ? resolvedEntityIds[0] : null;
          return (
            <li key={row.key} className="space-y-0.5">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <span className="min-w-0 font-medium text-foreground">
                  {domainEntityId ? (
                    <Link
                      href={`/entities/${domainEntityId}/`}
                      prefetch={false}
                      className="pharos-focus-ring rounded-sm underline decoration-border/80 underline-offset-4 hover:text-brand-accent-text hover:decoration-current"
                    >
                      {row.label}
                    </Link>
                  ) : (
                    row.label
                  )}
                  {row.members.length > 1 ? (
                    <span className="ml-1 font-mono tabular-nums text-muted-foreground">×{row.members.length}</span>
                  ) : null}
                  <span className="sr-only">: </span>
                </span>
                <span className="flex shrink-0 items-baseline gap-2">
                  {row.adjustmentPoints > 0 ? (
                    <span className="font-mono tabular-nums text-foreground">−{row.adjustmentPoints.toFixed(1)} pts</span>
                  ) : null}
                  <DomainShare share={row.share} />
                  <span className="sr-only">. </span>
                </span>
              </div>
              {rowNote ? <p className="text-2xs leading-snug text-muted-foreground">{rowNote}</p> : null}
              {lone ? null : <DomainMemberList row={row} />}
            </li>
          );
        })}
      </ul>
      {view.totalAdjustmentPoints > 0 ? (
        <p className="text-2xs leading-snug text-muted-foreground">
          Shared failure domains cost this asset{" "}
          <span className="font-mono font-semibold tabular-nums text-foreground">
            {view.totalAdjustmentPoints.toFixed(1)}
          </span>{" "}
          points of its Safety Score.
        </p>
      ) : null}
    </div>
  );
}

/**
 * Control-board tile "Bridging & deployments" (plan §5): the reviewed bridge
 * routes and the shared failure domains behind them, merged into one module.
 *
 * - Header: the bridge score pill with the limiting tag when a bridge
 *   component sits at the eligible Control minimum (USTB's unverified bridge
 *   controls at 45); otherwise one neutral route-mix chip, short enough never
 *   to truncate in a tile header and the same label as the index chip. A
 *   diagnostic role (USDe's 31 OFT routes) is tagged on its route group and
 *   the Control strip, not the header. Chip, verdict and groups count the
 *   same routes.
 * - Visual: `DeploymentRouteGroups`, one group per route type in published
 *   policy order with its count and chain chips (eight, then "+N more"), home
 *   chain marked. A limiting route's chip is outlined, a diagnostic one
 *   dashed; a limiting component no route carries (unverified bridge
 *   controls) is stated once above the groups. Group counts cover the whole
 *   inventory. Per-chain supply is unpublished, so nothing is sized by it.
 *   Failure domains, with their shares, live in their own fold; an
 *   unquantified share reads "share unquantified", never a percent, and a
 *   partly quantified one reads as a lower bound with its unquantified
 *   member count ("≥21% · 1 unquantified").
 * - A single-chain / native coin, a lone route, or failure domains without a
 *   bridge review degrade to strip form: no one-route list.
 * - Disclosures in fixed order: Scoring breakdown → Shared failure domains
 *   (`#failure-domains`, on the fold itself) → Review notes & sources, which
 *   also states an authored tier the route list disagrees with.
 */
export function BridgingDeploymentsModule({
  summary,
  failureDomains,
  controlComponents,
  controlRoles,
  variant,
  stripForm = false,
}: BridgingDeploymentsModuleProps) {
  const form = resolveBridgingDeploymentsForm(summary, failureDomains);
  const header = resolveBridgingHeader(summary, failureDomains, controlRoles);
  const verdict = buildBridgingDeploymentsVerdict(summary, failureDomains, controlRoles);
  if (form === null) return null;

  const roleComponents = controlRoles?.components ?? [];
  // Role components carry the same `key` / `kind` pair, so they bind routes when the raw list is not passed.
  const boundRoutes = summary ? bindBridgeRouteControlComponents(summary, controlComponents ?? roleComponents) : [];
  const roleByKey = new Map(roleComponents.map((component) => [component.key, component.role]));
  const listedRoutes = summary && form === "tile" ? buildListedRoutes(boundRoutes, summary.homeChainId, roleByKey) : [];
  const domainView = failureDomains && failureDomains.rows.length > 0 ? failureDomains : null;

  const bridgeComponents = roleComponents.filter((component) => component.kind === "bridge");
  const routeByComponentKey = new Map(
    boundRoutes.flatMap((route) => (route.controlComponentKey ? [[route.controlComponentKey, route] as const] : [])),
  );

  const routesTruncated = form === "tile" ? (summary?.routesTruncated ?? 0) : 0;
  const uncelledLimiting = resolveUncelledLimiting(
    resolveBridgeRoles(controlRoles).limiting,
    routeByComponentKey,
    routesTruncated,
  );
  // Group counts come from the full inventory, so a capped list needs no caveat of its own.
  const caveats = uncelledLimiting.caveat ? [uncelledLimiting.caveat] : [];

  const pointCost = domainView?.totalAdjustmentPoints ?? 0;
  const tierNote = summary ? buildTierDisagreementNote(summary) : null;
  const notes = [tierNote, summary?.summary || null].filter((note): note is string => note !== null);

  const chips = [
    summary ? (
      <Badge key="confidence" variant="outline" className={CHIP_CLASS}>
        {summary.confidence === "verified" ? <CircleCheck aria-hidden /> : <CircleDashed aria-hidden />}
        Confidence: {summary.confidenceLabel}
      </Badge>
    ) : null,
    // The Safety Score card's label and sign for the same deduction.
    pointCost > 0 ? (
      <Badge
        key="cost"
        variant="outline"
        className={CHIP_CLASS}
        title="Deployments sharing a chain or bridge that can fail together"
      >
        Shared exposure −{pointCost.toFixed(1)} pts
      </Badge>
    ) : null,
  ].filter((node) => node !== null);

  const headerRight = header === null
    ? undefined
    : header.kind === "limiting"
      ? (
        // The pill names its score, as every module header pill does; the
        // first chip is what a folded phone header shows.
        <>
          <Badge
            variant="outline"
            title={`Bridge component of the Control pillar: ${header.score} of 100, the Control minimum before adjustments.`}
            className={cn("px-2 py-0.5 text-sm", header.toneClass)}
          >
            Bridge score <span className="pharos-numeric">{header.score}</span>
          </Badge>
          <ControlRoleTag role="limiting" />
        </>
      )
      : (
        <Badge variant="outline" className={cn("text-2xs font-medium", SEVERITY_TONE_CLASS.neutral.pill)}>
          {header.label}
        </Badge>
      );

  return (
    <EvidenceModule
      id="bridging"
      title="Bridging & deployments"
      variant={variant}
      stripForm={stripForm || form === "strip"}
      // Fills its grid cell, so tiles sharing a board row end level.
      className={form === "tile" && !stripForm ? "h-full" : undefined}
      headerRight={headerRight}
      visual={listedRoutes.length > 1 && summary ? (
        <DeploymentRouteGroups
          routes={listedRoutes}
          ariaLabel="Bridge routes by type"
          totals={buildLegendTotals(summary)}
          caveats={caveats}
          bandLimiting={uncelledLimiting.bandCaption ?? undefined}
        />
      ) : undefined}
      visualFold={`Routes by type (${summary?.routeCount ?? listedRoutes.length})`}
      verdict={verdict}
      chipRow={chips.length > 0 ? chips : undefined}
      folds={
        <>
          {bridgeComponents.length > 0 ? (
            <ScoringBreakdown
              components={bridgeComponents}
              minimum={controlRoles?.minimum ?? null}
              routeByComponentKey={routeByComponentKey}
            />
          ) : null}
          {domainView ? (
            <ModuleDisclosure
              id="failure-domains"
              className={SECTION_SCROLL_MT}
              label="Shared failure domains"
              count={domainView.rows.length}
            >
              <div className="mt-2 pb-1">
                <DomainList view={domainView} protocolEntityByKey={summary?.protocolEntityByKey} />
              </div>
            </ModuleDisclosure>
          ) : null}
        </>
      }
      footer={(
        <EvidenceFooter
          notes={notes.length > 0 ? notes.map((note) => <p key={note} className="whitespace-pre-line">{note}</p>) : undefined}
          notesCount={notes.length > 0 ? notes.length : undefined}
          sources={summary?.sources.map((source) => ({ label: source.label, url: source.url }))}
          reviewed={summary?.reviewedAt || undefined}
        />
      )}
    >
      {summary?.protocolEntities && summary.protocolEntities.length > 0 ? (
        <div className="space-y-1.5">
          <StationLabel>Bridge protocols</StationLabel>
          <ul aria-label="Bridge protocols" className="flex flex-wrap items-center gap-1.5">
            {summary.protocolEntities.map((protocol) => (
              <li key={protocol.entityId}>
                <Link
                  href={`/entities/${protocol.entityId}/`}
                  prefetch={false}
                  className="pharos-focus-ring inline-flex min-h-8 max-w-full items-center rounded-md border border-border/60 px-2 py-1 text-xs font-medium leading-snug text-foreground underline decoration-border/80 underline-offset-4 transition-colors hover:border-foreground/25 hover:text-brand-accent-text hover:decoration-current"
                >
                  {protocol.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </EvidenceModule>
  );
}
