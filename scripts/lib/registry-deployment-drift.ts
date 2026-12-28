import { resolveDeploymentChainId } from "@shared/lib/deployment-resolver";
import { admitSupplyBuckets } from "@shared/lib/supply";
import { isRecord } from "@shared/lib/type-guards";
import type { Comparison, Finding, RegistryCoin } from "../maintenance/check-registry-drift";
import { belowComparisonFloor } from "./registry-control-drift";

/** DefiLlama writes one point per UTC day. */
const MAX_POINT_AGE_MS = 2 * 86_400_000;
/** Labels that cover more than one of our chains. DefiLlama files HyperEVM tokens under the name of the L1. */
const SHARED_LABELS: ReadonlyMap<string, readonly string[]> = new Map([["Hyperliquid L1", ["hyperliquid", "hyperevm"]]]);

function chainsOf(label: string): readonly string[] {
  const chain = resolveDeploymentChainId(label);
  return SHARED_LABELS.get(label) ?? (chain ? [chain] : []);
}

function assetId(id: unknown): string | null {
  if (typeof id === "string" && id.trim()) return id;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

/** List and detail must each have exactly one matching currency. The optional bridge breakdown is not a second quantity. */
function quantity(bucket: unknown, peg: string, allowBridges = false): number | null {
  if (!isRecord(bucket) || !Object.hasOwn(bucket, peg)) return null;
  const { bridges, ...amounts } = bucket;
  if (Object.hasOwn(bucket, "bridges") && (!allowBridges || !isRecord(bridges))) return null;
  if (Object.keys(amounts).length !== 1 || !Object.hasOwn(amounts, peg)) return null;
  const admitted = admitSupplyBuckets(amounts);
  return admitted.status === "observed" ? admitted.total : null;
}

/**
 * A chain can have circulating tokens from a bridge alone. Require evidence of issued stock beyond issuer
 * inventory and of circulation beyond bridged copies. Detail amounts are native units, list amounts are USD.
 * Null means that the detail cannot answer, also when it describes another coin or peg than the list.
 */
function hasIssuance(detail: unknown, llamaId: string, pegType: string, label: string, now: number): boolean | null {
  if (!isRecord(detail) || assetId(detail.id) !== llamaId || detail.pegType !== pegType || !isRecord(detail.chainBalances)) return null;
  const balances = detail.chainBalances[label];
  const point: unknown = isRecord(balances) && Array.isArray(balances.tokens) ? balances.tokens.at(-1) : null;
  if (!isRecord(point) || typeof point.date !== "number" || !Number.isSafeInteger(point.date)
    || point.date * 1000 > now || now - point.date * 1000 > MAX_POINT_AGE_MS) return null;
  const circulating = quantity(point.circulating, pegType);
  const minted = quantity(point.minted, pegType);
  const unreleased = quantity(point.unreleased, pegType, true);
  const bridged = quantity(point.bridgedTo, pegType, true);
  if (circulating == null || minted == null || unreleased == null || bridged == null || circulating === 0) return null;
  return minted > unreleased && circulating > bridged;
}

/**
 * Chains on which DefiLlama counts issued tokens and the registry has no contract. The list names chains only, so a
 * second contract on a chain that the registry already covers stays invisible here. `readDetail` is called once for
 * each coin that has such a chain, with its DefiLlama id. The coins, the chain entries and the issuance checks each
 * have to reach the comparison floor, because the many covered chains would outweigh a failure of every detail read.
 * A known chain without a contract needs an issuance check also when its balance is missing or unusable.
 */
export async function compareDeploymentChains(
  coins: readonly RegistryCoin[], list: unknown, readDetail: (llamaId: string) => Promise<unknown>, now = Date.now(),
): Promise<Comparison> {
  if (!isRecord(list) || !Array.isArray(list.peggedAssets) || !list.peggedAssets.length) throw new Error("defillama-response-invalid");
  const assets = Map.groupBy(list.peggedAssets.filter(isRecord), (row) => assetId(row.id));
  const eligible = coins.filter((coin) => (coin.status ?? "active") === "active" && coin.llamaId);
  const findings: Finding[] = [];
  const judged = new Set<string>();
  let [compared, covered, empty, copies, unknown, unusable, unrecognized] = [0, 0, 0, 0, 0, 0, 0];
  for (const coin of eligible) {
    const rows = assets.get(coin.llamaId!) ?? [];
    const { chainCirculating: chainRows, chains: declared, pegType } = rows[0] ?? {};
    // Even a malformed or duplicate row identifies checks we owe. Never use it to answer them.
    const usable = rows.length === 1 && isRecord(chainRows) && Array.isArray(declared)
      && declared.every((name) => typeof name === "string" && name.trim()) && typeof pegType === "string" && pegType.trim() !== "";
    const known = new Set(coin.contracts?.filter(({ address }) => address.trim()).map(({ chain }) => chain));
    const labels = new Set(rows.flatMap(({ chains, chainCirculating }) => [
      ...(Array.isArray(chains) ? chains.filter((name): name is string => typeof name === "string") : []),
      ...Object.keys(isRecord(chainCirculating) ? chainCirculating : {}),
    ]));
    const read = new Set<string>();
    const unread = new Set<string>();
    let detail: Promise<unknown> | undefined;
    for (const label of labels) {
      const chains = chainsOf(label);
      const key = `${coin.id}:${chains[0]}`;
      const row = usable && Object.hasOwn(chainRows, label) ? chainRows[label] : null;
      const usd = usable && isRecord(row) ? quantity(row.current, pegType) : null;
      const registered = chains.some((chain) => known.has(chain));
      if (!usable || !chains.length || usd === null) {
        if (!chains.length) unrecognized++;
        else if (registered) unusable++;
        else unknown++;
        unread.add(key);
        continue;
      }
      if (registered) covered++;
      else if (usd === 0) empty++;
      else {
        detail ??= readDetail(coin.llamaId!).catch(() => null);
        const issued = hasIssuance(await detail, coin.llamaId!, pegType, label, now);
        if (issued === null) { unknown++; unread.add(key); continue; }
        if (issued) {
          const value = usd.toLocaleString("en-US", { maximumSignificantDigits: 4 });
          findings.push({ key, text: `DefiLlama reports issuance on ${chains.join(" or ")} (USD ${value} circulating in total)` });
        } else copies++;
      }
      read.add(key);
    }
    // Two labels can name one chain. It is judged only when both were read.
    for (const key of read) if (!unread.has(key)) judged.add(key);
    // A coin whose declared chains and balances disagree is a partial list, whatever its other entries say.
    if (!usable || !read.size || labels.size !== new Set(declared).size || labels.size !== Object.keys(chainRows).length) continue;
    compared++;
    // A contract added to the registry settles its finding, also when DefiLlama no longer lists the chain.
    for (const chain of known) {
      judged.add(`${coin.id}:${chain}`);
      for (const group of SHARED_LABELS.values()) if (group.includes(chain)) judged.add(`${coin.id}:${group[0]}`);
    }
  }
  const answered = findings.length + copies;
  const resolved = covered + empty + answered;
  return {
    compared, findings, unread: (key) => !judged.has(key),
    mostlyUnread: belowComparisonFloor(compared, eligible.length) || belowComparisonFloor(resolved, resolved + unknown + unusable + unrecognized)
      || belowComparisonFloor(answered, answered + unknown),
    note: `${eligible.length - compared} coins without a complete comparison; chain entries: ${covered} covered by the registry, `
      + `${empty} empty, ${findings.length} with issued supply, ${copies} without distinct issued supply, `
      + `${unknown} with unknown issuance, ${unusable} covered without a usable balance, ${unrecognized} on unrecognized chains`,
  };
}
