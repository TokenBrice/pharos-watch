import { loadRepoEnvLocal } from "../lib/env-local";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { createPublicClient, ExecutionRevertedError, fallback, http, InvalidParamsRpcError } from "viem";
import type { Transport } from "viem";
import { arbitrum, bsc, mainnet, polygon } from "viem/chains";
import { z } from "zod";
import { FailureScenariosByIdSchema } from "@shared/lib/failure-scenarios";
import { FAILURE_SCENARIO_CHECKS } from "../lib/failure-scenario-checks";
import type {
  ScenarioCheckContext, ScenarioCheckVerdict, ScenarioDocument, ScenarioDocumentBaselines,
} from "../lib/failure-scenario-checks/context";
import {
  assertCliUsage, parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";

const USAGE = `Usage: npm run verify:failure-scenarios -- [--coin <id>] [--block <n>] [--json]
       npm run verify:failure-scenarios -- --coin <id> --refresh-documents --source-id <id[,id...]> --expect-fingerprint <id=sha256> [--expect-fingerprint ...]
Read-only monthly drift report; never edits or approves scenarios.
Default: every registered coin, including drafts, pinned to each chain's head at startup.
--block pins the same numeric height on every required chain (heights are chain-local).
--refresh-documents records reviewed source fingerprints for exactly the selected sources of one coin.
  --source-id names the reviewed document sources; every other baseline entry stays unchanged.
  --expect-fingerprint binds each selected source to the contentHash the maintainer reviewed (repeat per source).
  If any selected document is unavailable or now fetches with a different contentHash, nothing is written (exit 1).
Exit 0: no changed path-breaking (invalidates) falsifier and no unchecked falsifier (unavailable still needs human review).
Exit 1: changed path-breaking falsifier, unchecked falsifier or runtime error; 2: usage error.
Changed re-pin triggers, figures, observations and document watches are informational and never fail the run.
RPC_URLS_<chainId>/RPC_URL_<chainId> configure ordered providers; RPC_URLS/RPC_URL apply to Ethereum.
ALCHEMY_API_KEY, when set, adds Alchemy after any configured provider and before the public defaults.`;

const DOCUMENT_PATH = resolve("shared/data/failure-scenario-documents.json");
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const documentSchema = z.object({
  sourceId: z.string(), url: z.url(), publisher: z.string(), fetchedAt: z.iso.datetime(),
  fingerprint: z.object({
    contentHash: sha256Schema, lastModified: z.string().nullable(),
    etag: z.string().nullable(), revision: z.string().nullable(),
    fileHash: sha256Schema.optional(),
  }).optional(),
  normalizedText: z.string().optional(), unavailableReason: z.string().optional(),
}).strict();
const baselinesSchema = z.record(z.string(), z.record(z.string(), z.array(documentSchema)));
const dedupedBaselinesSchema = z.object({
  texts: z.record(sha256Schema, z.string()),
  baselines: baselinesSchema,
}).strict();

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function readScenarioDocumentBaselines(filePath = DOCUMENT_PATH): ScenarioDocumentBaselines {
  if (!existsSync(filePath)) return {};
  const { texts, baselines } = dedupedBaselinesSchema.parse(JSON.parse(readFileSync(filePath, "utf8")));
  for (const [hash, text] of Object.entries(texts)) {
    const actual = sha256Utf8(text);
    if (actual !== hash) {
      throw new Error(`Text hash mismatch for ${hash} (computed ${actual})`);
    }
  }
  const referencedHashes = new Set<string>();
  const hydrated: ScenarioDocumentBaselines = {};
  for (const [coinId, checks] of Object.entries(baselines)) {
    const coinChecks: Record<string, ScenarioDocument[]> = {};
    for (const [checkId, documents] of Object.entries(checks)) {
      coinChecks[checkId] = documents.map((document) => {
        if (document.normalizedText !== undefined) {
          throw new Error(`Inline normalizedText is not allowed on disk for ${coinId}.${checkId}.${document.sourceId}`);
        }
        if (!document.fingerprint) return document;
        const hash = document.fingerprint.contentHash;
        const sharedText = Object.hasOwn(texts, hash) ? texts[hash] : undefined;
        if (sharedText === undefined) {
          throw new Error(`Missing deduplicated text for ${coinId}.${checkId}.${document.sourceId} (${hash})`);
        }
        referencedHashes.add(hash);
        return { ...document, normalizedText: sharedText };
      });
    }
    hydrated[coinId] = coinChecks;
  }
  const orphanHashes = Object.keys(texts).filter((hash) => !referencedHashes.has(hash)).sort();
  if (orphanHashes.length > 0) {
    throw new Error(`Orphan deduplicated text key(s) not referenced by any baseline: ${orphanHashes.join(", ")}`);
  }
  return hydrated;
}

export function serializeScenarioDocumentBaselines(baselines: ScenarioDocumentBaselines): string {
  const textsByHash = new Map<string, string>();
  const compacted: ScenarioDocumentBaselines = {};
  for (const [coinId, checks] of Object.entries(baselines)) {
    const coinChecks: Record<string, ScenarioDocument[]> = {};
    for (const [checkId, documents] of Object.entries(checks)) {
      coinChecks[checkId] = documents.map((document) => {
        if (!document.fingerprint) {
          if (document.normalizedText !== undefined) {
            throw new Error(`Unexpected normalizedText without fingerprint for ${coinId}.${checkId}.${document.sourceId}`);
          }
          return document;
        }
        const hash = document.fingerprint.contentHash;
        if (document.normalizedText === undefined) {
          throw new Error(`Missing normalizedText for fingerprinted document ${coinId}.${checkId}.${document.sourceId} (${hash})`);
        }
        const actual = sha256Utf8(document.normalizedText);
        if (actual !== hash) {
          throw new Error(`Content hash mismatch for ${coinId}.${checkId}.${document.sourceId}: expected ${hash}, computed ${actual}`);
        }
        const existing = textsByHash.get(hash);
        if (existing !== undefined && existing !== document.normalizedText) {
          throw new Error(`Content hash collision for ${hash} when serializing ${coinId}.${checkId}.${document.sourceId}`);
        }
        textsByHash.set(hash, document.normalizedText);
        const { normalizedText: _normalizedText, ...rest } = document;
        return rest;
      });
    }
    compacted[coinId] = coinChecks;
  }
  const texts: Record<string, string> = {};
  for (const hash of [...textsByHash.keys()].sort()) {
    const text = textsByHash.get(hash)!;
    const actual = sha256Utf8(text);
    if (actual !== hash) {
      throw new Error(`Text hash mismatch when writing texts[${hash}] (computed ${actual})`);
    }
    texts[hash] = text;
  }
  return `${JSON.stringify({ texts, baselines: compacted }, null, 2)}\n`;
}
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => { window: { document: Document; close(): void } };
};

