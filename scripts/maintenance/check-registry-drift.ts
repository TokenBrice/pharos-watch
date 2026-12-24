import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeDeploymentAddress, resolveDeploymentChainId } from "@shared/lib/deployment-resolver";
import { canonicalSorobanTokenId } from "@shared/lib/dex-soroban-identity";
import { API_ORIGIN } from "@shared/lib/runtime-origins";
import { getCirculatingRawOrNull } from "@shared/lib/supply";
import { isRecord } from "@shared/lib/type-guards";
import { StablecoinDataOutputSchema } from "@shared/types/supply";
import { YieldRankingsResponseSchema } from "@shared/types/yield";
import { z } from "zod";
import { CliUsageError, parseStrictCliArgs, runDirectCli, writeFileResolved } from "../lib/cli-args.mjs";
import { REGISTRY_DRIFT_ACCEPTED, type RegistryDriftAcceptance } from "../lib/registry-drift-accepted";

const CHECKS = ["deployments", "supply", "yield", "untracked-supply", "links"] as const;
export type RegistryDriftCheck = (typeof CHECKS)[number];

/** CoinGecko supply may differ from ours by this share before it is reported. */
const SUPPLY_BAND = 0.1;
/** A source that pays every holder should hold a comparable amount to the coin's own supply. */
const YIELD_TVL_RATIO = { min: 0.2, max: 5 } as const;
const UNTRACKED_MIN_USD = 5_000_000;
const COINGECKO_API = "https://api.coingecko.com/api/v3";
const DEFILLAMA_LIST = "https://stablecoins.llama.fi/stablecoins?includePrices=true";
const REQUEST_HEADERS = { Accept: "application/json", "User-Agent": "registry-drift-check/1" };

export interface Finding { key: string; text: string }
interface Comparison { compared: number; note?: string; findings: Finding[] }
export interface Section extends Comparison { check: RegistryDriftCheck; accepted: number; unavailable?: string }

export interface RegistryCoin {
  id: string;
  symbol: string;
  status?: string;
  geckoId?: string;
  llamaId?: string;
  contracts?: readonly { chain: string; address: string }[];
  links?: readonly { url: string }[];
  notices?: readonly { sources?: readonly { url: string }[] }[];
}
interface CemeteryEntry { name: string; symbol: string; llamaId?: string; geckoId?: string }

const isActive = (coin: RegistryCoin) => (coin.status ?? "active") === "active";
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

export function compareDeployments(coins: readonly RegistryCoin[], list: unknown, platforms: unknown): Comparison {
  if (!Array.isArray(list) || !Array.isArray(platforms)) throw new Error("coingecko-response-invalid");
  const chainByPlatform = new Map(platforms.filter(isRecord).map((row) => [String(row.id),
    (typeof row.chain_identifier === "number" ? resolveDeploymentChainId(String(row.chain_identifier)) : null)
      ?? resolveDeploymentChainId(String(row.id).replace(/-hashgraph$/, "")) ?? resolveDeploymentChainId(String(row.name))]));
  const listed = new Map(list.filter(isRecord).map((row) => [row.id, row.platforms]));
  const findings: Finding[] = [];
  let compared = 0;
  let absent = 0;
  for (const coin of coins) {
    if (!isActive(coin) || !coin.geckoId) continue;
    const rows = listed.get(coin.geckoId);
    if (!isRecord(rows)) { absent += 1; continue; }
    compared += 1;
    const contracts = coin.contracts ?? [];
    for (const [platform, address] of Object.entries(rows)) {
      if (typeof address !== "string" || !address) continue;
      const chain = chainByPlatform.get(platform) ?? null;
      const known = chain === null
        ? contracts.some((row) => row.address.toLowerCase() === address.toLowerCase())
        : contracts.some((row) => row.chain === chain && addressKey(chain, row.address, coin.symbol) === addressKey(chain, address, coin.symbol));
      if (!known) findings.push({ key: `${coin.id}:${platform}`, text: `CoinGecko lists ${address}` });
    }
  }
  return { compared, note: absent ? `${absent} CoinGecko ids are missing from its list` : undefined, findings };
}

interface PublishedCoin { id: string; native: number | null; usd: number | null }

export function readPublishedCoins(data: unknown): PublishedCoin[] {
  if (!isRecord(data) || !Array.isArray(data.peggedAssets) || !isRecord(data._meta)) throw new Error("published-list-invalid");
  if (data._meta.status !== "fresh") throw new Error(`published-list-${String(data._meta.status)}`);
  const { id, supplySource, supplyRestored, supplyUnavailableReason, circulating, circulatingNative } = StablecoinDataOutputSchema.shape;
  const rows = z.array(z.object({ id, supplySource, supplyRestored, supplyUnavailableReason, circulating, circulatingNative }));
  return rows.parse(data.peggedAssets).map((coin) => {
    const current = !coin.supplyRestored && !coin.supplyUnavailableReason;
    return {
      id: coin.id,
      usd: current ? getCirculatingRawOrNull(coin) : null,
      native: current && coin.supplySource?.startsWith("onchain-") ? coin.circulatingNative ?? null : null,
    };
  });
}

