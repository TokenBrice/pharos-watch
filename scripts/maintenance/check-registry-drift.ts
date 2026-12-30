import { CHECKS, type RegistryDriftCheck, type Finding, type Comparison, type Section, type RegistryCoin, type PublishedCoin } from "../lib/registry-drift-types";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeDeploymentAddress, resolveDeploymentChainId } from "@shared/lib/deployment-resolver";
import { canonicalSorobanTokenId } from "@shared/lib/dex-soroban-identity";
import { buildMaintenanceApiRequest } from "../lib/maintenance-api";
import { isKinesisWrapperSupplyId, leavesOutReviewedStock, REVIEWED_ONCHAIN_SUPPLY_PLANS } from "@shared/lib/onchain-supply-probe";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { isRecord } from "@shared/lib/type-guards";
import { isCoinSupplyTvlSource } from "@shared/lib/yield-opportunity-risk";
import { StablecoinDataOutputSchema } from "@shared/types/supply";
import { YieldRankingsResponseSchema } from "@shared/types/yield";
import { z } from "zod";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeFileResolved } from "../lib/cli-args.mjs";
import { belowComparisonFloor, compareControls, differenceKey, isCurrentObservation, type ControlledCoin } from "../lib/registry-control-drift";
import { compareDeploymentChains } from "../lib/registry-deployment-drift";
import { REGISTRY_DRIFT_ACCEPTED, type RegistryDriftAcceptance } from "../lib/registry-drift-accepted";
import { compareListedSupply, type SuppliedCoin } from "../lib/registry-supply-drift";

export type { RegistryDriftCheck, Finding, Comparison, Section, RegistryCoin, PublishedCoin } from "../lib/registry-drift-types";

/** CoinGecko supply may differ from ours by this share before it is reported. */
const SUPPLY_BAND = 0.1;
/** A coin that earns the yield itself publishes its whole supply as the source's size. The two reads may be hours apart. */
const YIELD_TVL_RATIO = { min: 0.2, max: 5 } as const;
const UNTRACKED_MIN_USD = 5_000_000;
const COINGECKO_API = "https://api.coingecko.com/api/v3";
const DEFILLAMA_API = "https://stablecoins.llama.fi";
const REQUEST_HEADERS = { Accept: "application/json", "User-Agent": "registry-drift-check/1" };

interface CemeteryEntry { name: string; symbol: string; llamaId?: string; geckoId?: string }