/** Decode entities without running scripts. Attributes (nonces, build/asset URLs,
 * session tokens and cache-busters) are never text; retain substantive printed dates. */
export function documentText(html: string): string {
  const dom = new JSDOM(html);
  try {
    const document = dom.window.document;
    document.querySelectorAll('script, style, noscript, template, nav, header, footer, svg, [hidden], [style*="display:none"], [style*="display: none"], .w-condition-invisible, ix\\:hidden').forEach((node) => node.remove());
    const root = document.querySelector("main") ?? document.body;
    const blocks: Record<string, true> = { P: true, DIV: true, SECTION: true, ARTICLE: true, BR: true, LI: true, TR: true, TD: true, TH: true, H1: true, H2: true, H3: true, H4: true, H5: true, H6: true };
    function text(node: Node): string {
      if (node.nodeType === 3) return node.textContent ?? "";
      const parts = Array.from(node.childNodes, text).join("");
      return blocks[node.nodeName] ? ` ${parts} ` : parts;
    }
    return normalizeText(text(root));
  } finally {
    dom.window.close();
  }
}

function normalizeText(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

/** Only printed revision markers/dates, never a date inferred from the record label. */
function documentRevision(text: string, sourceId: string): string | null {
  const date = "(?:[A-Z][a-z]+ \\d{1,2},? \\d{4}|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}/\\d{1,2}/\\d{4})";
  const revisions = text.match(new RegExp(`(?:last (?:update(?:d)?|modified|revised)|revision(?: date)?|version)\\s*[:–-]?\\s*${date}`, "gi"));
  if (revisions?.length) return [...new Set(revisions)].join("; ");
  const effective = text.slice(0, 2000).match(new RegExp(`effective(?: date)?\\s*[:–-]?\\s*(?:as of\\s+)?${date}`, "i"));
  if (effective) return effective[0];
  // The examination's printed signing date is the final full date, not an
  // earlier reserve measurement date; do not label arbitrary filing dates revisions.
  if (sourceId === "reserve-examination") return text.match(new RegExp(date, "g"))?.at(-1) ?? null;
  return null;
}

async function fetchDocument(sourceId: string, url: string, publisher: string): Promise<ScenarioDocument> {
  const document: ScenarioDocument = { sourceId, url, publisher, fetchedAt: new Date().toISOString() };
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(30_000),
      headers: { "User-Agent": "Pharos scenario document verification (https://pharos.watch)", Accept: "text/html, application/pdf, text/plain" },
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Publisher returned HTTP ${response.status} ${response.statusText}${response.status === 403 || response.status === 429 ? "; automated access is blocked or rate-limited; human retrieval required" : ""}`); }
    const contentType = response.headers.get("content-type") ?? "";
    const bytes = Buffer.from(await response.arrayBuffer());
    let text: string;
    if (contentType.includes("application/pdf") || bytes.subarray(0, 5).toString() === "%PDF-") {
      try {
        text = normalizeText(execFileSync("pdftotext", ["-layout", "-", "-"], { input: bytes, encoding: "utf8", timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }));
      } catch (error) {
        throw new Error(`PDF text extraction failed (requires pdftotext from Poppler): ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (contentType.includes("text/html")) {
      text = documentText(bytes.toString("utf8"));
    } else if (contentType.includes("text/plain")) {
      text = normalizeText(bytes.toString("utf8"));
    } else {
      throw new Error(`Unsupported document content type: ${contentType || "missing"}`);
    }
    if (text.length < 100 || /^(?:just a moment|access denied|enable javascript)/i.test(text)) {
      throw new Error("Publisher did not return readable source text (empty document or access challenge); human retrieval required");
    }
    document.normalizedText = text;
    document.fingerprint = {
      contentHash: createHash("sha256").update(text, "utf8").digest("hex"),
      ...(contentType.includes("application/pdf") || bytes.subarray(0, 5).toString() === "%PDF-" ? { fileHash: createHash("sha256").update(bytes).digest("hex") } : {}),
      lastModified: response.headers.get("last-modified"), etag: response.headers.get("etag"), revision: documentRevision(text, sourceId),
    };
  } catch (error) {
    document.unavailableReason = error instanceof Error ? error.message : String(error);
  }
  return document;
}