export function compareSupply(coins: readonly RegistryCoin[], published: readonly PublishedCoin[], markets: unknown): Comparison {
  if (!Array.isArray(markets)) throw new Error("coingecko-response-invalid");
  // CoinGecko sends zero or null for a figure it does not have.
  const positive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const reported = new Map(markets.filter(isRecord).map((row) => [row.id, positive(row.circulating_supply) ?? positive(row.total_supply)]));
  const nativeById = new Map(published.map((row) => [row.id, row.native]));
  const findings: Finding[] = [];
  let compared = 0;
  let missing = 0;
  for (const coin of coins) {
    const native = nativeById.get(coin.id);
    if (!isActive(coin) || !coin.geckoId || !native) continue;
    const other = reported.get(coin.geckoId);
    if (!other) { missing += 1; continue; }
    compared += 1;
    if (Math.abs(other / native - 1) > SUPPLY_BAND) {
      findings.push({ key: coin.id, text: `published ${amount(native)} tokens from chain, CoinGecko ${amount(other)}` });
    }
  }
  return { compared, note: missing ? `${missing} coins have no CoinGecko supply` : undefined, findings };
}

export function compareYieldSources(rankings: unknown, published: readonly PublishedCoin[]): Comparison {
  if (!isRecord(rankings)) throw new Error("yield-rankings-invalid");
  const { id, sourceTvlUsd, sourceRole } = YieldRankingsResponseSchema.shape.rankings.element.shape;
  const rows = z.array(z.object({ id, sourceTvlUsd, sourceRole })).min(1).parse(rankings.rankings);
  const usdById = new Map(published.map((row) => [row.id, row.usd]));
  const findings: Finding[] = [];
  let compared = 0;
  for (const row of rows) {
    const supply = usdById.get(row.id);
    if (row.sourceRole !== "canonical-holder" || row.sourceTvlUsd === null || !supply) continue;
    compared += 1;
    const ratio = row.sourceTvlUsd / supply;
    if (ratio < YIELD_TVL_RATIO.min || ratio > YIELD_TVL_RATIO.max) {
      findings.push({ key: row.id, text: `yield source holds $${amount(row.sourceTvlUsd)}, coin supply is $${amount(supply)}` });
    }
  }
  return { compared, findings };
}

export function findUntrackedSupply(coins: readonly RegistryCoin[], cemetery: readonly CemeteryEntry[], list: unknown): Comparison {
  if (!isRecord(list) || !Array.isArray(list.peggedAssets) || !list.peggedAssets.length) throw new Error("defillama-response-invalid");
  // The registry keeps delisted, frozen and excluded coins, so its ids already carry the listing decisions.
  const known = [...coins, ...cemetery];
  const llamaIds = new Set(known.flatMap((row) => row.llamaId ?? []));
  const geckoIds = new Set(known.flatMap((row) => row.geckoId ?? []));
  const findings: Finding[] = [];
  let compared = 0;
  let unpriced = 0;
  for (const row of list.peggedAssets.filter(isRecord)) {
    const usd = getCirculatingRawOrNull(row as Parameters<typeof getCirculatingRawOrNull>[0]);
    if (usd === null) { unpriced += 1; continue; }
    if (usd < UNTRACKED_MIN_USD) continue;
    compared += 1;
    if (llamaIds.has(String(row.id)) || (typeof row.gecko_id === "string" && geckoIds.has(row.gecko_id))) continue;
    if (cemetery.some((dead) => dead.symbol === row.symbol && dead.name === row.name)) continue;
    const twins = coins.filter((coin) => coin.symbol === row.symbol).map((coin) => coin.id);
    findings.push({ key: `defillama-${row.id}`, text: `${row.name} (${row.symbol}), $${amount(usd)}${twins.length ? `; same symbol as ${twins.join(", ")}` : ""}` });
  }
  return { compared, note: unpriced ? `${unpriced} DefiLlama rows have no supply` : undefined, findings };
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
  };
}

export async function runSection(
  check: RegistryDriftCheck,
  read: () => Promise<Comparison>,
  now = Date.now(),
  accepted: readonly RegistryDriftAcceptance[] = REGISTRY_DRIFT_ACCEPTED,
): Promise<Section> {
  try {
    const result = await read();
    const rows = new Map(accepted.filter((row) => row.check === check).map((row) => [row.key, row]));
    const findings = result.findings.flatMap((finding) => {
      const row = rows.get(finding.key);
      if (!row) return [finding];
      return now < Date.parse(row.expiresAt) ? [] : [{ ...finding, text: `${finding.text}; accepted until ${row.expiresAt}: ${row.reason}` }];
    });
    return { ...result, check, findings, accepted: result.findings.length - findings.length };
  } catch (error) {
    return { check, compared: 0, accepted: 0, findings: [], unavailable: error instanceof Error ? error.message : "read-failed" };
  }
}

