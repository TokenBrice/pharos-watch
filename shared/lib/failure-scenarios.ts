import { z } from "zod";
import type { FailureScenario, FailureScenariosById } from "../types/failure-scenarios";
import type { StablecoinMeta } from "../types/stablecoin-meta-schemas";
import { FailureScenarioStructuralSchema, FailureScenarioStageSchema } from "../types/failure-scenarios";
import { CanonicalTextSchema } from "../types/safety-schema-primitives";
import { canonicalEvmAddress } from "./evm-address";
import { sha256HexFromUtf8Chunks } from "./sha256";
import { stableJsonStringifyChunksV1 } from "./stable-json";
import { CLIENT_TRACKED_IDS } from "./stablecoins/client-registry";
import { isActiveStablecoinMeta, isFrozenStablecoinMeta } from "./stablecoins/status";

const AddressSchema = z.string().refine(
  (value) => value.trim() === value && canonicalEvmAddress(value) !== null,
  "Expected a 20-byte hex EVM address",
).transform((value) => value as `0x${string}`);
const StageSchema = FailureScenarioStageSchema.extend({
  targets: z.array(FailureScenarioStageSchema.shape.targets.unwrap().element.extend({
    address: AddressSchema,
  })).optional(),
});

export const FailureScenarioSchema = FailureScenarioStructuralSchema.extend({
  coinId: CanonicalTextSchema.refine((id) => CLIENT_TRACKED_IDS.has(id), "Unknown tracked stablecoin id"),
  stages: z.array(StageSchema).min(1),
  branchPoint: FailureScenarioStructuralSchema.shape.branchPoint.unwrap().extend({
    branches: z.array(FailureScenarioStructuralSchema.shape.branchPoint.unwrap().shape.branches.element.extend({
      stages: z.array(StageSchema).min(1),
    })).min(2),
  }).optional(),
}).superRefine((scenario, ctx) => {
  const falsifierIds = new Set<string>();
  scenario.falsifiers.forEach((falsifier, index) => {
    if (falsifierIds.has(falsifier.id)) {
      ctx.addIssue({ code: "custom", path: ["falsifiers", index, "id"], message: "Duplicate falsifier id" });
    }
    falsifierIds.add(falsifier.id);
    // A fired re-pin trigger is resolved by revising and re-approving the record, never by recording `met`.
    if (falsifier.effect === "re-pin" && falsifier.status === "met") {
      ctx.addIssue({ code: "custom", path: ["falsifiers", index, "status"], message: "A re-pin trigger cannot be met; revise and re-approve the record" });
    }
  });
  const sourceIds = new Set<string>();
  scenario.sources.forEach((source, index) => {
    if (sourceIds.has(source.id)) {
      ctx.addIssue({ code: "custom", path: ["sources", index, "id"], message: "Duplicate source id" });
    }
    sourceIds.add(source.id);
  });
  function validateSourceIds(ids: string[], path: (string | number)[]) {
    ids.forEach((id, index) => {
      if (!sourceIds.has(id)) {
        ctx.addIssue({
          code: "custom", path: [...path, "sourceIds", index], message: `Unknown source id: ${id}`,
        });
      }
    });
  }
  const stageIds = new Map<string, number>();
  let stageOrder = 0;
  function registerStage(stage: FailureScenario["stages"][number], path: (string | number)[]) {
    if (stageIds.has(stage.id)) {
      ctx.addIssue({ code: "custom", path: [...path, "id"], message: "Duplicate stage id" });
    }
    stageIds.set(stage.id, stageOrder++);
    validateSourceIds(stage.sourceIds, path);
  }
  let branchAfterIndex = -1;
  if (scenario.branchPoint) {
    branchAfterIndex = scenario.stages.findIndex((stage) => stage.id === scenario.branchPoint!.afterStageId);
    if (branchAfterIndex < 0 || branchAfterIndex === scenario.stages.length - 1) {
      ctx.addIssue({
        code: "custom", path: ["branchPoint", "afterStageId"],
        message: "Branch point must follow a trunk stage with a subsequent trunk stage",
      });
    }
    const branchIds = new Set<string>();
    scenario.branchPoint.branches.forEach((branch, index) => {
      if (branchIds.has(branch.id)) {
        ctx.addIssue({ code: "custom", path: ["branchPoint", "branches", index, "id"], message: "Duplicate branch id" });
      }
      branchIds.add(branch.id);
    });
  }
  function registerBranches() {
    scenario.branchPoint?.branches.forEach((branch, branchIndex) => {
      branch.stages.forEach((stage, stageIndex) => {
        registerStage(stage, ["branchPoint", "branches", branchIndex, "stages", stageIndex]);
      });
    });
  }
  // Window order is trunk prefix, branch stages in authored branch order,
  // then trunk suffix. Branches are alternatives, not sequential actions.
  scenario.stages.forEach((stage, index) => {
    registerStage(stage, ["stages", index]);
    if (index === branchAfterIndex) registerBranches();
  });
  // Validate branch stages even if their splice point is invalid.
  if (scenario.branchPoint && branchAfterIndex < 0) registerBranches();
  for (const field of ["defenders", "keyFigures"] as const) {
    scenario[field].forEach((item, index) => validateSourceIds(item.sourceIds, [field, index]));
  }
  if (scenario.window) {
    const from = stageIds.get(scenario.window.fromStageId);
    const to = stageIds.get(scenario.window.toStageId);
    for (const field of ["fromStageId", "toStageId"] as const) {
      if (!stageIds.has(scenario.window[field])) {
        ctx.addIssue({ code: "custom", path: ["window", field], message: "Unknown window stage id" });
      }
    }
    if (from !== undefined && to !== undefined && from > to) {
      ctx.addIssue({ code: "custom", path: ["window", "toStageId"], message: "Window stages must be ordered" });
    }
  }
});