const SUPPORTED_CHAINS = {
  1: { chain: mainnet, envName: "ETHEREUM", alchemyNetwork: "eth-mainnet", defaults: ["https://rpc.flashbots.net", "https://eth.drpc.org", "https://eth-mainnet.public.blastapi.io", "https://ethereum.publicnode.com", "https://ethereum-rpc.publicnode.com", "https://rpc.ankr.com/eth"] },
  56: { chain: bsc, envName: "BSC", alchemyNetwork: "bnb-mainnet", defaults: ["https://bsc-dataseed.binance.org", "https://bsc-mainnet.public.blastapi.io"] },
  137: { chain: polygon, envName: "POLYGON", alchemyNetwork: "polygon-mainnet", defaults: ["https://polygon-rpc.com", "https://polygon.drpc.org", "https://polygon-bor-rpc.publicnode.com"] },
  42161: { chain: arbitrum, envName: "ARBITRUM", alchemyNetwork: "arb-mainnet", defaults: ["https://arb1.arbitrum.io/rpc", "https://arbitrum.drpc.org", "https://arbitrum-one-rpc.publicnode.com"] },
} as const;

function supportedChain(chainId: number): (typeof SUPPORTED_CHAINS)[keyof typeof SUPPORTED_CHAINS] {
  if (!Object.hasOwn(SUPPORTED_CHAINS, chainId)) throw new Error(`Unsupported verifier chain ${chainId}; register it in SUPPORTED_CHAINS`);
  return SUPPORTED_CHAINS[chainId as keyof typeof SUPPORTED_CHAINS];
}

