import type { GeniusAuthorizationStatus, MicaStatus } from "@shared/types/compliance-vocabulary";
import type { EntityKind, EntityRole, RegulatoryPerimeter } from "@shared/types/entities";
import type {
  LoanCollateralClass,
  LoanCollateralExposureKind,
  LoanCollateralMeasurementBasis,
} from "@shared/types/loan-collateral-exposure";

export type CompactComplianceTuple = readonly [MicaStatus | null, GeniusAuthorizationStatus | null];

export type CompactEntityTuple = readonly [
  displayName: string,
  legalName: string,
  kind: EntityKind,
  jurisdiction: string,
  regulatoryPerimeter: RegulatoryPerimeter,
  corporateGroupId: string | null,
  roles: readonly EntityRole[],
];

export type CompactDirectCustodyLink = readonly [
  entityId: string,
  sharePct: number | null,
  wholeBookSingleProvider: 0 | 1,
];

export type CompactOracleFeedTuple = readonly [
  feedKey: string,
  chain: string,
  address: string,
  coinIds: readonly string[],
];

export type CompactLoanCollateralTuple = readonly [
  protocolEntityId: string,
  exposureKind: LoanCollateralExposureKind,
  chain: string,
  measurementBasis: LoanCollateralMeasurementBasis,
  asOf: string,
  collateralClasses: readonly LoanCollateralClass[],
];

export interface PortfolioWorkbenchStaticData {
  complianceByCoinId: Readonly<Record<string, CompactComplianceTuple>>;
  entitiesById: Readonly<Record<string, CompactEntityTuple>>;
  groupsById: Readonly<Record<string, readonly [name: string, ringFencingNote: string]>>;
  directCustodyByCoinId: Readonly<Record<string, readonly CompactDirectCustodyLink[]>>;
  infraByCoinId: Readonly<Record<string, readonly string[]>>;
  sharedOracleFeeds: readonly CompactOracleFeedTuple[];
  loanCollateralByCoinId: Readonly<Record<string, readonly CompactLoanCollateralTuple[]>>;
  loanCollateralDisclaimer: string;
}

export const EMPTY_PORTFOLIO_WORKBENCH_STATIC_DATA: PortfolioWorkbenchStaticData = {
  complianceByCoinId: {},
  entitiesById: {},
  groupsById: {},
  directCustodyByCoinId: {},
  infraByCoinId: {},
  sharedOracleFeeds: [],
  loanCollateralByCoinId: {},
  loanCollateralDisclaimer:
    "Borrow-market collateral exposure (informational; excluded from Safety Score backing weights and Dependency Map edges).",
};
