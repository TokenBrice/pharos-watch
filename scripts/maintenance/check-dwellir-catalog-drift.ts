import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { DWELLIR_CHAINS, dwellirRpcUrl } from "@shared/lib/dwellir-chains";
import { DWELLIR_NATIVE_ENDPOINTS } from "@shared/lib/dwellir-native-endpoints";
import { CHAIN_META } from "@shared/types/chain-identity";
import { assertCliUsage, parseStrictCliArgs, requireCliString, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const USAGE = `npm run ops:dwellir-audit -- [--mode catalog-drift] [--catalog-file <path>] [--fail-on-drift]
npm run ops:dwellir-audit -- --mode reconcile-usage [--use-cli-token]
Catalog files contain an array of v3 network details (including endpoints).
Usage reads DWELLIR_TOKEN or, with --use-cli-token, dwellir auth token. Read-only JSON output.`;
const API = "https://dashboard.dwellir.com/marly-api";
const CATALOG = "/v3/networks";
const ORG = "/v4/organization";
const count = z.number().int().nonnegative();
const network = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  chain_id: count.nullish(),
  networks: z.array(z.object({ chain_id: count.nullish(), network_label: z.string() })).default([]),
  endpoints: z.array(z.object({
    fqdn: z.string().regex(/^[a-z0-9.-]+\.dwellir\.com$/),
    network_label: z.string().optional(),
    routes: z.array(z.object({ node_type: z.string().nullish() })).default([]),
  })).optional(),
});
type Network = z.infer<typeof network>;
const registry = [
  ...DWELLIR_CHAINS.map(entry => ({
    chainId: entry.chainId, host: new URL(dwellirRpcUrl(entry)).hostname, recent: entry.stateHistory === "recent",
  })),
  ...DWELLIR_NATIVE_ENDPOINTS.map(entry => ({
    chainId: entry.network, host: new URL(entry.baseUrl).hostname, recent: false,
  })),
];