export const FailureScenariosByIdSchema = z
  .record(z.string(), FailureScenarioSchema)
  .superRefine((all, ctx) => {
    for (const [key, scenario] of Object.entries(all)) {
      if (key !== scenario.coinId) {
        ctx.addIssue({ code: "custom", path: [key, "coinId"], message: "Record key must equal coinId" });
      }
    }
  });

/** Reuses the shared synchronous, runtime-neutral canonical JSON and SHA-256 authorities. */
export function computeFailureScenarioContentHash(record: FailureScenario): string {
  const { review: _review, ...content } = record;
  return sha256HexFromUtf8Chunks(stableJsonStringifyChunksV1(content));
}

/** Called only after schema validation; shared by the selector and the CI gate. */
export function failureScenarioApprovalIssues(scenario: FailureScenario, now: Date): string[] {
  if (scenario.review.status !== "approved") return ["Scenario is not approved"];
  const issues: string[] = [];
  const { reviewedAt, contentSha256 } = scenario.review;
  if (Date.parse(reviewedAt) > now.getTime()) issues.push("Review is in the future");
  if (contentSha256 !== computeFailureScenarioContentHash(scenario)) issues.push("Approved content hash mismatch");
  if (scenario.falsifiers.some((falsifier) => falsifier.status === "met")) issues.push("Scenario falsifier is met");
  return issues;
}

export function selectFailureScenario(
  all: FailureScenariosById,
  coinId: string,
  opts: { allowDrafts: boolean; now: Date },
): { scenario: FailureScenario; isDraft: boolean } | null {
  if (!Object.hasOwn(all, coinId)) return null;
  const parsed = FailureScenarioSchema.safeParse(all[coinId]);
  if (!parsed.success || parsed.data.coinId !== coinId) return null;
  const scenario = parsed.data;
  if (scenario.review.status === "draft") {
    if (!opts.allowDrafts || scenario.falsifiers.some((falsifier) => falsifier.status === "met")) return null;
    return { scenario, isDraft: true };
  }
  if (failureScenarioApprovalIssues(scenario, opts.now).length > 0) return null;
  return { scenario, isDraft: false };
}