function providerUrls(chainId: number): string[] {
  const { envName: chainName, defaults, alchemyNetwork } = supportedChain(chainId);
  // Event-log and archive reads need a capable provider; the public defaults often refuse them.
  const alchemyKey = process.env.ALCHEMY_API_KEY?.trim();
  const alchemy = alchemyKey ? [`https://${alchemyNetwork}.g.alchemy.com/v2/${alchemyKey}`] : [];
  const configured = process.env[`RPC_URLS_${chainId}`] ?? process.env[`RPC_URL_${chainId}`] ??
    process.env[`${chainName}_RPC_URLS`] ?? process.env[`${chainName}_RPC_URL`] ??
    (chainId === 1 ? process.env.RPC_URLS ?? process.env.RPC_URL : undefined);
  const urls = [...new Set([...(configured?.split(/[\s,]+/).filter(Boolean) ?? []), ...alchemy, ...defaults])];
  for (const url of urls) assertCliUsage(/^https?:\/\//.test(url), `RPC provider for chain ${chainId} must be an HTTP(S) URL`);
  return urls;
}

export function assertScenarioRegistry(records: Readonly<Record<string, unknown>>): void {
  const missing = Object.keys(records).filter((id) => !Object.hasOwn(FAILURE_SCENARIO_CHECKS, id));
  const extra = Object.keys(FAILURE_SCENARIO_CHECKS).filter((id) => !Object.hasOwn(records, id));
  if (missing.length || extra.length) {
    throw new Error(`Scenario registry mismatch: missing checks [${missing.join(", ")}], missing records [${extra.join(", ")}]`);
  }
}

const scenarioHttp = (url: string) => http(url, { timeout: 20_000, retryCount: 0 });
const rpcQuantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]*)$/i).transform((value) => BigInt(value));
const minedBlock = z.object({
  number: rpcQuantity, hash: z.string().regex(/^0x[0-9a-f]{64}$/i).toLowerCase(), timestamp: rpcQuantity,
});

type ScenarioPin = z.infer<typeof minedBlock>;

async function readScenarioPin(
  request: ReturnType<Transport>["request"], chainId: number, pin?: ScenarioPin, override?: bigint,
) {
  if (rpcQuantity.parse(await request({ method: "eth_chainId" })) !== BigInt(chainId)) {
    throw new Error("Scenario RPC chain mismatch");
  }
  const height = pin?.number ?? override;
  const block = minedBlock.parse(await request({
    method: "eth_getBlockByNumber", params: [height === undefined ? "latest" : `0x${height.toString(16)}`, false],
  }));
  if ((height !== undefined && block.number !== height) || (pin && block.hash !== pin.hash)
    || !Number.isFinite(new Date(Number(block.timestamp) * 1000).getTime())) {
    throw new Error("Scenario RPC block mismatch");
  }
  return block;
}

/** Establish one pin using the first usable provider. Every fallback must
 * independently attest to that chain and that exact block before any reads. */
export async function pinScenarioChain(chainId: number, urls: string[], override?: bigint) {
  const { chain } = supportedChain(chainId);
  let pin: ScenarioPin | undefined;
  const admitted: string[] = [];
  for (const url of urls) {
    try {
      const block = await readScenarioPin(scenarioHttp(url)({ chain }).request, chainId, pin, override);
      pin ??= block;
      admitted.push(url);
    } catch {
      // Never retain endpoint errors, which can include provider credentials.
      continue;
    }
  }
  if (!pin) throw new Error(`No provider verified chain ${chainId} and the requested block`);
  return {
    block: pin, providers: admitted.map((url) => new URL(url).hostname),
    client: createPublicClient({ chain, transport: providerTransport(chainId, admitted, pin) }),
  };
}

/** Fall back per request, including archive reads and bounded historical log queries. */
function providerTransport(chainId: number, urls: string[], pin: ScenarioPin): Transport {
  const height = `0x${pin.number.toString(16)}`;
  const providers = urls.map((url, index): Transport => (config) => {
    const transport = scenarioHttp(url)(config);
    const verify = () => readScenarioPin(transport.request, chainId, pin);
    return {
      ...transport,
      async request(args, options) {
        // Attest on this endpoint, never through fallback, before each failover.
        if (index > 0) await verify();
        const blockIndex = args.method === "eth_getStorageAt" ? 2
          : args.method === "eth_call" || args.method === "eth_getCode" ? 1 : -1;
        if (blockIndex >= 0 && Array.isArray(args.params) && args.params[blockIndex] === height) {
          const params = [...args.params];
          params[blockIndex] = { blockHash: pin.hash, requireCanonical: true };
          try {
            return await transport.request({ ...args, params } as typeof args, options);
          } catch (error) {
            // Only an unsupported EIP-1898 selector permits a height retry.
            if (!(error instanceof InvalidParamsRpcError) || ExecutionRevertedError.nodeMessage.test(error.message)) throw error;
            await verify();
          }
          const result = await transport.request(args, options);
          await verify();
          // The awaited local loses viem's caller-selected return type.
          return result as never;
        }
        return transport.request(args, options);
      },
    };
  });
  const ordered = fallback(providers, {
    rank: false, retryCount: 0,
  });
  return (config) => {
    const transport = ordered(config);
    return {
      ...transport,
      async request(args, options) {
        try {
          return await transport.request(args, options);
        } catch (error) {
          // A deterministic revert is an RPC answer, not provider unavailability.
          // Preserve it for selector probes and simulations that test reverts.
          if (error instanceof Error && ExecutionRevertedError.nodeMessage.test(error.message)) throw error;
          // Provider credentials/query tokens must not leak into report errors.
          let reason = error instanceof Error ? error.message : String(error);
          for (const url of urls) reason = reason.replaceAll(url, new URL(url).origin);
          throw new Error(`All ${urls.length} configured RPC providers for chain ${chainId} failed to serve ${args.method} (${urls.map((url) => new URL(url).hostname).join(", ")}). ${reason}`);
        }
      },
    };
  };
}