async function request(path: string, token?: string, body?: object) {
  const response = await fetch(API + path, {
    method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: token ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : {},
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Dwellir HTTP ${response.status}`);
  }
  return { data: await response.json() as unknown, more: response.headers.get("X-Analytics-Has-More") === "true" };
}

function isMainnet(label: string) {
  return /mainnet|^one$/i.test(label);
}

function matchChain(row: Network) {
  const ids = [row.chain_id, ...row.networks.filter(n => isMainnet(n.network_label)).map(n => n.chain_id)];
  return Object.keys(CHAIN_META).find(id => {
    const meta = CHAIN_META[id];
    return meta.evmChainId !== null && ids.includes(meta.evmChainId);
  }) ?? (Object.hasOwn(CHAIN_META, row.slug) ? row.slug : null);
}

export async function catalogDrift(file?: string) {
  const raw: unknown = file ? JSON.parse(await readFile(file, "utf8")) : (await request(CATALOG)).data;
  const rows = z.array(network).parse(raw);
  if (!file && !rows.length) throw new Error("Empty Dwellir network index");
  const known = new Map(registry.map(entry => [entry.chainId, entry]));
  const missingHosts: string[] = [];
  const namingDrift = [];
  const archiveUpgrades = [];
  const newlySupported = [];
  const unverifiedHosts = [];
  for (const row of rows) {
    const chainId = matchChain(row);
    if (!chainId) continue;
    const current = known.get(chainId);
    known.delete(chainId);
    // The index lists networks, not node FQDNs. Never infer a host from a slug.
    const details = file || row.endpoints ? row : network.parse((await request(`${CATALOG}/${row.slug}`)).data);
    if (details.slug !== row.slug || (!file && !details.endpoints)) throw new Error("Missing network details");
    if (!details.endpoints) {
      if (current) unverifiedHosts.push(current.host);
      continue;
    }
    const endpoints = details.endpoints.filter(e => !e.network_label || isMainnet(e.network_label));
    const hosts = endpoints.map(e => e.fqdn);
    if (!current) {
      if (hosts.length) newlySupported.push({ chainId, type: CHAIN_META[chainId].type, hosts });
      continue;
    }
    if (!hosts.includes(current.host)) {
      missingHosts.push(current.host);
      if (hosts.length) namingDrift.push({ chainId, host: current.host, alternatives: hosts });
    }
    if (current.recent) {
      const archives = endpoints.filter(e => e.fqdn.includes("-archive.") || e.routes.some(r => r.node_type === "archive"));
      if (archives.length) archiveUpgrades.push({ chainId, hosts: archives.map(e => e.fqdn) });
    }
  }
  for (const entry of known.values()) missingHosts.push(entry.host);
  return { missingHosts, namingDrift, archiveUpgrades, newlySupported, unverifiedHosts };
}

const usageRow = z.object({
  api_key_id: count.nullish(), api_key: z.string().nullish(), domain: z.string(), method: z.string(), requests: count, responses: count,
});
const facets = z.object({
  fqdns: z.array(z.object({ fqdn: z.string(), count })),
  rpc_methods: z.array(z.object({ rpc_method: z.string(), count })),
  partial_failures: z.array(z.string()).nullish(),
});

async function reconcileUsage(token: string) {
  const now = new Date();
  const window = { start_time: new Date(now.getTime() - 7 * 86_400_000).toISOString(), end_time: now.toISOString() };
  const monthly = z.object({ total_requests: count, total_responses: count })
    .parse((await request(`${ORG}/analytics/monthly_summary`, token)).data);
  const keys = new Map<string, string>();
  const groups = new Map<string, { key: string; domain: string; method: string; requests: number; responses: number }>();
  // Only retain endpoint and method labels, never key values, names, origins or raw errors.
  const safe = (value: string) => /^[\w.-]{1,120}$/.test(value)
    && !/bearer|token|secret|api[_-]?key|ph_live_|[a-f\d]{8}-[a-f\d]{4}-|[a-z\d]{32}/i.test(value)
    && !value.includes(token) && !keys.has(value) ? value : "[redacted]";
  const limit = 10_000;
  for (let offset = 0; ; offset += limit) {
    const page = await request(`${ORG}/analytics`, token, { ...window, interval: "day", limit, offset });
    const rows = z.array(usageRow).parse(page.data);
    for (const row of rows) {
      if (row.api_key && !keys.has(row.api_key)) keys.set(row.api_key, `anonymous-${keys.size + 1}`);
      const key = row.api_key_id != null ? `id-${row.api_key_id}` : row.api_key ? keys.get(row.api_key)! : "unknown";
      const domain = safe(row.domain);
      const method = safe(row.method);
      const id = JSON.stringify([key, domain, method]);
      const group = groups.get(id) ?? { key, domain, method, requests: 0, responses: 0 };
      group.requests += row.requests;
      group.responses += row.responses;
      groups.set(id, group);
    }
    if (!page.more) break;
    if (rows.length !== limit) throw new Error("Incomplete usage page");
  }
  const errors = facets.parse((await request(`${ORG}/logs/error-facets`, token, window)).data);
  if (errors.partial_failures?.length) throw new Error("Incomplete error facets");
  return {
    monthly, window, usage: [...groups.values()],
    errors: {
      fqdns: errors.fqdns.map(({ fqdn, count }) => ({ fqdn: safe(fqdn), count })),
      methods: errors.rpc_methods.map(({ rpc_method, count }) => ({ method: safe(rpc_method), count })),
    },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseStrictCliArgs(argv, { options: {
    mode: { type: "string" }, "catalog-file": { type: "string" },
    "fail-on-drift": { type: "boolean" }, "use-cli-token": { type: "boolean" },
  } });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const mode = values.mode ?? "catalog-drift";
  assertCliUsage(mode === "catalog-drift" || mode === "reconcile-usage", "Invalid --mode");
  const file = values["catalog-file"] === undefined ? undefined : requireCliString(values["catalog-file"], "--catalog-file");
  assertCliUsage(mode === "reconcile-usage" || !values["use-cli-token"], "--use-cli-token requires reconcile-usage");
  assertCliUsage(mode === "catalog-drift" || (!file && !values["fail-on-drift"]), "Catalog options require catalog-drift");
  if (mode === "catalog-drift") {
    const result = await catalogDrift(file);
    process.stdout.write(JSON.stringify({ mode, ...result }, null, 2) + "\n");
    if (values["fail-on-drift"] && result.missingHosts.length) process.exitCode = 1;
    return;
  }
  try {
    const token = values["use-cli-token"]
      ? execFileSync("dwellir", ["auth", "token"], { encoding: "utf8", stdio: "pipe", timeout: 10_000 }).trim()
      : process.env.DWELLIR_TOKEN?.trim();
    if (!token || /\s/.test(token)) throw new Error("Missing token");
    const result = await reconcileUsage(token);
    process.stdout.write(JSON.stringify({ mode, ...result }, null, 2) + "\n");
  } catch {
    // CLI failures and vendor response bodies can contain credentials.
    throw new Error("Dwellir usage unavailable. Check DWELLIR_TOKEN or CLI authentication and Platform API availability.");
  }
}

runDirectCli(import.meta.url, main, { usage: USAGE });
