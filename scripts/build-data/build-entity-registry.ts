#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  CanonicalEntitiesFileSchema,
  ClientEntityRegistrySchema,
  CorporateGroupsFileSchema,
  EntityAliasesFileSchema,
  NonEntityDispositionsFileSchema,
  type AliasConfidence,
  type AliasSurface,
  type CanonicalOracleFeedEntry,
  type ClientCoinEntityLink,
  type ClientEntityRegistry,
  type EntityRole,
  type EntityShareBasis,
  type ExposureLayer,
} from "../../shared/types/entities";
import { classifyCustodyShare, createEntityResolver } from "../../shared/lib/entities/resolve";
import { isActiveStablecoinMeta } from "../../shared/lib/stablecoins/status";
import { atomicWriteFileSync } from "../lib/atomic-artifact-write.mts";
import { parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";
import { DRIFT_PREFIX } from "../lib/generated-artifacts.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const ENTITY_CLIENT_OUTPUT_REL = "shared/data/entities/entities.client.generated.json";

interface SourceCoinRecord {
  readonly id: string;
  readonly status?: "active" | "delisted" | "pre-launch" | "frozen" | "quarantined";
  readonly infrastructures?: readonly string[];
  readonly liveReservesConfig?: { readonly adapter?: string; readonly suspended?: boolean };
  readonly proofOfReserves?: { readonly provider?: string };
  readonly genius?: { readonly issuerEntity?: string };
  readonly mica?: { readonly authorizedEntity?: string };
  readonly custodyProfile?: {
    readonly knownUnknownExposurePct?: number | null;
    readonly providers?: readonly {
      readonly name: string;
      readonly role?: string;
      readonly sharePct?: number | null;
    }[];
  };
  readonly bridgeRouteRisk?: {
    readonly protocols?: readonly { readonly name?: string; readonly slug?: string }[];
    readonly routes?: readonly { readonly protocol?: string }[];
  };
  readonly oracleRisk?: {
    readonly branches?: readonly {
      readonly feeds?: readonly {
        readonly chain?: string;
        readonly address?: string;
        readonly provider?: string;
        readonly path?: string;
      }[];
    }[];
  };
}

function readJson(root: string, relPath: string): unknown {
  return JSON.parse(readFileSync(resolve(root, relPath), "utf8"));
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

const EVM_ADDRESS_PATTERN = /^0x[0-9a-f]{40}$/u;
const ORACLE_PAIR_PATTERN = /\b([A-Za-z0-9][A-Za-z0-9.+-]{1,14})\s*\/\s*([A-Za-z0-9][A-Za-z0-9.+-]{1,14})\b/u;
const ORACLE_PAIR_IGNORED_TOKENS = new Set([
  "collateral",
  "oracle",
  "price",
  "feed",
  "market",
  "vault",
  "http",
  "https",
  "base",
  "quote",
  "primary",
  "backup",
  "main",
]);

function extractOraclePairLabel(path: string | undefined): string | null {
  if (!path) return null;
  const match = ORACLE_PAIR_PATTERN.exec(path);
  if (!match) return null;
  const left = match[1]!;
  const right = match[2]!;
  if (
    ORACLE_PAIR_IGNORED_TOKENS.has(left.toLowerCase()) ||
    ORACLE_PAIR_IGNORED_TOKENS.has(right.toLowerCase()) ||
    /^\d+$/.test(left) ||
    /^\d+$/.test(right)
  ) {
    return null;
  }
  return `${left} / ${right}`;
}

export function buildClientEntityRegistry(
  root: string = REPO_ROOT,
  sourceCoins = readJson(root, "shared/data/stablecoins/coins.generated.json") as readonly SourceCoinRecord[],
): ClientEntityRegistry {
  const groupsFile = CorporateGroupsFileSchema.parse(readJson(root, "shared/data/entities/corporate-groups.json"));
  const entitiesFile = CanonicalEntitiesFileSchema.parse(readJson(root, "shared/data/entities/entities.json"));
  const aliasesFile = EntityAliasesFileSchema.parse(readJson(root, "shared/data/entities/aliases.json"));
  const dispositionsFile = NonEntityDispositionsFileSchema.parse(
    readJson(root, "shared/data/entities/non-entity-dispositions.json"),
  );

  const resolver = createEntityResolver({
    groups: groupsFile.groups,
    entities: entitiesFile.entities,
    aliases: aliasesFile.aliases,
    dispositions: dispositionsFile.dispositions,
  });

  const coinIdsByEntity = new Map<string, Set<string>>();
  const directCustodianCoinIdsByEntity = new Map<string, Set<string>>();
  const indirectCoinIdsByEntity = new Map<string, Set<string>>();
  const entityLinksByCoin = new Map<string, ClientCoinEntityLink[]>();

  // Shared oracle feed accumulator (keyed by normalized chain:address)
  const oracleFeedsByKey = new Map<
    string,
    {
      chain: string;
      address: string;
      coinIds: Set<string>;
      activeCoinIds: Set<string>;
      rawProviders: Set<string>;
      resolvedProviderIds: Set<string>;
      pairLabelCounts: Map<string, number>;
    }
  >();

  interface LinkAccumulator {
    entityId: string;
    exposureLayer: ExposureLayer;
    surfaces: Set<AliasSurface>;
    roles: Set<EntityRole>;
    confidence: AliasConfidence;
    sharePct: number | null;
    shareBasis: EntityShareBasis;
    wholeBookSingleProvider: boolean;
  }

  for (const coin of sourceCoins) {
    const active = isActiveStablecoinMeta(coin);
    const linkAccByKey = new Map<string, LinkAccumulator>();

    const recordHit = (
      surface: AliasSurface,
      raw: string | undefined,
      share?: { sharePct: number | null; shareBasis: EntityShareBasis; wholeBookSingleProvider: boolean },
    ) => {
      if (!raw) return;
      const result = resolver.resolve(surface, raw, { coinId: coin.id });
      if (result.status !== "entity") return;
      const { entity, exposureLayer, confidence } = result;
      const accKey = `${entity.id}\0${exposureLayer}`;
      const existing = linkAccByKey.get(accKey);
      if (!existing) {
        linkAccByKey.set(accKey, {
          entityId: entity.id,
          exposureLayer,
          surfaces: new Set([surface]),
          roles: new Set(entity.roles),
          confidence,
          sharePct: share?.sharePct ?? null,
          shareBasis: share?.shareBasis ?? "unmeasured",
          wholeBookSingleProvider: share?.wholeBookSingleProvider ?? false,
        });
      } else {
        existing.surfaces.add(surface);
        if (confidence === "verified") existing.confidence = "verified";
        if (share) {
          if (share.shareBasis === "explicit-provider-share" && share.sharePct !== null) {
            const summedShare =
              existing.shareBasis === "explicit-provider-share" && existing.sharePct !== null
                ? Math.round((existing.sharePct + share.sharePct) * 1e6) / 1e6
                : share.sharePct;
            if (summedShare > 100) {
              throw new Error(
                `[entity-registry] Summed explicit custody share for ${coin.id} -> ${entity.id} (${exposureLayer}) exceeds 100%: ${summedShare}%`,
              );
            }
            existing.sharePct = summedShare;
            existing.shareBasis = "explicit-provider-share";
            existing.wholeBookSingleProvider = summedShare >= 99.5;
          } else if (
            existing.shareBasis === "unmeasured" &&
            share.shareBasis === "single-named-provider-no-explicit-pct"
          ) {
            existing.shareBasis = share.shareBasis;
            existing.wholeBookSingleProvider = true;
          }
        }
      }

      if (exposureLayer === "direct") {
        const set = coinIdsByEntity.get(entity.id) ?? new Set<string>();
        set.add(coin.id);
        coinIdsByEntity.set(entity.id, set);

        if (surface === "custody-provider") {
          const directSet = directCustodianCoinIdsByEntity.get(entity.id) ?? new Set<string>();
          directSet.add(coin.id);
          directCustodianCoinIdsByEntity.set(entity.id, directSet);
        }
      } else {
        const indirectSet = indirectCoinIdsByEntity.get(entity.id) ?? new Set<string>();
        indirectSet.add(coin.id);
        indirectCoinIdsByEntity.set(entity.id, indirectSet);
      }
    };

    const providers = coin.custodyProfile?.providers ?? [];
    for (const provider of providers) {
      const share = classifyCustodyShare({
        providerSharePct: provider.sharePct,
        totalProvidersCount: providers.length,
        knownUnknownExposurePct: coin.custodyProfile?.knownUnknownExposurePct,
      });
      recordHit("custody-provider", provider.name, share);
    }

    recordHit("genius-issuer", coin.genius?.issuerEntity);
    recordHit("mica-issuer", coin.mica?.authorizedEntity);
    recordHit("attestor", coin.proofOfReserves?.provider);

    for (const tag of coin.infrastructures ?? []) {
      recordHit("infrastructure-tag", tag);
    }
    if (!coin.liveReservesConfig?.suspended) {
      recordHit("infrastructure-tag", coin.liveReservesConfig?.adapter);
    }
    for (const proto of coin.bridgeRouteRisk?.protocols ?? []) {
      recordHit("bridge-protocol", proto.name);
      recordHit("bridge-protocol", proto.slug);
    }
    for (const route of coin.bridgeRouteRisk?.routes ?? []) {
      recordHit("bridge-protocol", route.protocol);
    }

    for (const branch of coin.oracleRisk?.branches ?? []) {
      for (const feed of branch.feeds ?? []) {
        recordHit("oracle-provider", feed.provider);
        const chain = feed.chain?.trim().toLowerCase();
        const address = feed.address?.trim().toLowerCase();
        if (!chain || !address || !EVM_ADDRESS_PATTERN.test(address)) continue;
        const feedKey = `feed:${chain}:${address}`;
        const entry = oracleFeedsByKey.get(feedKey) ?? {
          chain,
          address,
          coinIds: new Set<string>(),
          activeCoinIds: new Set<string>(),
          rawProviders: new Set<string>(),
          resolvedProviderIds: new Set<string>(),
          pairLabelCounts: new Map<string, number>(),
        };
        entry.coinIds.add(coin.id);
        if (active) entry.activeCoinIds.add(coin.id);
        const pairLabel = extractOraclePairLabel(feed.path);
        if (pairLabel) {
          entry.pairLabelCounts.set(pairLabel, (entry.pairLabelCounts.get(pairLabel) ?? 0) + 1);
        }
        if (feed.provider?.trim()) {
          entry.rawProviders.add(feed.provider.trim());
          const resolvedProvider = resolver.resolve("oracle-provider", feed.provider, { coinId: coin.id });
          if (resolvedProvider.status === "entity") {
            entry.resolvedProviderIds.add(resolvedProvider.entity.id);
          }
        }
        oracleFeedsByKey.set(feedKey, entry);
      }
    }

    if (linkAccByKey.size > 0) {
      const links: ClientCoinEntityLink[] = [...linkAccByKey.values()]
        .map((acc) => ({
          entityId: acc.entityId,
          surfaces: uniqueSorted(acc.surfaces) as AliasSurface[],
          roles: uniqueSorted(acc.roles) as EntityRole[],
          exposureLayer: acc.exposureLayer,
          confidence: acc.confidence,
          sharePct: acc.sharePct,
          shareBasis: acc.shareBasis,
          wholeBookSingleProvider: acc.wholeBookSingleProvider,
        }))
        .sort(
          (left, right) =>
            left.entityId.localeCompare(right.entityId) ||
            left.exposureLayer.localeCompare(right.exposureLayer),
        );
      entityLinksByCoin.set(coin.id, links);
    }
  }

  const sharedOracleFeeds: CanonicalOracleFeedEntry[] = [...oracleFeedsByKey.entries()]
    .filter(([, entry]) => entry.coinIds.size >= 2)
    .map(([feedKey, entry]) => {
      const topPair = [...entry.pairLabelCounts.entries()].sort(
        (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
      )[0]?.[0];
      return {
        feedKey,
        chain: entry.chain,
        address: entry.address,
        providerEntityId: entry.resolvedProviderIds.size === 1 ? [...entry.resolvedProviderIds][0]! : null,
        coinIds: uniqueSorted(entry.coinIds),
        activeCoinIds: uniqueSorted(entry.activeCoinIds),
        rawProviders: uniqueSorted(entry.rawProviders),
        ...(topPair ? { pairLabel: topPair } : {}),
      };
    })
    .sort(
      (left, right) =>
        right.activeCoinIds.length - left.activeCoinIds.length ||
        right.coinIds.length - left.coinIds.length ||
        left.feedKey.localeCompare(right.feedKey),
    );

  const sharedOracleFeedCountByCoinId: Record<string, number> = {};
  for (const feed of sharedOracleFeeds) {
    for (const coinId of feed.coinIds) {
      sharedOracleFeedCountByCoinId[coinId] = (sharedOracleFeedCountByCoinId[coinId] ?? 0) + 1;
    }
  }

  const memberIdsByGroup = new Map<string, string[]>();
  for (const entity of entitiesFile.entities) {
    if (!entity.corporateGroupId) continue;
    const members = memberIdsByGroup.get(entity.corporateGroupId) ?? [];
    members.push(entity.id);
    memberIdsByGroup.set(entity.corporateGroupId, members);
  }

  const registry: ClientEntityRegistry = {
    schemaVersion: 1,
    entities: entitiesFile.entities
      .map((entity) => ({
        id: entity.id,
        kind: entity.kind,
        legalName: entity.legalName,
        displayName: entity.displayName,
        ...(entity.corporateGroupId ? { corporateGroupId: entity.corporateGroupId } : {}),
        jurisdiction: entity.jurisdiction,
        regulatoryPerimeter: entity.regulatoryPerimeter,
        roles: [...entity.roles],
        distinctFromIds: [...entity.distinctFromIds],
        ...(entity.lei ? { lei: entity.lei } : {}),
        ...(entity.website ? { website: entity.website } : {}),
        reviewedAt: entity.reviewedAt,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    corporateGroups: groupsFile.groups
      .map((group) => ({
        groupId: group.groupId,
        name: group.name,
        brandTokens: [...group.brandTokens],
        ringFencingNote: group.ringFencingNote,
        memberEntityIds: uniqueSorted(memberIdsByGroup.get(group.groupId) ?? []),
      }))
      .sort((left, right) => left.groupId.localeCompare(right.groupId)),
    coinIdsByEntityId: Object.fromEntries(
      [...coinIdsByEntity.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([entityId, ids]) => [entityId, uniqueSorted(ids)]),
    ),
    directCustodianCoinIdsByEntityId: Object.fromEntries(
      [...directCustodianCoinIdsByEntity.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([entityId, ids]) => [entityId, uniqueSorted(ids)]),
    ),
    indirectCoinIdsByEntityId: Object.fromEntries(
      [...indirectCoinIdsByEntity.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([entityId, ids]) => [entityId, uniqueSorted(ids)]),
    ),
    entityLinksByCoinId: Object.fromEntries(
      [...entityLinksByCoin.entries()].sort(([left], [right]) => left.localeCompare(right)),
    ),
    sharedOracleFeeds,
    sharedOracleFeedCountByCoinId: Object.fromEntries(
      Object.entries(sharedOracleFeedCountByCoinId).sort(([left], [right]) => left.localeCompare(right)),
    ),
  };

  return ClientEntityRegistrySchema.parse(registry);
}

export function serializeClientEntityRegistry(root: string = REPO_ROOT, sourceCoins?: readonly SourceCoinRecord[]): string {
  return JSON.stringify(buildClientEntityRegistry(root, sourceCoins), null, 2) + "\n";
}

function runCli(): void {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { check: { type: "boolean" } },
  });
  if (
    writeCliHelpIfRequested(
      values,
      "Usage: node --import tsx scripts/build-data/build-entity-registry.ts [--check]",
    )
  ) {
    return;
  }

  const outputAbs = resolve(REPO_ROOT, ENTITY_CLIENT_OUTPUT_REL);
  const serialized = serializeClientEntityRegistry(REPO_ROOT);

  if (values.check) {
    if (!existsSync(outputAbs) || readFileSync(outputAbs, "utf8") !== serialized) {
      if (process.env.PHAROS_REPORT_ARTIFACT_DRIFT === "1") {
        console.error(DRIFT_PREFIX + JSON.stringify([ENTITY_CLIENT_OUTPUT_REL]));
      }
      console.error(
        `[entity-registry] ${ENTITY_CLIENT_OUTPUT_REL} is stale. Run: node --import tsx scripts/build-data/build-entity-registry.ts`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(`[entity-registry] ${ENTITY_CLIENT_OUTPUT_REL} is up to date.`);
    return;
  }

  mkdirSync(dirname(outputAbs), { recursive: true });
  atomicWriteFileSync(outputAbs, serialized);
  const parsed = JSON.parse(serialized) as ClientEntityRegistry;
  console.log(
    `[entity-registry] wrote ${ENTITY_CLIENT_OUTPUT_REL} (${parsed.entities.length} entities, ${parsed.corporateGroups.length} groups, ${parsed.sharedOracleFeeds.length} shared oracle feeds).`,
  );
}

runDirectCli(import.meta.url, runCli);