const isActive = (coin: RegistryCoin) => (coin.status ?? "active") === "active";
/** Outside text is untrusted: one bounded line without backticks stays inert inside a Markdown code span. */
const inert = (value: string) => value.replace(/[`\p{C}\s]+/gu, " ").trim().slice(0, 400);
const amount = (value: number) => value.toLocaleString("en-US", { maximumSignificantDigits: 4 });

/** Contract id that Stellar derives from a classic asset, so both spellings of one token compare equal. */
export function stellarAssetContractId(code: string, issuer: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...issuer].map((char) => alphabet.indexOf(char).toString(2).padStart(5, "0")).join("");
  const issuerKey = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2))).subarray(1, 33);
  const int32 = (value: number) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
  const paddedCode = Buffer.alloc(code.length <= 4 ? 4 : 12);
  paddedCode.write(code, "ascii");
  const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
  // XDR HashIDPreimage: contract-id envelope, network, preimage-from-asset, asset type, code, ed25519 issuer.
  const payload = Buffer.concat([Buffer.from([2 << 3]), sha256(Buffer.concat([
    int32(8), sha256("Public Global Stellar Network ; September 2015"), int32(1),
    int32(code.length <= 4 ? 1 : 2), paddedCode, int32(0), issuerKey,
  ]))]);
  let crc = 0;
  for (const byte of payload) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  const full = [...payload, crc & 255, crc >>> 8].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return (full.match(/.{5}/g) ?? []).map((group) => alphabet[Number.parseInt(group, 2)]).join("");
}

function addressKey(chain: string, address: string, symbol: string): string {
  if (chain === "xdc") return address.toLowerCase().replace(/^xdc/, "0x");
  const normalized = normalizeDeploymentAddress(chain, address);
  if (chain !== "stellar") return normalized;
  // The registry holds "CODE-G...", a bare "G..." issuer, "CODE-C..." or "C...".
  const issuer = normalized.slice(-56);
  return /^G[A-Z2-7]{55}$/.test(issuer)
    ? stellarAssetContractId(normalized.slice(0, -57) || symbol, issuer)
    : canonicalSorobanTokenId(normalized) ?? normalized;
}

// Repeated identical observations count once. Conflicts cannot be settled by response order.
function indexRows<T extends { id: unknown }>(rows: readonly T[]) {
  const index = new Map<string, T>();
  for (const row of rows) {
    // CoinGecko lists a platform with an empty id. Nothing can reference it.
    if (typeof row.id !== "string" || !row.id) continue;
    if (index.has(row.id) && !isDeepStrictEqual(index.get(row.id), row)) throw new Error("conflicting-duplicate-row");
    index.set(row.id, row);
  }
  return index;
}

export function compareDeployments(coins: readonly RegistryCoin[], list: unknown, platforms: unknown): Comparison {
  if (!Array.isArray(list) || !Array.isArray(platforms) || !platforms.length) throw new Error("coingecko-response-invalid");
  const chainByPlatform = indexRows(platforms.filter(isRecord).map(({ id, name, chain_identifier }) => {
    const slug = resolveDeploymentChainId(String(id).replace(/-hashgraph$/, ""));
    const label = resolveDeploymentChainId(String(name));
    const numeric = chain_identifier == null ? null : resolveDeploymentChainId(String(chain_identifier));
    if (new Set([slug, label, numeric].filter(Boolean)).size > 1) throw new Error("contradictory-chain-id");
    return { id, chain_identifier, chain: chain_identifier == null ? slug ?? label : numeric };
  }));
  const listed = indexRows(list.filter(isRecord).map(({ id, platforms }) => ({ id, platforms })));
  const findings: Finding[] = [];
  const judged = new Set<string>();
  const eligible = coins.filter((coin) => isActive(coin) && coin.geckoId);
  let compared = 0;
  let resolved = 0;
  let unresolved = 0;
  for (const coin of eligible) {
    const rows = listed.get(coin.geckoId!)?.platforms;
    if (!isRecord(rows)) continue;
    for (const [platform, raw] of Object.entries(rows)) {
      const chain = chainByPlatform.get(platform)?.chain;
      const address = typeof raw === "string" ? raw.trim() : "";
      if (!chain || !address) { unresolved++; continue; }
      const subject = `${coin.id}:${platform}`;
      resolved++;
      judged.add(subject);
      judged.add(coin.id);
      const normalized = addressKey(chain, address, coin.symbol);
      const known = coin.contracts?.some((row) => row.chain === chain && addressKey(chain, row.address, coin.symbol) === normalized);
      if (!known) findings.push({ key: differenceKey(subject, normalized), text: `CoinGecko lists ${address}` });
    }
    if (judged.has(coin.id)) compared++;
  }
  const missing = eligible.length - compared;
  return {
    compared, findings, unread: (key) => !judged.has(key.split("#")[0]!),
    mostlyUnread: belowComparisonFloor(compared, eligible.length) || belowComparisonFloor(resolved, resolved + unresolved),
    note: missing || unresolved ? `${missing} coins without a comparison, ${unresolved} platform entries unresolved` : undefined,
  };
}

/** `grossTotal`: `native` is the whole token supply, the same quantity as CoinGecko's `total_supply`. */
type SuppliedRow = PublishedCoin & { grossTotal?: true };

/** False when our figure leaves out reviewed stock or unread deployments, values shares, or covers only part of the coin. */
function countsWholeSupply(id: string, supplySource: string | null | undefined): boolean {
  const plan = REVIEWED_ONCHAIN_SUPPLY_PLANS[id];
  return supplySource === "onchain-total-supply" && !isKinesisWrapperSupplyId(id) && !leavesOutReviewedStock(id)
    && !plan?.excludedBalances && !plan?.unreadableDeployments?.length && !plan?.shareRates;
}

export function readPublishedCoins(data: unknown): SuppliedRow[] {
  if (!isRecord(data) || !Array.isArray(data.peggedAssets) || !isRecord(data._meta)) throw new Error("published-list-invalid");
  if (data._meta.status !== "fresh") throw new Error(`published-list-${String(data._meta.status)}`);
  const { id, supplySource, supplyRestored, supplyUnavailableReason, supplyObservedAt, circulating, circulatingNative } = StablecoinDataOutputSchema.shape;
  const rows = z.array(z.object({ id, supplySource, supplyRestored, supplyUnavailableReason, supplyObservedAt, circulating, circulatingNative }));
  return [...indexRows(rows.parse(data.peggedAssets)).values()].map((coin) => {
    const current = !coin.supplyRestored && !coin.supplyUnavailableReason;
    return {
      id: coin.id,
      usd: current ? getCirculatingRawOrNull(coin) : null,
      native: !current ? null : coin.supplySource?.startsWith("onchain-") ? coin.circulatingNative ?? null : undefined,
      ...(countsWholeSupply(coin.id, coin.supplySource) && { grossTotal: true as const }),
      ...(coin.supplySource === "coingecko-fallback" && {
        listedNative: current && coin.supplyObservedAt != null && isCurrentObservation(coin.supplyObservedAt)
          ? coin.circulatingNative ?? null : null,
      }),
    };
  });
}

/**
 * CoinGecko's circulating figure, or its total where it has no circulating one. A circulating figure above the total
 * contradicts itself. The total then replaces it only against a published whole supply, and the note always says so.
 */
export function compareSupply(coins: readonly RegistryCoin[], published: readonly SuppliedRow[], markets: unknown): Comparison {
  if (!Array.isArray(markets)) throw new Error("coingecko-response-invalid");
  // CoinGecko sends zero or null for a figure it does not have.
  const positive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const reported = indexRows(markets.filter(isRecord).map(({ id, circulating_supply, total_supply }) =>
    ({ id, circulating: positive(circulating_supply), total: positive(total_supply) })));
  const nativeById = indexRows(published);
  const findings: Finding[] = [];
  const judged = new Set<string>();
  const contradictions: string[] = [];
  let compared = 0;
  let missing = 0;
  for (const coin of coins) {
    const row = nativeById.get(coin.id);
    const native = row?.native;
    if (!isActive(coin) || !coin.geckoId || native === undefined) continue;
    const { circulating = null, total = null } = reported.get(coin.geckoId) ?? {};
    const contradictory = circulating !== null && total !== null && circulating > total;
    const substituted = contradictory && row?.grossTotal === true;
    const other = substituted ? total : circulating ?? total;
    if (native === null || !Number.isFinite(native) || native < 0 || other == null) {
      missing += 1;
      continue;
    }
    compared += 1;
    if (contradictory) contradictions.push(`${coin.id} circulating ${amount(circulating)} above total ${amount(total)}, ${
      substituted ? "compared with the total" : "total not used because our supply covers something else"}`);
    const differs = (value: number) => native === 0 || Math.abs(value / native - 1) > SUPPLY_BAND;
    // A total that matches while the replaced figure does not is no proof that an earlier finding is resolved.
    if (!substituted || differs(other) || !differs(circulating)) judged.add(coin.id);
    if (differs(other)) {
      findings.push({ key: coin.id, ...(native > 0 ? { ratio: other / native } : {}), text: `published ${amount(native)} tokens from chain, CoinGecko ${amount(other)}${
        substituted ? ` total (circulating ${amount(circulating)} exceeds it)` : ""}` });
    }
  }
  const notes = [
    missing ? `${missing} coins lack a comparable supply` : "",
    contradictions.length ? `CoinGecko contradicts itself on ${contradictions.length} coins: ${contradictions.join(", ")}` : "",
  ].filter(Boolean);
  return { compared, note: notes.join("; ") || undefined, findings,
    unread: (id) => !judged.has(id), mostlyUnread: belowComparisonFloor(compared, compared + missing) };
}

export function compareYieldSources(coins: readonly RegistryCoin[], rankings: unknown, published: readonly PublishedCoin[]): Comparison {
  if (!isRecord(rankings) || !isRecord(rankings._meta)) throw new Error("yield-rankings-invalid");
  if (rankings._meta.status !== "fresh") throw new Error(`yield-rankings-${String(rankings._meta.status)}`);
  const { id, sourceTvlUsd, sourceRole, yieldType, dataSource } = YieldRankingsResponseSchema.shape.rankings.element.shape;
  const provenance = z.object({ sourceKey: z.string() }).nullish();
  const rows = z.array(z.object({ id, sourceTvlUsd, sourceRole, yieldType, dataSource, provenance })).min(1).parse(rankings.rankings);
  const usdById = indexRows(published);
  const flagsById = new Map(coins.map((coin) => [coin.id, { flags: coin.flags ?? {} }]));
  const findings: Finding[] = [];
  const judged = new Set<string>();
  let compared = 0;
  const holders = indexRows(rows.filter(row => row.sourceRole === "canonical-holder"));
  let eligible = 0;
  for (const row of holders.values()) {
    const supply = usdById.get(row.id)?.usd;
    // A separate deposit such as BOLD's stability pool keeps its own size, which says nothing about the coin's supply.
    if (!isCoinSupplyTvlSource(flagsById.get(row.id), { ...row, sourceKey: row.provenance?.sourceKey })) continue;
    eligible++;
    if (row.sourceTvlUsd == null || supply == null) continue;
    judged.add(row.id);
    compared += 1;
    const ratio = supply === 0 ? (row.sourceTvlUsd === 0 ? 1 : Infinity) : row.sourceTvlUsd / supply;
    if (ratio < YIELD_TVL_RATIO.min || ratio > YIELD_TVL_RATIO.max) {
      findings.push({ key: row.id, text: `yield source holds $${amount(row.sourceTvlUsd)}, coin supply is $${amount(supply)}` });
    }
  }
  return { compared, findings, unread: (id) => !judged.has(id), mostlyUnread: belowComparisonFloor(compared, eligible) };
}

export function findUntrackedSupply(coins: readonly RegistryCoin[], cemetery: readonly CemeteryEntry[], list: unknown): Comparison {
  if (!isRecord(list) || !Array.isArray(list.peggedAssets) || !list.peggedAssets.length) throw new Error("defillama-response-invalid");
  // The registry keeps delisted, frozen and excluded coins, so its ids already carry the listing decisions.
  const known = [...coins, ...cemetery];
  const llamaIds = new Set(known.flatMap((row) => row.llamaId ?? []));
  const geckoIds = new Set(known.flatMap((row) => row.geckoId ?? []));
  const findings: Finding[] = [];
  const judged = new Set(known.flatMap((row) => row.llamaId ? [`defillama-${row.llamaId}`] : []));
  let compared = 0;
  let unpriced = 0;
  const assets = indexRows(list.peggedAssets.filter(isRecord)as Array<Record<string, unknown> & { id: unknown }>);
  for (const row of assets.values()) {
    const usd = getCirculatingRawOrNull(row as Parameters<typeof getCirculatingRawOrNull>[0]);
    if (usd === null) { unpriced += 1; continue; }
    judged.add(`defillama-${row.id}`);
    if (usd < UNTRACKED_MIN_USD) continue;
    compared += 1;
    if (llamaIds.has(String(row.id)) || (typeof row.gecko_id === "string" && geckoIds.has(row.gecko_id))) continue;
    if (cemetery.some((dead) => dead.symbol === row.symbol && dead.name === row.name)) continue;
    const twins = coins.filter((coin) => coin.symbol === row.symbol).map((coin) => coin.id);
    findings.push({ key: `defillama-${row.id}`, text: `${row.name} (${row.symbol}), $${amount(usd)}${twins.length ? `; same symbol as ${twins.join(", ")}` : ""}` });
  }
  return { compared, mostlyUnread: belowComparisonFloor(assets.size - unpriced, assets.size), note: unpriced ? `${unpriced} DefiLlama rows have no supply` : undefined, findings, unread: (key) => !judged.has(key) };
}

export type LinkProbe = (url: string) => Promise<"live" | "dead" | "unverified">;

/** Only 404, 410 and a name that does not resolve prove a dead link. A refusal or an error proves nothing. */
export async function probeLink(url: string, fetchImpl: typeof fetch = fetch): ReturnType<LinkProbe> {
  try {
    const response = await fetchImpl(url, { headers: { "User-Agent": REQUEST_HEADERS["User-Agent"] }, signal: AbortSignal.timeout(15_000) });
    await response.body?.cancel();
    if (response.status === 404 || response.status === 410) return "dead";
    return response.ok ? "live" : "unverified";
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    return isRecord(cause) && cause.code === "ENOTFOUND" ? "dead" : "unverified";
  }
}

export async function checkLinks(coins: readonly RegistryCoin[], probe: LinkProbe = probeLink, retryDelayMs = 30_000): Promise<Comparison> {
  const ownersByUrl = new Map<string, Set<string>>();
  for (const coin of coins.filter(isActive)) {
    for (const { url } of [...coin.links ?? [], ...(coin.notices ?? []).flatMap((notice) => notice.sources ?? [])]) {
      ownersByUrl.set(url, (ownersByUrl.get(url) ?? new Set()).add(coin.id));
    }
  }
  const byHost = Map.groupBy(ownersByUrl.keys(), (url) => new URL(url).host);
  const queue = [...byHost.values()];
  const verdicts = new Map<string, Awaited<ReturnType<LinkProbe>>>();
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let urls = queue.pop(); urls; urls = queue.pop()) for (const url of urls) verdicts.set(url, await probe(url));
  }));
  if (![...verdicts.values()].includes("live")) throw new Error("no-link-answered");
  const suspects = [...verdicts].flatMap(([url, verdict]) => verdict === "dead" ? [url] : []);
  if (suspects.length) await delay(retryDelayMs);
  for (const url of suspects) verdicts.set(url, await probe(url));
  const count = (wanted: string) => [...verdicts.values()].filter((verdict) => verdict === wanted).length;
  return {
    compared: count("live") + count("dead"),
    note: `${count("unverified")} links refused the check or failed and are not counted as dead`,
    findings: suspects.filter((url) => verdicts.get(url) === "dead")
      .map((url) => ({ key: url, text: `dead link on ${[...ownersByUrl.get(url)!].join(", ")}` })),
    unread: (url) => verdicts.get(url) === "unverified",
    // This share stays at 75%. Refusals are unknown, so a run with more of them cannot end clean.
    mostlyUnread: belowComparisonFloor(count("live") + count("dead"), verdicts.size),
  };
}

export async function runSection(
  check: RegistryDriftCheck,
  read: () => Promise<Comparison>,
  now = Date.now(),
  accepted: readonly RegistryDriftAcceptance[] = REGISTRY_DRIFT_ACCEPTED,
  earlier: readonly Finding[] = [],
): Promise<Section> {
  const rows = new Map(accepted.filter((row) => row.check === check).map((row) => [inert(row.key), row]));
  // A reviewed supply gap hides that gap only: a gap of another size or direction is a new finding.
  const hidden = ({ key, ratio }: Finding) => {
    const row = rows.get(key);
    return row !== undefined && now < Date.parse(row.expiresAt)
      && (row.ratio === undefined || (ratio !== undefined && Math.abs(ratio / row.ratio - 1) <= SUPPLY_BAND));
  };
  const kept = (unread: (subject: string) => boolean) => earlier
    .filter((finding) => !hidden(finding) && unread(finding.key))
    .map((finding) => ({ ...finding, kept: true as const }));
  try {
    const { compared, note, findings: found, mostlyUnread, unread = () => mostlyUnread === true || !compared } = await read();
    // Findings can be verified one by one while no subject was compared in full. They stay, and the section stays unread.
    if (!Number.isSafeInteger(compared) || compared < 0 || (!compared && !found.length)) throw new Error("nothing-compared");
    const findings = found.map((finding) => ({ ...finding, key: inert(finding.key), text: inert(finding.text) })).flatMap((finding) => {
      const row = rows.get(finding.key);
      if (!row) return [finding];
      const bound = row.ratio === undefined ? "" : ` at ${row.ratio} times ours`;
      return hidden(finding) ? [] : [{ ...finding, text: `${finding.text}; accepted until ${row.expiresAt}${bound}: ${inert(row.reason)}` }];
    });
    const current = new Set(found.map(({ key }) => inert(key)));
    const retained = kept(unread).filter(({ key }) => !current.has(key));
    return {
      check, compared, note, findings: [...findings, ...retained], accepted: found.length - findings.length,
      ...(!compared ? { unavailable: "no-complete-comparison" } : mostlyUnread ? { unavailable: "too-much-unread" } : {}),
    };
  } catch (error) {
    return { check, compared: 0, accepted: 0, findings: kept(() => true), unavailable: inert(error instanceof Error ? error.message : "read-failed") };
  }
}

/** A verified finding survives a partial read. Incomplete comparisons can never establish a clean report. */
export function driftStatus(sections: readonly Section[]): "clean" | "findings" | "unavailable" {
  if (sections.some((section) => section.findings.length)) return "findings";
  return sections.some((section) => section.unavailable) ? "unavailable" : "clean";
}

const TITLES: Record<RegistryDriftCheck, string> = {
  deployments: "Contracts CoinGecko lists and the registry does not",
  supply: "On-chain supply that differs from CoinGecko by more than 10%",
  yield: "Yield sources far from the coin's own supply",
  "untracked-supply": "DefiLlama stablecoins of $5M or more that Pharos does not track",
  controls: "Proxies, owners and Safes that differ from the recorded controls",
  links: "Dead coin links and notice sources",
  "deployment-chains": "Chains DefiLlama counts and the registry does not cover",
  "listed-supply": "CoinGecko supply that differs from a complete chain read by more than 10%",
};

export function renderDriftReport(sections: readonly Section[], checkedAt: string): string {
  return [
    `Checked ${checkedAt}. A difference is a lead, not proof that the registry is wrong.`,
    "Correct the registry, or add a dated row to `scripts/lib/registry-drift-accepted.ts` with the reason.",
    "",
    ...sections.flatMap((section) => [
      `## ${TITLES[section.check]}`,
      section.unavailable && !section.compared && section.unavailable !== "no-complete-comparison"
        ? `Not read this time (\`${section.unavailable}\`). Earlier findings stay listed.`
        : (section.unavailable ? "Partial read below the coverage floor. " : "")
          + `${section.compared} compared, ${section.findings.length} to review, ${section.accepted} accepted.${section.note ? ` ${section.note}.` : ""}`,
      ...section.findings.map(({ key, text, kept }) => `- \`${key}\`: \`${text}\`${kept ? " (not rechecked)" : ""}`),
      "",
    ]),
  ].join("\n");
}