/** An unread section can neither open nor close the issue. */
export function driftStatus(sections: readonly Section[]): "clean" | "findings" | "unavailable" {
  if (sections.some((section) => section.findings.length)) return "findings";
  return sections.some((section) => section.unavailable) ? "unavailable" : "clean";
}

const TITLES: Record<RegistryDriftCheck, string> = {
  deployments: "Contracts CoinGecko lists and the registry does not",
  supply: "On-chain supply that differs from CoinGecko by more than 10%",
  yield: "Yield sources far from the coin's own supply",
  "untracked-supply": "DefiLlama stablecoins of $5M or more that Pharos does not track",
  links: "Dead coin links and notice sources",
};

export function renderDriftReport(sections: readonly Section[], checkedAt: string): string {
  return [
    `Checked ${checkedAt}. A difference is a lead, not proof that the registry is wrong.`,
    "Correct the registry, or add a dated row to `scripts/lib/registry-drift-accepted.ts` with the reason.",
    "",
    ...sections.flatMap((section) => [
      `## ${TITLES[section.check]}`,
      section.unavailable
        ? `Not read this time (\`${section.unavailable.slice(0, 200)}\`). Earlier findings may still stand.`
        : `${section.compared} compared, ${section.findings.length} to review, ${section.accepted} accepted.${section.note ? ` ${section.note}.` : ""}`,
      ...section.findings.map((finding) => `- \`${finding.key}\`: ${finding.text}`),
      "",
    ]),
  ].join("\n");
}

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, { headers: { ...REQUEST_HEADERS, ...headers }, redirect: "error", signal: AbortSignal.timeout(60_000) });
    if (response.ok) return response.json();
    await response.body?.cancel();
    if (attempt === 3 || (response.status !== 429 && response.status < 500)) throw new Error(`${new URL(url).host}-http-${response.status}`);
    await delay(60_000);
  }
}

async function readRegistryDrift(checks: readonly RegistryDriftCheck[], apiKey: string): Promise<Section[]> {
  const readLocal = <T>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
  const coins = readLocal<RegistryCoin[]>("shared/data/stablecoins/coins.generated.json");
  const cemetery = readLocal<CemeteryEntry[]>("shared/data/dead-stablecoins.json");
  const api = (path: string) => {
    if (!apiKey) throw new Error("PHAROS_API_KEY-missing");
    return fetchJson(`${API_ORIGIN}${path}`, { "X-API-Key": apiKey });
  };
  let publishedRead: Promise<PublishedCoin[]> | undefined;
  const published = () => publishedRead ??= Promise.resolve().then(() => api("/api/stablecoins")).then(readPublishedCoins);
  const readers: Record<RegistryDriftCheck, () => Promise<Comparison>> = {
    deployments: async () => compareDeployments(coins,
      await fetchJson(`${COINGECKO_API}/coins/list?include_platform=true`), await fetchJson(`${COINGECKO_API}/asset_platforms`)),
    supply: async () => {
      const onChain = new Set((await published()).flatMap((row) => row.native ? [row.id] : []));
      const ids = coins.flatMap((coin) => onChain.has(coin.id) && isActive(coin) && coin.geckoId ? [coin.geckoId] : []);
      if (ids.length > 250) throw new Error("coingecko-page-full");
      return compareSupply(coins, await published(),
        await fetchJson(`${COINGECKO_API}/coins/markets?vs_currency=usd&per_page=250&ids=${ids.join(",")}`));
    },
    yield: async () => compareYieldSources(await api("/api/yield-rankings"), await published()),
    "untracked-supply": async () => findUntrackedSupply(coins, cemetery, await fetchJson(DEFILLAMA_LIST)),
    links: () => checkLinks(coins),
  };
  const sections: Section[] = [];
  for (const check of checks) sections.push(await runSection(check, readers[check]));
  return sections;
}

const usage = "Usage: npm run check:registry-drift -- [--only <check>] [--report <json-path>] [--body <markdown-path>]\n"
  + `Checks: ${CHECKS.join(", ")}. supply and yield need PHAROS_API_KEY.\n`
  + "Read-only. Exits 0 when clean or with findings, 1 when nothing was found but a read failed, 2 on usage errors.";

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {
    help: { type: "boolean", short: "h" }, only: { type: "string" }, report: { type: "string" }, body: { type: "string" },
  } });
  if (values.help) { console.log(usage); return; }
  const only = CHECKS.find((check) => check === values.only);
  if (values.only !== undefined && !only) throw new CliUsageError(`Unknown check: ${String(values.only)}`);
  const sections = await readRegistryDrift(only ? [only] : CHECKS, process.env.PHAROS_API_KEY ?? "");
  const status = driftStatus(sections);
  const body = renderDriftReport(sections, new Date().toISOString());
  console.log(body);
  if (typeof values.report === "string") writeFileResolved(values.report, `${JSON.stringify({ status, sections }, null, 2)}\n`);
  if (typeof values.body === "string") writeFileResolved(values.body, body);
  if (status === "unavailable") process.exitCode = 1;
}, { usage });