/** Canonical standalone dossier route for a coin's failure scenario. */
export function failureScenarioDossierPath(coinId: string): string {
  return `/learn/scenarios/${coinId}/`;
}

/** The dossier's SERP title: hypothetical-risk framing, distinct from the profile's safety answer. */
export function failureScenarioDossierTitle(symbol: string): string {
  return `How Could ${symbol} Break? Failure Scenario Analysis`;
}

export function failureScenarioDossierDescription(symbol: string): string {
  return `How ${symbol} could break: an approved hypothetical failure path, its steps, who could stop it, what would invalidate it and pinned evidence. Not a prediction.`;
}

/** The retained notice's copy for a dossier URL whose record no longer publishes. */
export const FAILURE_SCENARIO_WITHDRAWN_NOTICE =
  "A scenario leaves publication when a condition that breaks its path is met, when its approved text changes and awaits maintainer re-approval, or when the coin's profile no longer carries a How it breaks section. No withdrawn text is shown here, and its absence is not a finding that the coin is safer or riskier.";

type DossierCoin = Pick<StablecoinMeta, "id" | "status">;

export interface FailureScenarioDossierPartition<C extends DossierCoin> {
  /** Approved, publishable records of coins whose profile renders `#how-it-breaks`. */
  published: { coin: C; scenario: FailureScenario; reviewedAt: string }[];
  /**
   * Every other tracked coin with a record (a met falsifier, an edited or
   * future approval, a draft, or a lifecycle that hides `#how-it-breaks`):
   * its dossier URL stays a noindex "withdrawn or under review" notice.
   */
  withdrawn: C[];
}

/**
 * The one publication split behind the dossier routes, the hub, the sitemap
 * and Markdown twins, in the caller's (canonical catalog) coin order. Pre-launch,
 * quarantined and delisted profiles never render `#how-it-breaks`, so their
 * records are withheld like any other unpublishable record.
 */
export function partitionFailureScenarioDossiers<C extends DossierCoin>(
  all: FailureScenariosById,
  coins: readonly C[],
  now: Date,
): FailureScenarioDossierPartition<C> {
  const partition: FailureScenarioDossierPartition<C> = { published: [], withdrawn: [] };
  for (const coin of coins) {
    if (!Object.hasOwn(all, coin.id)) continue;
    const listed = isActiveStablecoinMeta(coin) || isFrozenStablecoinMeta(coin);
    const selection = listed ? selectFailureScenario(all, coin.id, { allowDrafts: false, now }) : null;
    if (selection?.scenario.review.status === "approved") {
      partition.published.push({ coin, scenario: selection.scenario, reviewedAt: selection.scenario.review.reviewedAt });
    } else {
      partition.withdrawn.push(coin);
    }
  }
  return partition;
}

export type FailureScenarioEntryGroupId =
  | "single-key"
  | "signer-quorum"
  | "token-vote"
  | "reserve-or-oracle"
  | "control-or-backing";

export interface FailureScenarioEntryGroupMeta {
  readonly id: FailureScenarioEntryGroupId;
  readonly label: string;
  readonly description: string;
}

/**
 * Descriptive hub groupings for `/learn/scenarios/` ("what gives way first").
 * Lives outside `data/failure-scenarios.json` so grouping never invalidates
 * per-scenario SHA-256 content approvals. Order is descriptive, never a
 * severity ranking.
 */