/** The findings of a report that `renderDriftReport` wrote, read back from the open issue. */
export function parseDriftFindings(body: string): Record<RegistryDriftCheck, Finding[]> {
  const sections = body.split(/^## /m);
  return Object.fromEntries(CHECKS.map((check) => [check, [...(sections.find((section) => section.startsWith(TITLES[check])) ?? "")
    .matchAll(/^- `([^`]+)`: `([^`]+)`/gm)].map(([, key, text]) => ({ key, text }))])) as Record<RegistryDriftCheck, Finding[]>;
}

async function fetchJson(url: string, headers: Record<string, string> = {}, limit?: AbortSignal): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    limit?.throwIfAborted();
    const response = await fetch(url, { headers: { ...REQUEST_HEADERS, ...headers }, redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(limit ? [limit] : [])]) });
    if (response.ok) return response.json();
    await response.body?.cancel();
    if (attempt === 3 || (response.status !== 429 && response.status < 500)) throw new Error(`${new URL(url).host}-http-${response.status}`);
    await delay(60_000, undefined, { signal: limit });
  }
}

async function readRegistryDrift(checks: readonly RegistryDriftCheck[], apiKey: string, openIssue: string): Promise<Section[]> {
  const readLocal = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
  const coins = readLocal<(RegistryCoin & ControlledCoin & SuppliedCoin)[]>("shared/data/stablecoins/coins.generated.json");
  const cemetery = readLocal<CemeteryEntry[]>("shared/data/dead-stablecoins.json");
  const api = (path: string) => {
    if (!apiKey) throw new Error("PHAROS_API_KEY-missing");
    const { url, headers } = buildMaintenanceApiRequest(path, apiKey);
    return fetchJson(url, headers);
  };
  const earlier = parseDriftFindings(openIssue);
  let publishedRead: Promise<PublishedCoin[]> | undefined;
  const published = () => publishedRead ??= Promise.resolve().then(() => api("/api/stablecoins")).then(readPublishedCoins);
  let llamaRead: Promise<unknown> | undefined;
  const llamaList = () => llamaRead ??= fetchJson(`${DEFILLAMA_API}/stablecoins?includePrices=true`);
  const readers: Record<RegistryDriftCheck, () => Promise<Comparison>> = {
    deployments: async () => compareDeployments(coins,
      await fetchJson(`${COINGECKO_API}/coins/list?include_platform=true`), await fetchJson(`${COINGECKO_API}/asset_platforms`)),
    supply: async () => {
      const onChain = new Set((await published()).flatMap((row) => row.native != null ? [row.id] : []));
      const ids = coins.flatMap((coin) => onChain.has(coin.id) && isActive(coin) && coin.geckoId ? [coin.geckoId] : []);
      if (ids.length > 250) throw new Error("coingecko-page-full");
      return compareSupply(coins, await published(),
        await fetchJson(`${COINGECKO_API}/coins/markets?vs_currency=usd&per_page=250&ids=${ids.join(",")}`));
    },
    yield: async () => compareYieldSources(coins, await api("/api/yield-rankings"), await published()),
    "untracked-supply": async () => findUntrackedSupply(coins, cemetery, await llamaList()),
    controls: () => compareControls(coins.filter(isActive), earlier.controls),
    links: () => checkLinks(coins),
    "deployment-chains": async () => {
      const list = await llamaList();
      // Throttled detail reads share one budget so the rest of the report can still run.
      const limit = AbortSignal.timeout(120_000);
      return compareDeploymentChains(coins, list, (id) => fetchJson(`${DEFILLAMA_API}/stablecoin/${id}`, {}, limit));
    },
    "listed-supply": async () => compareListedSupply(coins, await published(), { band: SUPPLY_BAND, earlier: earlier["listed-supply"] }),
  };
  // Keep the two high-volume on-chain scans sequential so their per-provider
  // limits hold, while independent sources overlap. Preserve report order.
  const run = (check: RegistryDriftCheck) => runSection(check, readers[check], Date.now(), REGISTRY_DRIFT_ACCEPTED, earlier[check]);
  const controls = checks.includes("controls") ? run("controls") : undefined;
  return Promise.all(checks.map(async (check) => {
    if (check === "controls" && controls) return controls;
    if (check === "listed-supply") await controls;
    return run(check);
  }));
}