export interface DocumentRefreshSelection {
  sourceIds: ReadonlySet<string>;
  /** sourceId -> reviewed fingerprint.contentHash */
  expected: ReadonlyMap<string, string>;
}

export type DocumentRefreshRow = {
  coinId: string; id: string; sourceId: string; status: "recorded" | "refused"; contentHash: string | null; reason?: string;
};

/** Validate the explicit refresh selection; usage errors exit 2 before any fetch. */
export function parseDocumentRefreshSelection(
  options: { refresh: boolean; coin: string | undefined; sourceIds: string | undefined; expectFingerprints: readonly string[] },
  watchedSourceIds: ReadonlySet<string>,
): DocumentRefreshSelection | null {
  const { refresh, coin, sourceIds, expectFingerprints } = options;
  if (!refresh) {
    assertCliUsage(sourceIds === undefined && expectFingerprints.length === 0, "--source-id and --expect-fingerprint require --refresh-documents");
    return null;
  }
  assertCliUsage(coin !== undefined, "--refresh-documents requires --coin <id>; source ids are scoped to one scenario");
  assertCliUsage(sourceIds !== undefined, "--refresh-documents requires --source-id <id[,id...]> naming the reviewed sources");
  const ids = sourceIds.split(",").map((id) => id.trim());
  assertCliUsage(ids.every(Boolean), "--source-id must be a comma-separated list of non-empty ids");
  const selected = new Set(ids);
  assertCliUsage(selected.size === ids.length, "--source-id lists a source more than once");
  for (const id of selected) assertCliUsage(watchedSourceIds.has(id), `--source-id ${id} is not a watched document source of ${coin}; choose ${[...watchedSourceIds].sort().join(", ")}`);
  const expected = new Map<string, string>();
  for (const entry of expectFingerprints) {
    const match = /^([^=\s]+)=([a-f0-9]{64})$/u.exec(entry);
    assertCliUsage(match !== null, `--expect-fingerprint ${entry} must be <sourceId>=<64 lowercase hex contentHash>`);
    const [, id, hash] = match!;
    assertCliUsage(selected.has(id!), `--expect-fingerprint ${id} is not listed in --source-id`);
    assertCliUsage(!expected.has(id!), `--expect-fingerprint ${id} is given more than once`);
    expected.set(id!, hash!);
  }
  const missing = [...selected].filter((id) => !expected.has(id));
  assertCliUsage(missing.length === 0, `Every selected source needs --expect-fingerprint <id=sha256>; missing ${missing.join(", ")}`);
  return { sourceIds: selected, expected };
}

/**
 * Pure: replace only selected sources' baseline entries with fetched documents
 * whose contentHash equals the reviewed fingerprint. Unselected entries stay
 * byte-identical. Any refusal means the caller must write nothing.
 */
export function planDocumentRefresh(
  baselines: ScenarioDocumentBaselines,
  coinId: string,
  watches: readonly { checkId: string; fetched: readonly ScenarioDocument[] }[],
  selection: DocumentRefreshSelection,
): { baselines: ScenarioDocumentBaselines; rows: DocumentRefreshRow[]; refused: boolean } {
  const rows: DocumentRefreshRow[] = [];
  const coin: Record<string, ScenarioDocument[]> = { ...baselines[coinId] };
  for (const { checkId, fetched } of watches) {
    const chosen = fetched.filter((document) => selection.sourceIds.has(document.sourceId));
    if (chosen.length === 0) continue;
    const accepted = new Map<string, ScenarioDocument>();
    for (const document of chosen) {
      const expected = selection.expected.get(document.sourceId)!;
      const contentHash = document.fingerprint?.contentHash ?? null;
      if (contentHash === expected) {
        accepted.set(document.sourceId, document);
        rows.push({ coinId, id: checkId, sourceId: document.sourceId, status: "recorded", contentHash });
      } else {
        rows.push({
          coinId, id: checkId, sourceId: document.sourceId, status: "refused", contentHash,
          reason: contentHash === null
            ? `Document unavailable: ${document.unavailableReason ?? "not fetched"}; the reviewed fingerprint cannot be confirmed`
            : `Fetched contentHash ${contentHash} differs from the reviewed ${expected}; the document changed after review`,
        });
      }
    }
    const existing = coin[checkId] ?? [];
    const next = existing.map((entry) => accepted.get(entry.sourceId) ?? entry);
    for (const [sourceId, document] of accepted) {
      if (!existing.some((entry) => entry.sourceId === sourceId)) next.push(document);
    }
    coin[checkId] = next;
  }
  const refused = rows.some((row) => row.status === "refused");
  return { baselines: refused ? baselines : { ...baselines, [coinId]: coin }, rows, refused };
}

