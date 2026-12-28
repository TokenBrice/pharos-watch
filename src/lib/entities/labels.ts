import type {
  AliasSurface,
  EntityKind,
  EntityRole,
  EntityShareBasis,
  ExposureLayer,
  RegulatoryPerimeter,
} from "@shared/types/entities";
import type {
  LoanCollateralClass,
  LoanCollateralExposureKind,
  LoanCollateralMeasurementBasis,
} from "@shared/types/loan-collateral-exposure";

export const ENTITY_KIND_LABELS: Record<EntityKind, string> = {
  "legal-entity": "Legal entity",
  "protocol-network": "Protocol / network",
  "sovereign-issuer": "Sovereign issuer",
};

export const ENTITY_ROLE_LABELS: Record<EntityRole, string> = {
  custodian: "Custodian",
  subcustodian: "Sub-custodian",
  bank: "Bank",
  "prime-broker": "Prime broker",
  issuer: "Issuer",
  "reserve-obligor": "Reserve obligor",
  attestor: "Attestor",
  "oracle-network": "Oracle network",
  "bridge-rail": "Bridge rail",
  "lending-protocol": "Lending protocol",
  "vault-curator": "Vault curator",
  infrastructure: "Infrastructure",
};

/** Sentence-case labels per docs/design-language.md. Proper names and regulator acronyms retain casing. */
export const REGULATORY_PERIMETER_LABELS: Record<RegulatoryPerimeter, string> = {
  "us-federal-bank-or-trust": "US federal bank / trust",
  "us-state-trust-or-mtl": "US state trust / MTL",
  "us-sec-or-broker-dealer": "US SEC / broker-dealer",
  "eu-mica-emi-or-credit": "EU MiCA EMI / credit",
  "eea-non-mica-regulated": "EU/EEA bank, fund, or foundation",
  "uk-fca": "UK FCA",
  "sg-mas": "Singapore MAS",
  "ch-finma": "Switzerland FINMA",
  "bm-bma": "Bermuda BMA",
  "hk-trust": "Hong Kong trust",
  "precious-metals-vault": "Bullion vault custodian",
  "audit-or-attestation-firm": "Audit / attestation firm",
  "regional-bank-or-custodian": "Regional bank / custodian",
  "national-issuer-or-vasp": "Regional / national issuer",
  "offshore-corporate-or-fund": "Offshore vehicle / fund",
  "unregulated-affiliate": "Unregulated affiliate",
  "onchain-protocol": "On-chain protocol",
  sovereign: "Sovereign",
  unknown: "Perimeter unconfirmed",
};

export const EXPOSURE_LAYER_LABELS: Record<ExposureLayer, string> = {
  direct: "Direct",
  "look-through-issuer": "Look-through issuer",
  "borrower-collateral": "Borrower collateral",
};

export const SURFACE_DISPLAY_ORDER: readonly AliasSurface[] = [
  "custody-provider",
  "mica-issuer",
  "genius-issuer",
  "reserve-obligor",
  "reserve-intermediary",
  "attestor",
  "oracle-provider",
  "bridge-protocol",
  "infrastructure-tag",
];

export const SURFACE_TO_GROUP_LABEL: Record<AliasSurface, string> = {
  "custody-provider": "Custodian & sub-custodian",
  "reserve-obligor": "Reserve obligor",
  "reserve-intermediary": "Reserve intermediary",
  "genius-issuer": "Issuer (US GENIUS scope)",
  "mica-issuer": "EU MiCA authorized issuer",
  attestor: "Reserve attestor",
  "oracle-provider": "Oracle provider",
  "bridge-protocol": "Bridge & messaging rail",
  "infrastructure-tag": "Protocol infrastructure",
};

export const SURFACE_SHORT_LABELS: Record<AliasSurface, string> = {
  "custody-provider": "Custodian",
  "reserve-obligor": "Reserve obligor",
  "reserve-intermediary": "Intermediary",
  "genius-issuer": "Issuer",
  "mica-issuer": "MiCA issuer",
  attestor: "Attestor",
  "oracle-provider": "Oracle",
  "bridge-protocol": "Bridge rail",
  "infrastructure-tag": "Infrastructure",
};

export const LOAN_COLLATERAL_EXPOSURE_KIND_LABELS: Record<LoanCollateralExposureKind, string> = {
  "lender-vault-collateral-book": "Lender vault book",
  "pooled-lending-supply": "Pooled lending supply",
  "borrow-market-collateral-mint": "Borrow-market mint",
  "pendle-pt-yt-tranche": "Pendle PT/YT tranche",
};

export const LOAN_COLLATERAL_MEASUREMENT_BASIS_LABELS: Record<LoanCollateralMeasurementBasis, string> = {
  "pinned-onchain-block": "Pinned on-chain block",
  "live-lender-book-adapter": "Live lender-book adapter",
  "protocol-api-snapshot": "Protocol API snapshot",
  "curated-disclosure": "Curated disclosure",
  "eligible-menu-only": "Eligible collateral menu only",
};

export const LOAN_COLLATERAL_CLASS_LABELS: Record<LoanCollateralClass, string> = {
  "native-eth": "Native ETH",
  "btc-wrapper": "BTC wrapper",
  "eth-lst": "ETH LST",
  "eth-yield-or-restaked": "ETH yield / restaked",
  "major-alt-l1": "Major Alt-L1",
  "precious-metal-receipt": "Precious metal receipt",
  "synthetic-dollar": "Synthetic dollar",
  "principal-token": "Principal token (PT)",
  "yield-bearing-stable": "Yield-bearing stable",
  "structured-credit": "Structured credit",
  "other-unknown": "Other / unknown",
  stablecoin: "Stablecoin",
  rwa: "RWA",
};

const REGION_DISPLAY_NAMES =
  typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function"
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

const SPECIAL_JURISDICTION_NAMES: Readonly<Record<string, string>> = {
  "multi-chain": "Multi-chain",
  unknown: "Unknown",
  HK: "Hong Kong",
  MO: "Macao",
};

export function formatJurisdictionName(code: string): string {
  const special = SPECIAL_JURISDICTION_NAMES[code];
  if (special) return special;
  if (/^[A-Z]{2}$/.test(code) && REGION_DISPLAY_NAMES) {
    try {
      const resolved = REGION_DISPLAY_NAMES.of(code);
      if (resolved && resolved !== code) return resolved;
    } catch {
      // Fall through to raw ISO code if Intl rejects an uncommon code.
    }
  }
  return code;
}

export function formatJurisdictionLabel(code: string, precomputedName?: string): string {
  const name = precomputedName ?? formatJurisdictionName(code);
  if (code === "multi-chain" || code === "unknown" || name === code) return name;
  return `${code} · ${name}`;
}

export function formatEntityShareLabel(
  sharePct: number | null,
  shareBasis: EntityShareBasis,
  wholeBookSingleProvider: boolean,
): string {
  if (sharePct !== null) {
    return `${sharePct.toFixed(1)}%`;
  }
  if (wholeBookSingleProvider || shareBasis === "single-named-provider-no-explicit-pct") {
    return "Single named provider (share undisclosed)";
  }
  return "Share undisclosed";
}