const usage = "Usage: npm run check:registry-drift -- [--only <check>] [--report <json-path>] [--body <markdown-path>] [--open-issue <markdown-path>]\n"
  + `Checks: ${CHECKS.join(", ")}. supply, yield and listed-supply need PHAROS_API_KEY.\n`
  + "Prints counts only; findings go to --body and --report. --open-issue keeps its findings that could not be read again.\n"
  + "Read-only. Exits 0 when clean or with findings, 1 when nothing was found but a read failed, 2 on usage errors.";

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    help: { type: "boolean", short: "h" }, only: { type: "string" }, report: { type: "string" }, body: { type: "string" },
    "open-issue": { type: "string" },
  } });
  if (values.help) { console.log(usage); return; }
  const only = CHECKS.find((check) => check === values.only);
  if (values.only !== undefined && !only) throw new CliUsageError(`Unknown check: ${String(values.only)}`);
  const openIssue = values["open-issue"];
  const sections = await readRegistryDrift(only ? [only] : CHECKS, process.env.PHAROS_API_KEY ?? "",
    typeof openIssue === "string" ? readFileSync(openIssue, "utf8") : "");
  const status = driftStatus(sections);
  const body = renderDriftReport(sections, new Date().toISOString());
  for (const { check, compared, findings, accepted, unavailable } of sections) {
    const count = unavailable === "no-complete-comparison" ? "partial read, 0 complete" : unavailable ? "not read" : `${compared} compared`;
    console.log(`${check}: ${count}, ${findings.length} to review, ${accepted} accepted`);
  }
  if (typeof values.report === "string") writeFileResolved(values.report, `${JSON.stringify({ status, sections }, null, 2)}\n`);
  if (typeof values.body === "string") writeFileResolved(values.body, body);
  if (status === "unavailable") process.exitCode = 1;
}, { usage });