type ReportRow = {
  id: string;
  label: string;
  kind: "falsifier" | "figure" | "observation" | "document";
  recordField?: { collection: "keyFigures" | "exposure"; label: string };
  recordedStatus?: string;
  /** Present on falsifier rows: only a changed `invalidates` row fails the run. */
  effect?: "invalidates" | "re-pin";
  humanReviewReason?: string;
  documents?: { sourceId: string; url: string; publisher: string }[];
} & (ScenarioCheckVerdict | { verdict: "unchecked"; reason: string });

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: {
      coin: { type: "string" }, block: { type: "string" }, json: { type: "boolean" }, "refresh-documents": { type: "boolean" },
      "source-id": { type: "string" }, "expect-fingerprint": { type: "string", multiple: true },
    },
  });
  if (writeCliHelpIfRequested(values, USAGE)) return;
  const coinId = values.coin;
  assertCliUsage(coinId === undefined || (typeof coinId === "string" && Object.hasOwn(FAILURE_SCENARIO_CHECKS, coinId)),
    `Unknown registered coin: ${String(coinId)}; choose ${Object.keys(FAILURE_SCENARIO_CHECKS).join(", ")}`);
  const refreshSelection = parseDocumentRefreshSelection({
    refresh: values["refresh-documents"] === true,
    coin: typeof coinId === "string" ? coinId : undefined,
    sourceIds: typeof values["source-id"] === "string" ? values["source-id"] : undefined,
    expectFingerprints: Array.isArray(values["expect-fingerprint"]) ? values["expect-fingerprint"].map(String) : [],
  }, new Set(typeof coinId === "string"
    ? FAILURE_SCENARIO_CHECKS[coinId]!.checks.flatMap((check) => check.kind === "document" ? check.documentSources.map(({ sourceId }) => sourceId) : [])
    : []));
  const override = values.block === undefined ? undefined : BigInt(parseCliInteger(values.block, { name: "--block", min: 0 }));
  const all = FailureScenariosByIdSchema.parse(JSON.parse(readFileSync(resolve("data/failure-scenarios.json"), "utf8")));
  assertScenarioRegistry(all);
  const selected = typeof coinId === "string" ? [coinId] : Object.keys(FAILURE_SCENARIO_CHECKS);
  const baselines = readScenarioDocumentBaselines();
  const documentCache = new Map<string, Promise<ScenarioDocument>>();
  const fetchedWatches: { coinId: string; checkId: string; fetched: ScenarioDocument[] }[] = [];
  const chainIds = [...new Set(selected.flatMap((id) => FAILURE_SCENARIO_CHECKS[id]!.chainIds))];
  const chains: Partial<Record<number, NonNullable<ScenarioCheckContext["chains"][number]>>> = {};
  const pins: Record<number, { blockNumber: string; blockHash: string; timestamp: string } | { reason: string }> = {};
  const providers: Record<number, string[]> = {};
  loadRepoEnvLocal();
  // Resolve every required chain before the first check, never one latest read per check.
  for (const chainId of chainIds) {
    const urls = providerUrls(chainId);
    providers[chainId] = [];
    try {
      const { client, block, providers: verified } = await pinScenarioChain(chainId, urls, override);
      providers[chainId] = verified;
      chains[chainId] = { client, blockNumber: block.number };
      pins[chainId] = { blockNumber: block.number.toString(), blockHash: block.hash, timestamp: new Date(Number(block.timestamp) * 1000).toISOString() };
    } catch (error) {
      pins[chainId] = { reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const coins: { coinId: string; reviewStatus: string; falsifiers: ReportRow[]; figures: ReportRow[]; observations: ReportRow[]; documents: ReportRow[] }[] = [];
  for (const id of selected) {
    const record = all[id];
    if (!record) throw new Error(`Registered coin has no scenario record: ${id}`);
    const falsifiers: ReportRow[] = [];
    const figures: ReportRow[] = [];
    const observations: ReportRow[] = [];
    const documents: ReportRow[] = [];
    const covered = new Set<string>();
    // One memo per coin per run: its checks share pinned reads, nothing crosses coins or runs.
    const memo = new Map<string, Promise<unknown>>();
    for (const check of FAILURE_SCENARIO_CHECKS[id]!.checks) {
      const kind = check.kind ?? "falsifier";
      const falsifier = kind === "falsifier" || kind === "document" ? record.falsifiers.find((entry) => entry.id === check.id) : undefined;
      if ((kind === "falsifier" || kind === "document") && !falsifier) throw new Error(`${id}: check references unknown falsifier ${check.id}`);
      // A document watch registers the human-review route, not a decisive chain verdict.
      if (falsifier) covered.add(check.id);
      if (check.kind === "figure" && !record[check.recordField.collection].some((entry) => entry.label === check.recordField.label)) {
        throw new Error(`${id}: figure check references unknown ${check.recordField.collection} entry ${check.recordField.label}`);
      }
      const context: ScenarioCheckContext = { record, chains, memo };
      let watched: { sourceId: string; url: string; publisher: string }[] | undefined;
      if (check.kind === "document") {
        watched = check.documentSources.map(({ sourceId, publisher }) => {
          const source = record.sources.find((entry) => entry.id === sourceId);
          if (!source) throw new Error(`${id}: missing document source ${sourceId}`);
          return { sourceId, url: source.url, publisher };
        });
        const fetched = await Promise.all(watched.map(({ sourceId, url, publisher }) => {
          const key = `${url}\n${publisher}`;
          if (!documentCache.has(key)) documentCache.set(key, fetchDocument(sourceId, url, publisher));
          return documentCache.get(key)!.then((document) => ({ ...document, sourceId }));
        }));
        context.documentWatch = { recorded: baselines[id]?.[check.id] ?? [], fetched };
        fetchedWatches.push({ coinId: id, checkId: check.id, fetched });
      }
      let result: ScenarioCheckVerdict;
      try {
        result = await check.run(context);
      } catch (error) {
        result = { verdict: "unavailable", reason: error instanceof Error ? error.message : String(error) };
      }
      const rows = kind === "falsifier" ? falsifiers : kind === "figure" ? figures : kind === "document" ? documents : observations;
      rows.push({
        id: check.id, label: check.label, kind,
        ...(check.kind === "figure" ? { recordField: check.recordField } : {}),
        ...(check.kind === "document" ? { documents: watched, humanReviewReason: check.humanReviewReason } : {}),
        ...(falsifier ? { recordedStatus: falsifier.status, effect: falsifier.effect } : {}), ...result,
      });
    }
    for (const falsifier of record.falsifiers) {
      if (!covered.has(falsifier.id)) falsifiers.push({
        id: falsifier.id, label: falsifier.condition, kind: "falsifier", recordedStatus: falsifier.status, effect: falsifier.effect,
        verdict: "unchecked", reason: "No registered check or document-watch human-review route; maintainer evidence review required",
      });
    }
    coins.push({ coinId: id, reviewStatus: record.review.status, falsifiers, figures, observations, documents });
  }
  // Only the explicitly selected, fingerprint-confirmed sources are recorded; any refusal writes nothing.
  const refresh = refreshSelection && typeof coinId === "string"
    ? planDocumentRefresh(baselines, coinId, fetchedWatches.filter((watch) => watch.coinId === coinId), refreshSelection)
    : null;
  if (refresh && !refresh.refused) writeFileSync(DOCUMENT_PATH, serializeScenarioDocumentBaselines(refresh.baselines));
  const summary = {
    falsifiers: { holds: 0, changed: 0, unavailable: 0, unchecked: 0 },
    repinTriggers: { holds: 0, repinDue: 0, unavailable: 0, unchecked: 0 },
    figures: { unchanged: 0, figuresToRefresh: 0, unavailable: 0 },
    observations: { holds: 0, changed: 0, unavailable: 0 },
    documents: { unchanged: 0, changed: 0, unavailable: 0 },
  };
  for (const coin of coins) {
    for (const row of coin.falsifiers) {
      if (row.effect !== "re-pin") summary.falsifiers[row.verdict]++;
      else summary.repinTriggers[row.verdict === "changed" ? "repinDue" : row.verdict]++;
    }
    for (const row of coin.figures) {
      if (row.verdict === "holds") summary.figures.unchanged++;
      else if (row.verdict === "changed") summary.figures.figuresToRefresh++;
      else summary.figures.unavailable++;
    }
    for (const row of coin.observations) {
      if (row.verdict !== "unchecked") summary.observations[row.verdict]++;
    }
    for (const row of coin.documents) {
      if (row.verdict === "holds") summary.documents.unchanged++;
      else if (row.verdict === "changed") summary.documents.changed++;
      else summary.documents.unavailable++;
    }
  }
  const documentWatchMeaning = "Matching substance fingerprints mean the reviewed source text and printed revision are unchanged, not that the underlying condition was re-decided. Last-Modified/ETag are corroborating transport evidence only; their drift is reported without changing the verdict. Documentary conditions remain human judgements; changed or unavailable watches never fail the run.";
  const report = { generatedAt: new Date().toISOString(), pins, providers, coins, summary, documentWatchMeaning, ...(refresh ? { documentRefresh: { written: !refresh.refused, rows: refresh.rows } } : {}) };
  if (values.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Pinned chains: ${JSON.stringify(pins)}`);
    console.log(`Ordered RPC providers: ${JSON.stringify(providers)}`);
    console.log(documentWatchMeaning);
    for (const coin of coins) {
      console.log(`\n${coin.coinId} (${coin.reviewStatus})`);
      for (const [title, rows] of [
        ["Path-breaking falsifier checks (decisive)", coin.falsifiers.filter((row) => row.effect !== "re-pin")],
        ["Re-pin triggers (changed means revise and re-approve; the record stays published)", coin.falsifiers.filter((row) => row.effect === "re-pin")],
        ["Published figures (informational; changed means figures to refresh)", coin.figures],
        ["Contextual observations (informational)", coin.observations],
        ["Document watches (source drift only; underlying condition needs human judgement)", coin.documents],
      ] as const) {
        if (rows.length === 0) continue;
        console.log(title);
        console.log("id\tlabel\trecord field\tverdict\tobserved\tpublished / recorded\treason");
        for (const row of rows) console.log([
          row.id, row.label, row.recordField ? `${row.recordField.collection}: ${row.recordField.label}` : "—", row.verdict,
          "observed" in row ? JSON.stringify(row.observed) ?? "—" : "—",
          "recorded" in row ? JSON.stringify(row.recorded) ?? "—" : "—", row.reason ?? "",
        ].join("\t"));
      }
    }
    const decisive = summary.falsifiers;
    console.log(`\nFalsifiers: ${decisive.holds} holds, ${decisive.changed} changed, ${decisive.unavailable} unavailable, ${decisive.unchecked} unchecked.`);
    console.log(`Re-pin triggers: ${summary.repinTriggers.repinDue} due, ${summary.repinTriggers.holds} holds, ${summary.repinTriggers.unavailable} unavailable, ${summary.repinTriggers.unchecked} unchecked.`);
    console.log(`Figures: ${summary.figures.figuresToRefresh} figures to refresh, ${summary.figures.unchanged} unchanged, ${summary.figures.unavailable} unavailable.`);
    console.log(`Contextual observations: ${summary.observations.holds} holds, ${summary.observations.changed} changed, ${summary.observations.unavailable} unavailable.`);
    console.log(`Document watches: ${summary.documents.unchanged} unchanged, ${summary.documents.changed} changed, ${summary.documents.unavailable} unavailable.`);
    if (refresh) {
      console.log(refresh.refused
        ? "Document refresh refused: nothing was written. A selected document was unavailable or changed after review; review the new text and rerun with its fingerprint."
        : `Document refresh recorded ${refresh.rows.length} reviewed baseline entr${refresh.rows.length === 1 ? "y" : "ies"}; unselected sources are unchanged.`);
      for (const row of refresh.rows) console.log(`  ${row.status}\t${row.id}\t${row.sourceId}\t${row.contentHash ?? "—"}${row.reason ? `\t${row.reason}` : ""}`);
    }
    console.log("Only a changed path-breaking falsifier or an unchecked falsifier fails this report. Unavailable always needs human review; exit 0 is not proof of complete verification.");
    console.log("Reports never mutate falsifiers or approval. Decisive changed requires maintainer review, not automatic status=met; re-pin triggers, figures and source watches are informational.");
  }
  if (summary.falsifiers.changed || summary.falsifiers.unchecked || summary.repinTriggers.unchecked || refresh?.refused) process.exitCode = 1;
}, { label: "verify:failure-scenarios", usage: USAGE });