const FAILURE_SCENARIO_ENTRY_GROUPS: readonly FailureScenarioEntryGroupMeta[] = [
  {
    id: "single-key",
    label: "One key or address",
    description:
      "A single compromised key or address can mint without cap, freeze balances, or alter token logic on its own — with no multisig quorum required on the entry branch.",
  },
  {
    id: "signer-quorum",
    label: "A signer quorum",
    description:
      "No single key suffices, but a threshold of multisig or council signers can redirect settlement, drain bridge escrow, or expand minting authority.",
  },
  {
    id: "token-vote",
    label: "A token vote",
    description:
      "Governance token weight or a delegated voting bloc passes an on-chain proposal to halt liquidity exits, upgrade contracts, or mint unbacked supply after the public notice window.",
  },
  {
    id: "reserve-or-oracle",
    label: "A reserve bank, market, or price feed",
    description:
      "The path starts outside an admin key compromise: a reserve-bank freeze, an ETH collateral crash, or a misreported price feed impairs exits or collateralization.",
  },
  {
    id: "control-or-backing",
    label: "Either control or backing",
    description:
      "Dual-entry paths where independent branches can break the coin through privileged contract control on one lane or off-chain custody, allowlist, and collateral lockups on another.",
  },
];

const FAILURE_SCENARIO_ENTRY_GROUP_BY_COIN: Readonly<Record<string, FailureScenarioEntryGroupId>> = {
  // One key or address
  "usd1-world-liberty-financial": "single-key",
  "pyusd-paypal": "single-key",
  "usdg-paxos": "single-key",
  "usdtb-ethena": "single-key",
  "usdf-falcon": "single-key",
  "paxg-paxos": "single-key",
  // A signer quorum
  "usdt-tether": "signer-quorum",
  "rlusd-ripple": "signer-quorum",
  "pusd-polymarket": "signer-quorum",
  "gho-aave": "signer-quorum",
  "usde-ethena": "signer-quorum",
  "xaut-tether": "signer-quorum",
  // A token vote
  "usds-sky": "token-vote",
  "susds-sky": "token-vote",
  "dai-makerdao": "token-vote",
  "crvusd-curve": "token-vote",
  // A reserve bank, market, or price feed
  "usdc-circle": "reserve-or-oracle",
  "eurc-circle": "reserve-or-oracle",
  "bold-liquity": "reserve-or-oracle",
  "lusd-liquity": "reserve-or-oracle",
  // Either control or backing
  "fdusd-first-digital": "control-or-backing",
  "usd0-usual": "control-or-backing",
  "frxusd-frax": "control-or-backing",
  "susde-ethena": "control-or-backing",
};

export interface FailureScenarioGroupedBucket<T> {
  readonly group: FailureScenarioEntryGroupMeta;
  readonly entries: readonly T[];
}

/**
 * Group published scenarios in canonical `FAILURE_SCENARIO_ENTRY_GROUPS` order,
 * preserving each group's internal caller (catalog) order. Fails closed if a
 * published scenario is missing from `FAILURE_SCENARIO_ENTRY_GROUP_BY_COIN`.
 */
export function groupFailureScenariosByEntry<
  T extends { readonly id?: string; readonly coin?: { readonly id: string } },
>(entries: readonly T[]): FailureScenarioGroupedBucket<T>[] {
  const buckets = new Map<FailureScenarioEntryGroupId, T[]>(
    FAILURE_SCENARIO_ENTRY_GROUPS.map((group) => [group.id, []]),
  );
  for (const entry of entries) {
    const coinId = entry.id ?? entry.coin?.id;
    const groupId = coinId ? FAILURE_SCENARIO_ENTRY_GROUP_BY_COIN[coinId] : undefined;
    if (!groupId) {
      throw new Error(
        `Published failure scenario "${coinId ?? "unknown"}" is missing a FAILURE_SCENARIO_ENTRY_GROUP_BY_COIN entry`,
      );
    }
    buckets.get(groupId)!.push(entry);
  }
  return FAILURE_SCENARIO_ENTRY_GROUPS
    .map((group) => ({ group, entries: buckets.get(group.id) ?? [] }))
    .filter((bucket) => bucket.entries.length > 0);
}
