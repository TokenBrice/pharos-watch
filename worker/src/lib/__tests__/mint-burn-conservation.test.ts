import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mintBurnAlchemyEndpoint } from "../mint-burn-pipeline/rpc";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { MINT_BURN_CONFIGS } from "../mint-burn-contracts";
import { fetchEvmRpcBatchDetailed } from "../evm-rpc";
import { applyMintBurnRangeSupplyProof as applyProof, completeMintBurnComplementaryFalseZeroProof as completeComplementary,
  completeMintBurnRangeSupplyProof as completeProof, getMintBurnConservationRuntimeEntry as runtimeEntry,
  getMintBurnRangeProofEligibility as rangeEligibility, resolveMintBurnRangeProofEligibility,
  completeMintBurnConservationAudit as completeAudit, fetchConservationBoundaries as readBoundaries, getMintBurnConservationEligibility as eligibilityFor,
  isMintBurnConservationUnsupportedReason as isUnsupportedReason, mintBurnConservationCacheKey, mintBurnConservationFingerprint,
  resolveMintBurnConservationEligibility as resolveEligibility,
  reviewedConservationIdentityKey as identityKey, validateReviewedConservationEntry as validateEntry,
  persistMintBurnConservation as persistAudit, readMintBurnConservationRecords, validateMintBurnParsedConservation, verifyPersistedMintBurnConservation,
  type ConservationBoundaryEvidence as BoundaryEvidence, type ConservationBoundaryRequest as BoundaryRequest, type ConservationEventDef,
  type MintBurnConservationRuntimeEntry as RuntimeEntry,
  type ReviewedConservationEntry as ReviewedEntry } from "../mint-burn-conservation";
import reviewedConservationSidecar from "../mint-burn-conservation-reviewed.json";
import type { AlchemyLogEntry } from "../alchemy-logs";
import type { MintBurnRow } from "../mint-burn-pipeline/types";
import type * as AlchemyLogsModule from "../alchemy-logs";
import { getAlchemyTransactionContextBatchMany } from "../alchemy-logs";
import { classifyBridgeBurnRows, reconcileReviewedSupplyBurns } from "../mint-burn-pipeline/classification";
import { parseMintBurnLogs } from "../mint-burn-pipeline/parse";
import { collectAffectedHours, insertMintBurnRows, persistMintBurnRows, recalcAffectedHours, updateEventClassifications } from "../mint-burn-pipeline/persistence";
import { drainMintBurnMaterializationDebt as drainDebt } from "../mint-burn-pipeline/materialization-debt";
import { mintBurnConfigKey } from "../mint-burn-contract-identity";
import { upsertMintBurnSyncState } from "../mint-burn-pipeline/sync-state";
import { mintBurnScanFingerprint, mintBurnScanCoverageAdmits, readMintBurnScanCoverage,
  type MintBurnScanCoverage } from "../mint-burn-pipeline/scan-coverage";
import { abiWord, reviewedBurnFixture, reviewedFalseBurnEntries } from "./mint-burn-supply-proof.test-support";
import { acceptMintBurnSupplyProof as acceptProof, invalidateMintBurnSupplyProofs, invalidateMintBurnSupplyProofRange as invalidateRange,
  invalidateChangedMintBurnSupplyProofConfigs as invalidateChangedConfigs, invalidateConflictingMintBurnSupplyProofs as invalidateConflicts,
  persistMintBurnSupplyProof as persistProof, type MintBurnSupplyProofEvidence as ProofEvidence } from "../mint-burn-supply-proofs";
vi.mock("../alchemy-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof AlchemyLogsModule>()),
  getAlchemyTransactionContextBatchMany: vi.fn(),
}));
vi.mock("../evm-rpc", () => ({ fetchEvmRpcBatchDetailed: vi.fn() }));
const DAI = "dai-makerdao";
const RPC_FAILED = "audit-rpc-unavailable";
const UNREVIEWED = "unreviewed-contract-or-event-semantics";
const BAD_HEADER = "invalid-boundary-header";
const NO_BUDGET = "audit-budget-or-deadline";
const rpcMock = vi.mocked(fetchEvmRpcBatchDetailed);
const contextMock = vi.mocked(getAlchemyTransactionContextBatchMany);
const tokenConfig = (id: string, chain?: string) =>
  MINT_BURN_CONFIGS.find((item) => (!chain || item.chain.chainId === chain) && item.stablecoinId === id)!;
const config = tokenConfig("gusd-gemini");
const implementationCall = { kind: "eth_getStorageAt", slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" } as const;
const sidecarEntries = reviewedConservationSidecar.entries as unknown as ReviewedEntry[];
const reviewedEntry = (id: string) => sidecarEntries.find((entry) => entry.stablecoinId === id)!;
const entryKey = (entry: ReviewedEntry) =>
  identityKey(entry.chainId, entry.stablecoinId, entry.address, entry.decimals);
const configKey = (item: typeof config) =>
  identityKey(item.chain.chainId, item.stablecoinId, item.contractAddress, item.decimals);
const endpoint = () => mintBurnAlchemyEndpoint("https://rpc.example");
const request = (key: string, fromBlock: number, token = config) => ({ key, config: token, fromBlock, toBlock: fromBlock + 1 });
const word = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;
const headers = [{ number: "0x64", timestamp: "0x3e8", hash: word(10n) },
  { number: "0x66", timestamp: "0x400", hash: word(12n) }];
const fixtures = createLatestSchemaFixtureTracker();
type Read = ReturnType<typeof openDatabase>["read"];
function expectBurnCounts(read: Read, burn_count: number, burn_unresolved_event_count: number) {
  expect(read("burn_count, burn_unresolved_event_count", "hourly")).toEqual({ burn_count, burn_unresolved_event_count });
}
function expectDirtyHours(read: Read, n: number) {
  expect(read("COUNT(*) AS n", "dirty_hours")).toEqual({ n });
}

function openDatabase() {
  const fixture = fixtures.open();
  return { ...fixture, read: (columns: string, table = "events") =>
    fixture.sqlite.prepare(`SELECT ${columns} FROM mint_burn_${table}`).get() };
}
afterEach(() => { fixtures.closeAll(); vi.useRealTimers(); });
beforeEach(() => vi.resetAllMocks());
function log(direction: "mint" | "burn", amount: bigint, index = 0): AlchemyLogEntry {
  return { address: config.contractAddress, topics: [config.events[0].topicHash,
    direction === "mint" ? word(0n) : word(1n), direction === "burn" ? word(0n) : word(1n)],
  data: word(amount), blockNumber: "0x66", blockHash: word(12n), transactionHash: word(20n),
  transactionIndex: "0x0", logIndex: `0x${index.toString(16)}`, removed: false };
}
function rangeLogs(token: typeof config, logs: AlchemyLogEntry[]) {
  return { config: token, logs: token.events.map((eventDef) => ({ eventDef,
    logs: logs.filter((item) => item.topics[eventDef.direction === "mint" ? 1 : 2] === word(0n)) })),
    fromBlock: 101, toBlock: 102, checkedAt: 1100, complete: true };
}
function input(logs = [log("mint", 2n), log("burn", 1n, 1)]) {
  return { ...rangeLogs(config, logs), boundary: ready() };
}
type ReadyBoundary = Extract<BoundaryEvidence, { status: "ready" }>;
function ready(delta = 1n): ReadyBoundary {
  return { status: "ready", fromBlockHash: headers[0].hash, toBlockHash: headers[1].hash,
    fromTimestamp: 1000, toTimestamp: 1024, fromSupplyRaw: "100", toSupplyRaw: (100n + delta).toString() };
}
function boundaryInput(requests: BoundaryRequest[] = [request("one", 101)]) {
  return { requests, rpcEndpointsByChain: new Map([["ethereum", [endpoint()]]]),
    budget: { count: 0, limit: 100 }, checkedAt: 1100 };
}
function failoverInput() {
  const args = boundaryInput();
  const endpoints = [endpoint(), mintBurnAlchemyEndpoint("https://fallback.example")];
  args.rpcEndpointsByChain.set("ethereum", endpoints);
  return { args, endpoints };
}
function fetchBoundaries(
  overrides: Partial<Parameters<typeof readBoundaries>[0]> = {},
  requests?: BoundaryRequest[],
) {
  return readBoundaries({ ...boundaryInput(requests), ...overrides });
}

type Boundaries = Awaited<ReturnType<typeof readBoundaries>>;
function expectBoundary(result: Boundaries, key: string, status: BoundaryEvidence["status"]) {
  expect(result.get(key)?.status).toBe(status);
}

function expectUnavailable(result: Boundaries, reason: string, key = "one") {
  expect(result.get(key)).toEqual({ status: "unavailable", reason });
}

type Batch = NonNullable<Awaited<ReturnType<typeof fetchEvmRpcBatchDetailed>>>;
function queueBatches(...batches: Batch["results"][]) {
  for (const results of batches) rpcMock.mockResolvedValueOnce({ results, errors: [] });
}

function rpc(delta = 1n) {
  queueBatches(headers, [word(100n), word(100n + delta)], headers);
}

const disjointRequests: BoundaryRequest[] = [
  request("one", 101),
  request("two", 105),
];
function blockHeader(block: number) {
  return { number: `0x${block.toString(16)}`, hash: word(BigInt(block)), timestamp: `0x${(900 + block).toString(16)}` };
}
const opening = (patch: Partial<ReturnType<typeof blockHeader>>) => ({ ...blockHeader(100), ...patch });
const batchSizes = () => rpcMock.mock.calls.map((call) => call[1].length);
function pooledRpc() {
  rpcMock.mockImplementation(async (_chain, calls) => ({
    results: calls.map((call) => call.method === "eth_call" ? word(100n) : blockHeader(Number(call.params[0]))),
    errors: [],
  }));
}

function changePooledPhase(phase: number, change: (result: Batch) => void) {
  pooledRpc();
  const normal = rpcMock.getMockImplementation()!;
  let pass = 0;
  rpcMock.mockImplementation(async (...args) => {
    const result = (await normal(...args))!;
    if (pass++ === phase) change(result);
    return result;
  });
}

describe("pooled conservation boundaries", () => {
  it("chunks N+1 calls into two POSTs in each of the three phases", async () => {
    pooledRpc();
    const args = { ...boundaryInput(disjointRequests), maxBatchCalls: 3 };
    const result = await readBoundaries(args);
    expect([...result.values()].map((item) => item.status)).toEqual(["ready", "ready"]);
    expect(batchSizes()).toEqual([3, 1, 3, 1, 3, 1]);
    expect(args.budget.count).toBe(6);
    expect(rpcMock.mock.calls[0][2]).toMatchObject({
      maxRetries: 0, timeoutMs: 15_000,
    });
    expect(rpcMock.mock.calls[0][0]).toBe("ethereum");
    expect(rpcMock.mock.calls[0][2]?.chainRpcs?.get("ethereum")?.endpoints)
      .toEqual(args.rpcEndpointsByChain.get("ethereum"));
  });
  it("deduplicates shared headers but keeps per-request supply reads", async () => {
    pooledRpc();
    const result = await fetchBoundaries({}, [disjointRequests[0], { ...disjointRequests[0], key: "two" }]);
    expectBoundary(result, "one", "ready");
    expectBoundary(result, "two", "ready");
    expect(batchSizes()).toEqual([2, 4, 2]);
  });
  it.each(["header", "supply", "recheck"])("isolates a per-call %s error to its dependents", async (phase) => {
    changePooledPhase(["header", "supply", "recheck"].indexOf(phase), (result) => {
      result.results[0] = undefined;
      result.errors.push({ index: 0, code: -32000 });
    });
    const result = await fetchBoundaries({}, disjointRequests);
    expectUnavailable(result, RPC_FAILED);
    expectBoundary(result, "two", "ready");
  });
  it.each(["null", "throw"])("isolates a failed chunk (%s) without losing later chunks", async (kind) => {
    pooledRpc();
    if (kind === "null") rpcMock.mockResolvedValueOnce(null);
    else rpcMock.mockRejectedValueOnce(new Error("timeout"));
    const result = await fetchBoundaries({ maxBatchCalls: 2 }, disjointRequests);
    expectUnavailable(result, RPC_FAILED);
    expectBoundary(result, "two", "ready");
  });
  it.each(["hash", "number", "timestamp", "malformed", "null"])("isolates recheck %s changes", async (field) => {
    changePooledPhase(2, (result) => {
      result.results[0] = field === "null" ? null : { ...blockHeader(100),
        ...(field === "hash" ? { hash: word(999n) } : field === "number" ? { number: "0x99" }
          : field === "timestamp" ? { timestamp: "0x999" } : { timestamp: "not-hex" }) };
    });
    const result = await fetchBoundaries({}, disjointRequests);
    expectUnavailable(result, field === "hash" || field === "timestamp" ? "boundary-reorg" : BAD_HEADER);
    expectBoundary(result, "two", "ready");
  });
  it.each(["header", "recheck"])("retries a null %s on the next admitted endpoint", async (phase) => {
    changePooledPhase(phase === "header" ? 0 : 2, (result) => { result.results[0] = null; });
    const { args, endpoints } = failoverInput();
    const result = await readBoundaries(args);
    expectBoundary(result, "one", "ready");
    const calls = rpcMock.mock.calls;
    expect(calls.map((call) => call[1].length)).toEqual(phase === "header" ? [2, 1, 2, 2] : [2, 2, 2, 1]);
    expect(calls[phase === "header" ? 1 : 3][2]?.chainRpcs?.get("ethereum")?.endpoints).toEqual([endpoints[1]]);
    expect(args.budget.count).toBe(4);
  });
  it("does not retry away a validated boundary identity change", async () => {
    changePooledPhase(2, (result) => { result.results[0] = opening({ hash: word(999n) }); });
    const { args } = failoverInput();
    const result = await readBoundaries(args);
    expectUnavailable(result, "boundary-reorg");
    expect(rpcMock).toHaveBeenCalledTimes(3);
  });
  it("marks every dependent of a shared failed block, not unrelated ranges", async () => {
    pooledRpc();
    rpcMock.mockResolvedValueOnce({
      results: [blockHeader(100), undefined, blockHeader(104), blockHeader(106)],
      errors: [{ index: 1 }],
    });
    const result = await fetchBoundaries({}, [disjointRequests[0], request("two", 103), request("three", 105)]);
    expectBoundary(result, "one", "unavailable");
    expectBoundary(result, "two", "unavailable");
    expectBoundary(result, "three", "ready");
  });
  it("preserves finished rechecks when the budget exhausts mid-prepass", async () => {
    pooledRpc();
    const args = { ...boundaryInput(disjointRequests), maxBatchCalls: 2, budget: { count: 0, limit: 5 } };
    const result = await readBoundaries(args);
    expectBoundary(result, "one", "ready");
    expectUnavailable(result, NO_BUDGET, "two");
    expect(args.budget.count).toBe(5);
  });
  it("caps POST timeouts to the deadline and stops subsequent phases", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      pooledRpc();
      const normal = rpcMock.getMockImplementation()!;
      rpcMock.mockImplementation(async (...args) => {
        clock.mockReturnValue(1100);
        return normal(...args);
      });
      const result = await fetchBoundaries({ deadlineMs: 1100 });
      expect(rpcMock.mock.calls[0][2]?.timeoutMs).toBe(100);
      expectUnavailable(result, NO_BUDGET);
      expect(rpcMock).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); }
  });
  it.each(["resolved", "rejected"])("propagates an in-flight abort after a %s RPC", async (kind) => {
    const controller = new AbortController();
    rpcMock.mockImplementation(async () => {
      controller.abort(new Error("cancelled"));
      if (kind === "rejected") throw new Error("transport aborted");
      return null;
    });
    await expect(fetchBoundaries({ signal: controller.signal })).rejects.toThrow("cancelled");
  });
  it.each([
    [null, BAD_HEADER],
    [opening({ number: "0x99" }), BAD_HEADER],
    [opening({ hash: word(0n) }), BAD_HEADER],
    [opening({ number: "wrong" }), BAD_HEADER],
    [opening({ number: "0x20000000000000" }), BAD_HEADER],
    [opening({ timestamp: "0x0" }), "invalid-boundary-time"],
    [opening({ timestamp: "0x999" }), "invalid-boundary-time"],
    [opening({ hash: word(102n) }), "invalid-boundary-time"],
  ])("rejects invalid initial header %j", async (header, reason) => {
    pooledRpc();
    queueBatches([header, blockHeader(102)]);
    expectUnavailable(await fetchBoundaries(), reason);
  });
  it("rejects future boundary time and invalid supply words", async () => {
    pooledRpc();
    expectUnavailable(await fetchBoundaries({ checkedAt: 1001 }), "invalid-boundary-time");
    queueBatches(headers, ["0x1", word(100n)]);
    expectUnavailable(await fetchBoundaries(), "invalid-total-supply-word");
  });
  it("skips unsupported identities and rejects invalid ranges or missing URLs without RPC", async () => {
    const requests = [
      { ...disjointRequests[0], key: "unsupported", config: { ...config, decimals: 99 } },
      { ...disjointRequests[0], key: "invalid", fromBlock: 0 },
      disjointRequests[0],
    ];
    const result = await fetchBoundaries({ rpcEndpointsByChain: new Map() }, requests);
    expect(result.has("unsupported")).toBe(false);
    expectUnavailable(result, "invalid-audit-range", "invalid");
    expectUnavailable(result, RPC_FAILED);
    expect(rpcMock).not.toHaveBeenCalled();
    await expect(fetchBoundaries({ maxBatchCalls: 0 })).rejects.toThrow("invalid-conservation-batch-size");
  });
  it("uses the default 100-call cap for larger batches", async () => {
    pooledRpc();
    const requests = Array.from({ length: 51 }, (_, i) => request(String(i), 101 + i * 2));
    const result = await fetchBoundaries({ checkedAt: 2000 }, requests);
    expect([...result.values()].every((item) => item.status === "ready")).toBe(true);
    // 52 distinct headers (adjacent ranges share a boundary), 102 supply calls.
    expect(batchSizes()).toEqual([52, 100, 2, 52]);
  });
  it("does not spend another POST on a request whose opening header already failed", async () => {
    rpcMock.mockResolvedValueOnce(null);
    const args = { ...boundaryInput(), maxBatchCalls: 1 };
    const result = await readBoundaries(args);
    expectUnavailable(result, RPC_FAILED);
    expect(args.budget.count).toBe(1);
  });
  it("returns unavailable without any request after the pre-pass deadline", async () => {
    const result = await fetchBoundaries({ deadlineMs: 0 });
    expectUnavailable(result, NO_BUDGET);
    expect(rpcMock).not.toHaveBeenCalled();
  });
});
function auditInput(patch: Partial<Parameters<typeof completeAudit>[0]> = {}) {
  return completeAudit({ ...input(), ...patch });
}

describe("raw token conservation", () => {
  it("holds only structurally valid reviewed sidecar entries", () => {
    expect(sidecarEntries.flatMap((entry) => validateEntry(entry))).toEqual([]);
    const admitted = reviewedEntry("gusd-gemini");
    expect(validateEntry({ ...admitted, zeroRecipientTransferReverts: false })).toHaveLength(1);
    // OZ v5 `_update` burns on transfer-to-zero: reverts=false is admissible when the burn is paired.
    expect(validateEntry({ ...admitted, zeroRecipientTransferReverts: false, zeroRecipientTransferBurns: true })).toEqual([]);
  });

  it("maps every sidecar entry to exactly one config, without duplicates or orphans", () => {
    const seen = new Map<string, number>();
    for (const entry of sidecarEntries) {
      const key = entryKey(entry);
      seen.set(key, (seen.get(key) ?? 0) + 1);
      const matches = MINT_BURN_CONFIGS.filter((item) =>
        configKey(item) === key);
      expect(matches, key).toHaveLength(1);
      expect(matches[0]!.decimals, key).toBe(entry.decimals);
    }
    for (const [key, count] of seen) expect(count, key).toBe(1);
  });
  it("pins both reviewed OUSD proxy implementations at every audit boundary", () => {
    // An Upgraded(address) event only fails the range that contains it; without a
    // pinned implementation the next governor upgrade would let later ranges verify
    // unreviewed token/vault code as ok. The EIP-1967 slots must pin exactly the
    // implementations the review evidence names.
    const ousd = reviewedEntry("ousd-origin-protocol");
    const identity = ousd.identity as unknown as {
      proxy?: { implementation?: string };
      vault?: { proxyAddress?: string; implementation?: string };
    };
    const views = new Map((ousd.invariantParams?.boundaryViews ?? []).map((view) => [view.name, view]));
    const token = views.get("tokenImplementation");
    const vault = views.get("vaultImplementation");
    for (const [view, address, implementation] of [
      [token, ousd.address, identity.proxy?.implementation],
      [vault, identity.vault?.proxyAddress, identity.vault?.implementation],
    ] as const) {
      expect(view?.address).toBe(address);
      expect(view?.call).toEqual(implementationCall);
      expect(view?.expect).toBe(implementation);
    }
  });
  it("leaves no configured contract on the generic unreviewed fallback", () => {
    const reviewed = new Set(sidecarEntries.map(entryKey));
    const unreviewed = MINT_BURN_CONFIGS.filter((item) => !reviewed.has(configKey(item)));
    expect(unreviewed.map((item) => `${item.chain.chainId}:${item.stablecoinId}`)).toEqual([]);
    expect(MINT_BURN_CONFIGS.map((item) => eligibilityFor(item).reason)
      .filter((reason) => reason === UNREVIEWED)).toEqual([]);
  });
  it("admits exactly the sidecar's admitted entries", () => {
    const admitted = new Set(sidecarEntries.filter((entry) => entry.disposition === "admitted")
      .map(entryKey));
    const eligible = new Set(MINT_BURN_CONFIGS.filter((item) => eligibilityFor(item).supported)
      .map(configKey));
    expect([...eligible].sort()).toEqual([...admitted].sort());
  });
  it("returns an unsupported entry's specific reason and rejects off-vocabulary reasons", () => {
    const reason = "unpaired-supply-path:mintForBridge";
    const base: ReviewedEntry = { chainId: config.chain.chainId, stablecoinId: config.stablecoinId,
      address: config.contractAddress.toLowerCase(), decimals: config.decimals, disposition: "unsupported" };
    expect(resolveEligibility({ ...base, unsupportedReason: reason }, config))
      .toEqual({ supported: false, reason });
    expect(resolveEligibility({ ...base, unsupportedReason: null }, config))
      .toEqual({ supported: false, reason: UNREVIEWED });
    expect(resolveEligibility(undefined, config))
      .toEqual({ supported: false, reason: UNREVIEWED });
    expect(validateEntry({ ...base, disposition: "unsupported", unsupportedReason: "made-up-reason" }))
      .toHaveLength(1);
    expect(isUnsupportedReason("zero-address-transfer-without-supply-change:transferToSelf")).toBe(true);
    expect(isUnsupportedReason("unverified-implementation-source")).toBe(true);
  });
  it("keeps Tron conservation explicitly unsupported without spending historical-state calls", async () => {
    const tron = tokenConfig("usdt-tether", "tron");
    const reason = "tron-historical-state-unavailable";
    expect(isUnsupportedReason(reason)).toBe(true);
    expect(eligibilityFor(tron)).toEqual({ supported: false, reason });
    const args = boundaryInput([{ key: "tron", config: tron, fromBlock: tron.startBlock, toBlock: tron.startBlock + 9_999 }]);
    args.rpcEndpointsByChain = new Map([["tron", [endpoint()]]]);
    expect(await readBoundaries(args)).toEqual(new Map());
    expect(args.budget.count).toBe(0);
    expect(rpcMock).not.toHaveBeenCalled();
    const record = auditInput({ config: tron, logs: [], boundary: ready(0n) });
    expect(record).toMatchObject({ status: "unsupported", reason, address: tron.contractAddress });
    expect(record).not.toHaveProperty("supplyDeltaRaw");
    expect(record).not.toHaveProperty("residualRaw");
  });
  it("requires checksummed Tron Base58 identities and preserves their case", () => {
    const tron = tokenConfig("usdt-tether", "tron");
    const entry = sidecarEntries.find((item) => item.chainId === "tron" && item.stablecoinId === "usdt-tether")!;
    expect(validateEntry(entry)).toEqual([]);
    for (const address of [entry.address.toLowerCase(), `${entry.address.slice(0, -1)}u`, "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c"]) {
      expect(validateEntry({ ...entry, address })).toEqual([
        expect.stringContaining("address must be a checksummed Tron Base58 value"),
      ]);
    }
    const key = identityKey("tron", entry.stablecoinId, entry.address, entry.decimals);
    expect(key).toContain(entry.address);
    expect(key).not.toBe(identityKey("tron", entry.stablecoinId, entry.address.toLowerCase(), entry.decimals));
    expect(JSON.parse(mintBurnConservationFingerprint(tron))[3]).toBe(entry.address);
    expect(eligibilityFor({ ...tron, contractAddress: entry.address.toLowerCase() }))
      .toEqual({ supported: false, reason: UNREVIEWED });
  });
  it("rejects changed decimals, adapters and single-event configs", () => {
    for (const patch of [{ decimals: 18 }, { adapterKind: "mixed" as const }, { events: [config.events[0]] }]) {
      expect(eligibilityFor({ ...config, ...patch }).supported).toBe(false);
    }
  });
  it("includes dust and atomic/bridge legs in exact BigInt arithmetic using canonical hash calls", async () => {
    rpc();
    const args = boundaryInput();
    const boundaries = await readBoundaries(args);
    const result = auditInput({ boundary: boundaries.get("one") });
    expect(result).toMatchObject({ status: "ok", mintRaw: "2", burnRaw: "1", supplyDeltaRaw: "1", residualRaw: "0", fromBlock: 100 });
    expect(args.budget.count).toBe(3);
    expect(rpcMock.mock.calls[1][1]).toEqual(headers.map((header) => ({ method: "eth_call",
      params: [{ to: config.contractAddress, data: "0x18160ddd" }, { blockHash: header.hash, requireCanonical: true }] })));
  });
  it("deduplicates identical provider logs", async () => {
    const one = log("mint", 2n);
    expect(completeAudit({ ...input([one, one]), boundary: ready(2n) })).toMatchObject({ status: "ok", mintRaw: "2", logCount: 1 });
  });
  it.each(["removed", "hash", "word", "range", "topic", "duplicate"])("rejects %s raw-log corruption", async (kind) => {
    const one = log("mint", 2n);
    const rows = [one];
    if (kind === "removed") one.removed = true;
    if (kind === "hash") one.blockHash = "0x123";
    if (kind === "word") one.data = "0x2";
    if (kind === "range") one.blockNumber = "0x64";
    if (kind === "topic") one.topics[0] = word(7n);
    if (kind === "duplicate") rows.push({ ...one, data: word(3n) });
    expect(completeAudit(input(rows)).status).toBe("unavailable");
    expect(rpcMock).not.toHaveBeenCalled();
  });
  it("does no RPC on partial coverage or exhausted budget", async () => {
    expect(auditInput({ complete: false }).reason).toBe("incomplete-log-range");
    expectUnavailable(await fetchBoundaries({ budget: { count: 3, limit: 3 } }), NO_BUDGET);
    expect(rpcMock).not.toHaveBeenCalled();
  });
  it("propagates aborts", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(fetchBoundaries({ signal: controller.signal })).rejects.toThrow();
  });
  it("requires boundary evidence, preserves unsupported status, and rejects incomplete or invalid ranges", () => {
    expect(auditInput({ boundary: undefined }).reason).toBe("boundary-evidence-missing");
    expect(auditInput({ fromBlock: 0 }).reason).toBe("invalid-audit-range");
    expect(auditInput({ config: { ...config, decimals: 99 } }))
      .toMatchObject({ status: "unsupported", reason: UNREVIEWED });
    expect(auditInput({ boundary: { status: "unavailable", reason: RPC_FAILED } }).reason)
      .toBe(RPC_FAILED);
  });
  it("rejects closing-log hash mismatch and ambiguous zero transfers", () => {
    expect(completeAudit(input([{ ...log("mint", 2n), blockHash: word(99n) }])).reason)
      .toBe("closing-log-hash-mismatch");
    const ambiguous = log("mint", 1n);
    ambiguous.topics[2] = word(0n);
    expect(completeAudit(input([ambiguous])).reason).toBe("ambiguous-zero-transfer");
  });
  it("rejects inconsistent log block hashes and ignores zero-value logs", () => {
    expect(completeAudit(input([log("mint", 2n), { ...log("burn", 1n, 1), blockHash: word(99n) }])).reason)
      .toBe("inconsistent-log-block-hash");
    expect(completeAudit({ ...input([log("mint", 0n)]), boundary: ready(0n) }))
      .toMatchObject({ status: "ok", logCount: 0, mintRaw: "0", burnRaw: "0" });
  });
  it("detects eligible parser omissions and amount errors even with balanced raw net", () => {
    const args = input([log("mint", 1_000_000n)]);
    const validate = (rows: MintBurnRow[]) => validateMintBurnParsedConservation(config, args.logs, 101, 102, rows);
    expect(() => validate([])).toThrow("count-mismatch");
    const row = { id: `ethereum-${word(20n)}-0`, direction: "mint", amount: 10_000, amount_raw: "1000000" } as MintBurnRow;
    expect(() => validate([row])).not.toThrow();
    expect(() => validate([{ ...row, amount: 1 }])).toThrow("amount-or-identity");
    expect(() => validate([{ ...row, amount_raw: "999999" }])).toThrow("amount-or-identity");
  });
  it("atomically retains a mismatch through unavailable/older attempts until verified pass", async () => {
    const { db } = openDatabase();
    const mismatch = auditInput({ boundary: ready(3n) });
    expect(await persistAudit(db, mismatch)).toEqual({ written: true });
    // A rejected write is not a published verdict; callers must see it.
    expect(await persistAudit(db, { ...mismatch, status: "unavailable", checkedAt: 1200 }))
      .toEqual({ written: false });
    const read = async () => (await readMintBurnConservationRecords(db, [config])).get(mintBurnConservationCacheKey(config));
    expect(await read()).toEqual(mismatch);
    for (const patch of [
      { status: "ok", checkedAt: 1000 },
      { status: "ok", fromBlock: 101, checkedAt: 1201 },
      { status: "mismatch", fromBlock: 103, toBlock: 104, checkedAt: 1202 },
      { status: "ok", fromBlock: 103, toBlock: 104, checkedAt: 1203 },
    ] as const) {
      await persistAudit(db, { ...mismatch, ...patch });
      expect(await read()).toEqual(mismatch);
    }
    const pass = { ...mismatch, status: "ok" as const, residualRaw: "0", checkedAt: 1201 };
    expect(await persistAudit(db, pass)).toEqual({ written: true });
    expect(await read()).toEqual(pass);
  });
  it.each(["broken", "{}", '{"status":"mismatch"}'])("repairs invalid cached JSON %s", async (value) => {
    const { db, sqlite } = openDatabase();
    const pass = completeAudit(input());
    sqlite.prepare("INSERT INTO cache (key, value, updated_at) VALUES (?, ?, ?)").run(pass.key, value, 1000);
    await persistAudit(db, pass);
    expect((await readMintBurnConservationRecords(db, [config])).get(pass.key)).toEqual(pass);
  });

  it("readback rejects a corrupt INSERT OR IGNORE survivor and missing row", async () => {
    const { db, sqlite } = openDatabase();
    const expected = { id: "test", stablecoin_id: config.stablecoinId, chain_id: "ethereum", direction: "mint",
      amount: 10_000, block_number: 102, timestamp: 1100 } as MintBurnRow;
    const verify = (deadline?: number) => verifyPersistedMintBurnConservation(db, [expected], undefined, deadline);
    expect(await verify()).toBe("mismatch");
    sqlite.prepare(`INSERT INTO mint_burn_events (id, stablecoin_id, symbol, chain_id, direction, amount,
      tx_hash, block_number, timestamp, explorer_tx_url) VALUES (?, ?, 'GUSD', 'ethereum', 'mint', ?, 'tx', 102, 1100, '')`)
      .run("test", config.stablecoinId, 9999);
    expect(await verify()).toBe("mismatch");
    sqlite.prepare("UPDATE mint_burn_events SET amount = 10000 WHERE id = 'test'").run();
    expect(await verify()).toBe("ok");
    expected.amount_raw = "1000000";
    expect(await verify()).toBe("mismatch");
    sqlite.prepare("UPDATE mint_burn_events SET amount_raw = ? WHERE id = 'test'").run(expected.amount_raw);
    expect(await verify()).toBe("ok");
    expect(await verify(0)).toBe("deadline");
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValueOnce(2);
    expect(await verify(1)).toBe("deadline");
    clock.mockRestore();
  });

});

describe("reviewed alternative conservation laws", () => {
  function eventBatch(eventDef: ConservationEventDef, ...logs: AlchemyLogEntry[]) {
    return { eventDef, logs };
  }

  const usdtConfig = tokenConfig("usdt-tether");
  const ousdConfig = tokenConfig("ousd-origin-protocol");
  const usdoConfig = tokenConfig("usdo-openeden");
  const VAULT = "0xe75d77b1865ae93c7eaa3040b038d7aa7bc02f70";
  const USDO_IMPL = BigInt("0x87e3ba929c71c0e28fc1c817d107a888a59c523e");
  const DBF_TOPIC = "0x61e6e66b0d6339b2980aecc6ccc0039736791f0ccde9ed512e789a7fbdd698c6";
  const YIELD_TOPIC = "0x09516ecf4a8a86e59780a9befc6dee948bc9e60a36e3be68d31ea817ee8d2c80";
  const HIGHRES_TOPIC = "0x41645eb819d3011b13f97696a8109d14bfcddfaca7d063ec0564d62a3e257235";
  const LEGACY_TOPIC = "0x99e56f783b536ffacf422d59183ea321dd80dcd6d23daa13023e8afea38c3df1";
  const UPGRADED_TOPIC = "0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b";
  const upgradeGuard = { signature: "Upgraded(address)", topicHash: UPGRADED_TOPIC, role: "guard", topicArity: 2 } as const;
  const BONUS_TOPIC = "0x4b7ac0698dfdcfd64b5836a7035abedc13637e97b8be52f30736b0644c669ab0";
  const UINT128_MAX = (1n << 128n) - 1n;

  function customLog(topic0: string, topics: string[], dataWords: bigint[], options: {
    address?: string; index?: number; block?: number; transaction?: bigint } = {}): AlchemyLogEntry {
    return { address: options.address ?? usdtConfig.contractAddress, topics: [topic0, ...topics],
      data: `0x${dataWords.map((value) => value.toString(16).padStart(64, "0")).join("")}`,
      blockNumber: `0x${(options.block ?? 102).toString(16)}`, blockHash: word(12n),
      transactionHash: word(options.transaction ?? 20n), transactionIndex: "0x0",
      logIndex: `0x${(options.index ?? 0).toString(16)}`, removed: false };
  }
  function audit(cfg: typeof config, law: RuntimeEntry | undefined,
    logs: Array<{ eventDef: ConservationEventDef; logs: AlchemyLogEntry[] }>,
    boundary: BoundaryEvidence, complete = true) {
    return completeAudit({ config: cfg, logs: logs.filter((batch) =>
      cfg.events.includes(batch.eventDef as never)) as never, conservationLogs: logs.filter((batch) =>
      !cfg.events.includes(batch.eventDef as never)),
      fromBlock: 101, toBlock: 102, checkedAt: 1100, complete, boundary, lawFor: () => law });
  }
  function law(token: typeof config, fields: Partial<RuntimeEntry>): RuntimeEntry {
    return { chainId: "ethereum", stablecoinId: token.stablecoinId, address: token.contractAddress.toLowerCase(),
      decimals: token.decimals, disposition: "admitted", ...fields };
  }
  const usdtLaw = law(usdtConfig, {
    eventSet: "config-events", requiresNotDeprecated: true,
    conservationOnlyEvents: [{ signature: "DestroyedBlackFunds(address,uint256)", topicHash: DBF_TOPIC,
      direction: "burn", role: "sum", amountEncoding: "nth-data-uint256", dataSlot: 1, topicArity: 1 }] });
  const ousdLaw = law(ousdConfig, {
    eventSet: "transfer", invariant: "transfer-plus-vault-yield",
    conservationOnlyEvents: [
      { signature: "YieldDistribution(address,uint256,uint256)", topicHash: YIELD_TOPIC, direction: "mint",
        role: "sum", amountEncoding: "data-minus-data-uint256", dataSlot: 1, secondDataSlot: 2,
        topicArity: 1, emitter: VAULT },
      { signature: "TotalSupplyUpdatedHighres(uint256,uint256,uint256)", topicHash: HIGHRES_TOPIC, role: "guard", topicArity: 1 },
      { signature: "TotalSupplyUpdated(uint256,uint256,uint256)", topicHash: LEGACY_TOPIC, role: "guard", topicArity: 1 },
      upgradeGuard,
      { ...upgradeGuard, emitter: VAULT },
    ],
    invariantParams: { boundaryViews: [
      { name: "vaultAddress", address: ousdConfig.contractAddress, call: { kind: "eth_call", selector: "0x430bf08a" }, expect: VAULT },
      { name: "oToken", address: VAULT, call: { kind: "eth_call", selector: "0x1a32aad6" }, expect: ousdConfig.contractAddress },
    ] } });
  const usdoLaw = law(usdoConfig, {
    eventSet: "transfer", invariant: "usdo-bonus-multiplier-shares",
    conservationOnlyEvents: [
      { signature: "BonusMultiplier(uint256)", topicHash: BONUS_TOPIC, role: "guard", topicArity: 2 },
      upgradeGuard,
    ],
    invariantParams: { supplySelector: "0x3a98ef39", boundaryViews: [
      { name: "bonusMultiplier", address: usdoConfig.contractAddress, call: { kind: "eth_call", selector: "0xa8b973a1" } },
      { name: "totalSupply", address: usdoConfig.contractAddress, call: { kind: "eth_call", selector: "0x18160ddd" } },
      { name: "implementation", address: usdoConfig.contractAddress,
        call: implementationCall,
        expect: `0x${USDO_IMPL.toString(16)}` },
    ] } });

  const destroyedFunds = usdtLaw.conservationOnlyEvents![0]!;
  const issueBatch = (issue: AlchemyLogEntry) => eventBatch(usdtConfig.events[0]!, issue);
  const auditUsdt = audit.bind(null, usdtConfig, usdtLaw);
  const auditOusd = audit.bind(null, ousdConfig, ousdLaw);
  const auditUsdo = audit.bind(null, usdoConfig, usdoLaw);
  const usdtBoundary = (delta: bigint): ReadyBoundary =>
    ({ ...ready(delta), deprecated: { from: false, to: false } });

  it("guards the reviewed STT implementation at both boundaries and between them", () => {
    const stt = reviewedEntry("stt-silvertimes");
    const implementation = "0x67a9499cc6fe9f87a48371fae95c6f221177e0e8";
    expect(stt.windows?.some((w) => BigInt(w.mintRaw) > 0n && BigInt(w.burnRaw) > 0n)).toBe(true);
    expect(stt).toMatchObject({
      chainId: "ethereum", decimals: 18, disposition: "admitted",
      identity: { proxy: { implementation } },
      address: "0x9f13a262ac5be07a8e6eac09d01daf00be5e0fce", conservationOnlyEvents: [upgradeGuard],
      invariantParams: { boundaryViews: [{
        address: stt.address, call: implementationCall, expect: implementation,
      }] },
    });
  });

  it("guards disabled XAUH with the ZeppelinOS slot and non-indexed upgrades", () => {
    const token = tokenConfig("xauh-herculis", "ethereum");
    const entry = runtimeEntry(token)!;
    const address = "0xa9b17f572341219703bc951725bdb3ca756b1a65";
    const implementation = "0xcafe1ebf45f32b6302ff15e1e9c2026b54c0ec45";
    expect(token).toMatchObject({ enabled: false, startBlock: 25_904_429 });
    expect(entry.invariantParams?.boundaryViews).toEqual([{
      name: "implementation", address, expect: implementation,
      call: { kind: "eth_getStorageAt", slot: "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3" },
    }]);
    const pin = { implementation: word(BigInt(implementation)) };
    const boundary = { ...ready(0n), views: { from: pin, to: pin } };
    const guard = entry.conservationOnlyEvents![0]!;
    expect(guard).toEqual({ ...upgradeGuard, topicArity: 1 });
    expect(audit(token, entry, [], boundary).status).toBe("ok");
    expect(audit(token, entry, [], { ...boundary, views: { from: pin, to: { implementation: word(0n) } } })
      .reason).toBe("invariant-view-mismatch");
    const upgrade = customLog(UPGRADED_TOPIC, [], [1n], { address });
    expect(audit(token, entry, [eventBatch(guard, upgrade)], boundary).reason).toBe("proxy-upgraded-in-range");
  });

  it("admits config-events laws only for custom-events adapters with summed mint and burn defs", () => {
    expect(eligibilityFor(usdtConfig)).toEqual({ supported: true });
    expect(resolveEligibility(usdtLaw, usdtConfig)).toEqual({ supported: true });
    expect(resolveEligibility(usdtLaw, { ...usdtConfig, adapterKind: "mixed" }).supported).toBe(false);
    expect(resolveEligibility({ ...usdtLaw, eventSet: "transfer" }, usdtConfig).supported).toBe(false);
    // A summed burn may come from the sidecar def; dropping it leaves the law without burn coverage.
    expect(resolveEligibility(usdtLaw, { ...usdtConfig, events: [usdtConfig.events[0]!] }).supported).toBe(true);
    expect(resolveEligibility({ ...usdtLaw, conservationOnlyEvents: [] },
      { ...usdtConfig, events: [usdtConfig.events[0]!] }).supported).toBe(false);
    expect(resolveEligibility(ousdLaw, ousdConfig)).toEqual({ supported: true });
    expect(resolveEligibility(usdoLaw, usdoConfig)).toEqual({ supported: true });
    expect(resolveEligibility(ousdLaw, { ...ousdConfig, adapterKind: "custom-events" }).supported).toBe(false);
  });

  it("sums USDT config events plus DestroyedBlackFunds exactly and skips zero amounts", () => {
    const issue = customLog(usdtConfig.events[0]!.topicHash, [], [5n], { index: 0 });
    const redeem = customLog(usdtConfig.events[1]!.topicHash, [], [2n], { index: 1 });
    const destroyed = customLog(DBF_TOPIC, [], [0xdac17f958n, 3n], { index: 2 });
    const zeroDestroyed = customLog(DBF_TOPIC, [], [0xdac17f958n, 0n], { index: 3 });
    const boundary = usdtBoundary(0n);
    const result = auditUsdt([
      issueBatch(issue), eventBatch(usdtConfig.events[1]!, redeem),
      eventBatch(destroyedFunds, destroyed, zeroDestroyed),
    ], boundary);
    expect(result).toMatchObject({ status: "ok", mintRaw: "5", burnRaw: "5", supplyDeltaRaw: "0", residualRaw: "0", logCount: 3 });
  });

  it("detects a removed DestroyedBlackFunds event as a mismatch and fails closed on the deprecated guard", () => {
    const issue = customLog(usdtConfig.events[0]!.topicHash, [], [5n]);
    const destroyed = customLog(DBF_TOPIC, [], [0xdac17f958n, 3n], { index: 1 });
    const boundary = usdtBoundary(2n);
    const batches = [issueBatch(issue), { eventDef: destroyedFunds, logs: [destroyed] }];
    expect(auditUsdt(batches, boundary))
      .toMatchObject({ status: "ok", mintRaw: "5", burnRaw: "3", residualRaw: "0" });
    // Dropping the DestroyedBlackFunds log leaves its supply decrease unexplained.
    expect(auditUsdt(batches.filter((batch) => batch.eventDef !== destroyedFunds), boundary))
      .toMatchObject({ status: "mismatch", burnRaw: "0", residualRaw: "3" });
    expect(auditUsdt(batches, { ...boundary, deprecated: { from: true, to: false } }))
      .toMatchObject({ status: "unsupported", reason: "deprecated-upgrade-forwarding" });
    expect(auditUsdt(batches, ready(2n))).toMatchObject({ reason: "invariant-view-missing" });
  });

  it("validates custom raw-log shape: arity, exact data words, topic0", () => {
    const issue = customLog(usdtConfig.events[0]!.topicHash, [], [5n]);
    const boundary = usdtBoundary(0n);
    const cases = [
      customLog(DBF_TOPIC, [word(1n)], [0n, 3n]),
      customLog(DBF_TOPIC, [], [3n]),
      { ...customLog(DBF_TOPIC, [], [0n, 3n]), data: "0x123" },
      customLog(UPGRADED_TOPIC, [], [0n, 3n]),
    ];
    for (const [index, log] of cases.entries()) {
      expect(auditUsdt([issueBatch(issue),
        { eventDef: destroyedFunds, logs: [{ ...log, transactionHash: word(BigInt(40 + index)) }] }], boundary).reason)
        .toBe("invalid-raw-log");
    }
  });

  function ousdBatches({ burn = false, yieldAmount = 6n, supply = 15n }: {
    burn?: boolean; yieldAmount?: bigint; supply?: bigint | null;
  } = {}) {
    const address = ousdConfig.contractAddress;
    const events = ousdLaw.conservationOnlyEvents!;
    const batches = [eventBatch(ousdConfig.events[0]!, { ...log("mint", 10n), address })];
    if (burn) batches.push(eventBatch(ousdConfig.events[1]!, { ...log("burn", 1n, 1), address }));
    batches.push(eventBatch(events[0]!, customLog(YIELD_TOPIC, [], [7n, yieldAmount, 2n], {
      address: VAULT, index: 5, transaction: 30n,
    })));
    if (supply !== null) {
      batches.push(eventBatch(events[1]!, customLog(HIGHRES_TOPIC, [], [supply, 1n, 1n], { address, index: 6, transaction: 30n })));
    }
    return batches;
  }

  function ousdViews() {
    const value = { vaultAddress: word(BigInt(VAULT)), oToken: word(BigInt(ousdConfig.contractAddress)) };
    return { from: { ...value }, to: { ...value } };
  }
  it("adds the vault yield net of fee to the OUSD transfer law and detects omissions", () => {
    const boundary: BoundaryEvidence = { ...ready(13n), views: ousdViews() };
    const batches = ousdBatches({ burn: true });
    expect(auditOusd(batches, boundary))
      .toMatchObject({ status: "ok", mintRaw: "14", burnRaw: "1", supplyDeltaRaw: "13", residualRaw: "0", logCount: 3 });
    expect(auditOusd(batches.filter((batch) => batch.eventDef !== ousdLaw.conservationOnlyEvents![0]), boundary))
      .toMatchObject({ status: "mismatch", residualRaw: "-4" });
  });

  it("fails the OUSD law closed on saturation, pairing, legacy, upgrade and identity guards", () => {
    const views = ousdViews();
    const boundary: ReadyBoundary = { ...ready(14n), views };
    expect(auditOusd(ousdBatches(), boundary)).toMatchObject({ status: "ok" });
    expect(auditOusd(ousdBatches({ supply: UINT128_MAX }), boundary))
      .toMatchObject({ reason: "rebase-supply-saturation" });
    expect(auditOusd(ousdBatches({ supply: null }), boundary))
      .toMatchObject({ reason: "vault-yield-rebase-pairing-failed" });
    expect(auditOusd([...ousdBatches(), { eventDef: ousdLaw.conservationOnlyEvents![3]!,
      logs: [customLog(UPGRADED_TOPIC, [word(1n)], [], { address: ousdConfig.contractAddress, index: 7 })] }], boundary))
      .toMatchObject({ reason: "proxy-upgraded-in-range" });
    expect(auditOusd([...ousdBatches(), { eventDef: ousdLaw.conservationOnlyEvents![2]!,
      logs: [customLog(LEGACY_TOPIC, [], [1n, 1n, 1n], { address: ousdConfig.contractAddress, index: 7 })] }], boundary))
      .toMatchObject({ reason: "legacy-total-supply-updated-encountered" });
    expect(auditOusd(ousdBatches(), { ...boundary,
      views: { from: { ...views.from, vaultAddress: word(1n) }, to: views.to } }))
      .toMatchObject({ reason: "invariant-view-mismatch" });
    expect(auditOusd(ousdBatches(), { ...ready(14n) })).toMatchObject({ reason: "invariant-view-missing" });
    // yield <= fee is malformed for the reviewed vault flow
    expect(auditOusd(ousdBatches({ yieldAmount: 2n }), boundary).reason).toBe("invalid-raw-log");
  });

  it("replays USDO share conversion through ordered BonusMultiplier events", () => {
    const scale = 10n ** 18n;
    const mint = { ...log("mint", 2n * scale), address: usdoConfig.contractAddress };
    const bonus = customLog(BONUS_TOPIC, [word(2n * scale)], [], { address: usdoConfig.contractAddress, index: 1 });
    const burn = { ...log("burn", scale, 2), address: usdoConfig.contractAddress };
    const views = (closingMultiplier: bigint, fromSupply: bigint, toSupply: bigint) => ({
      from: { bonusMultiplier: word(scale), totalSupply: word(fromSupply), implementation: word(USDO_IMPL) },
      to: { bonusMultiplier: word(closingMultiplier), totalSupply: word(toSupply), implementation: word(USDO_IMPL) },
    });
    // Opening 1000e18 shares at M=1e18, closing 1001.5e18 at M=2e18: +2e18 minted, -0.5e18 burned.
    const boundary: ReadyBoundary = { ...ready(1n), fromSupplyRaw: (1000n * scale).toString(),
      toSupplyRaw: (1001n * scale + scale / 2n).toString(), views: views(2n * scale, 1000n * scale, 2003n * scale) };
    const batches = [
      eventBatch(usdoConfig.events[0]!, mint), eventBatch(usdoConfig.events[1]!, burn),
      eventBatch(usdoLaw.conservationOnlyEvents![0]!, bonus),
    ];
    expect(auditUsdo(batches, boundary)).toMatchObject({ status: "ok",
      mintRaw: (2n * scale).toString(), burnRaw: (scale / 2n).toString(),
      supplyDeltaRaw: (scale + scale / 2n).toString(), residualRaw: "0", logCount: 2, units: "raw-shares" });
    expect(auditUsdo(batches, { ...boundary,
      views: views(3n * scale, 1000n * scale, 3003n * scale) }))
      .toMatchObject({ reason: "multiplier-replay-mismatch" });
    expect(auditUsdo(batches.filter((batch) => batch.eventDef !== usdoLaw.conservationOnlyEvents![0]), boundary))
      .toMatchObject({ reason: "multiplier-replay-mismatch" });
    expect(auditUsdo(batches, { ...boundary,
      views: { from: { ...views(2n * scale, 1000n * scale, 2003n * scale).from, implementation: word(1n) },
        to: views(2n * scale, 1000n * scale, 2003n * scale).to } }))
      .toMatchObject({ reason: "invariant-view-mismatch" });
    expect(auditUsdo(batches, { ...boundary, views: views(2n * scale, 1000n * scale, 2002n * scale) }))
      .toMatchObject({ reason: "totalSupply-view-mismatch" });
    expect(auditUsdo(batches.filter((batch) => batch.eventDef !== usdoConfig.events[1]!), boundary))
      .toMatchObject({ status: "mismatch", residualRaw: (scale / 2n).toString() });
  });

  it("reads law-specific boundary views, supply selectors and the deprecated flag in the pre-pass", async () => {
    rpcMock.mockImplementation(async (_chain, calls) => ({
      results: calls.map((call) => {
        if (call.method === "eth_getBlockByNumber") return blockHeader(Number(call.params[0]));
        if (call.method === "eth_getStorageAt") return word(USDO_IMPL);
        const data = (call.params as Array<{ data?: string }>)[0]?.data ?? "";
        if (data === "0x0e136b19") return word(0n);
        if (data === "0x3a98ef39") return word(1000n);
        if (data === "0xa8b973a1") return word(10n ** 18n);
        if (data === "0x1a32aad6") return word(BigInt(ousdConfig.contractAddress));
        return word(100n);
      }),
      errors: [],
    }));
    const boundaries = await fetchBoundaries({ checkedAt: 2000 }, [
      request("usdt", 101, usdtConfig), request("ousd", 101, ousdConfig), request("usdo", 101, usdoConfig),
    ]);
    const pinnedCalls = rpcMock.mock.calls
      .flatMap(([, calls]) => calls.filter((call) => call.method !== "eth_getBlockByNumber"));
    expect(pinnedCalls.some((call) => call.method === "eth_call" &&
      (call.params as Array<{ data?: string }>)[0]?.data === "0x0e136b19")).toBe(true);
    expect(pinnedCalls.some((call) => call.method === "eth_getStorageAt")).toBe(true);
    expect(pinnedCalls.filter((call) => (call.params as Array<{ data?: string }>)[0]?.data === "0x3a98ef39")).toHaveLength(2);
    expect(boundaries.get("usdt")).toMatchObject({ status: "ready", deprecated: { from: false, to: false } });
    expect(boundaries.get("ousd")).toMatchObject({ status: "ready" });
    expect(boundaries.get("usdo")).toMatchObject({ status: "ready", fromSupplyRaw: "1000", toSupplyRaw: "1000" });
  });

  it("keeps the plain Transfer fingerprint byte-identical and extends it only for law entries", () => {
    expect(JSON.parse(mintBurnConservationFingerprint(config))).toHaveLength(9);
    const usdt = JSON.parse(mintBurnConservationFingerprint(usdtConfig));
    expect(usdt).toHaveLength(10);
    expect(usdt[9]).toEqual([["eventSet", "config-events"], ["requiresNotDeprecated", true],
      ["conservationOnlyEvents", [["DestroyedBlackFunds(address,uint256)", DBF_TOPIC, "sum", "burn",
        "nth-data-uint256", 1, null, 1, null, null, null]]]]);
    expect(JSON.parse(mintBurnConservationFingerprint(ousdConfig))[9].some((part: unknown[]) => part[0] === "invariant")).toBe(true);
    expect(JSON.parse(mintBurnConservationFingerprint(usdoConfig))[9].some((part: unknown[]) => part[0] === "invariantParams")).toBe(true);
  });

  it("enforces sidecar structural rules for the law fields", () => {
    const base: ReviewedEntry = { chainId: "ethereum", stablecoinId: "test-law",
      address: usdtConfig.contractAddress.toLowerCase(), decimals: 6, disposition: "admitted",
      unpairedPaths: [], totalSupplyView: { isStoredSum: true },
      identity: { sourceVerified: true, onChain: { decimals: 6 },
        externalMatches: [{ source: "coingecko", value: usdtConfig.contractAddress }] },
      windows: [{ fromBlock: 1, fromBlockHash: word(1n), fromTimestamp: 10, toBlock: 2, toBlockHash: word(2n),
        toTimestamp: 20, mintRaw: "0", burnRaw: "0", supplyDeltaRaw: "0", residualRaw: "0", logCount: 0, journalSha256: "x" }] };
    const guard = (topicHash = DBF_TOPIC) => ({ signature: "A()", topicHash, role: "guard" as const, topicArity: 1 });
    const bonusGuard = { signature: "BonusMultiplier(uint256)", topicHash: BONUS_TOPIC, role: "guard" as const, topicArity: 2 };
    const invalid: [Partial<ReviewedEntry>, string][] = [
      [{ invariant: "made-up-invariant" }, "invariant must be"],
      [{ invariant: "usdo-bonus-multiplier-shares" }, "BonusMultiplier"],
      [{ invariant: "transfer-plus-vault-yield" }, "emitter"],
      [{ conservationOnlyEvents: [guard(), { ...guard(), signature: "A2()" }] }, "duplicates"],
      [{ invariantParams: { supplySelector: "0x123" } }, "supplySelector"],
      [{ invariantParams: { boundaryViews: [
        { name: "x", address: "0xbad", call: { kind: "eth_call", selector: "0x430bf08a" } },
      ] } }, "address"],
    ];
    for (const [patch, message] of invalid) {
      expect(validateEntry({ ...base, ...patch })[0]).toContain(message);
    }
    for (const patch of [{}, { eventSet: "config-events" as const, zeroRecipientTransferReverts: false },
      { invariant: "usdo-bonus-multiplier-shares", conservationOnlyEvents: [bonusGuard], totalSupplyView: { isStoredSum: false } }]) {
      expect(validateEntry({ ...base, ...patch })).toEqual([]);
    }
    expect(validateEntry({ ...base, zeroRecipientTransferReverts: false })).toHaveLength(1);
    const problems = validateEntry({ ...base, conservationOnlyEvents: [
      { signature: "A(address,uint256)", topicHash: "0x123", direction: "burn", role: "sum", amountEncoding: "nth-data-uint256", topicArity: 1 },
      { signature: "B()", topicHash: DBF_TOPIC, direction: "mint", role: "sum", amountEncoding: "first-data-uint256", topicArity: 1 },
      { signature: "C()", topicHash: LEGACY_TOPIC, role: "guard", topicArity: 5 },
    ] });
    for (const field of ["topicHash", "dataSlot", "topicArity"]) expect(problems.some((problem) => problem.includes(field))).toBe(true);
  });
});

type BurnFixture = ReturnType<typeof reviewedBurnFixture>;
function burnContext(fixture: BurnFixture, actualBurn: boolean, txHash: string) {
  const context = fixture.context(actualBurn);
  context.tx!.hash = context.receipt!.transactionHash = txHash;
  context.receipt!.logs = context.receipt!.logs.map((item) => ({ ...item, transactionHash: txHash }));
  return context;
}
function burnRow(fixture: BurnFixture, logs = [fixture.log]) {
  return parseMintBurnLogs(fixture.config, fixture.eventDef, logs, fixture.timestamps, fixture.priceContext).rows[0];
}

const recalc = (db: D1Database, rows: MintBurnRow[]) => recalcAffectedHours(db, collectAffectedHours(rows));

function reconcileFixtureBurns(db: D1Database, fixture: BurnFixture) {
  return reconcileReviewedSupplyBurns(db, fixture.config, [endpoint()],
    { count: 0, limit: 20 }, new Map(), 1_699_999_200);
}

describe("reviewed burn economic materialization", () => {
  function proofWriter(sqlite: ReturnType<typeof openDatabase>["sqlite"], proof: ProofEvidence) {
    const insert = sqlite.prepare(`INSERT INTO mint_burn_supply_proofs
      (proof_id, config_key, config_fingerprint, from_block, to_block, status, evidence_json, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    return (id: string, evidence: unknown, at = proof.checkedAt, status = "proven") =>
      insert.run(id, proof.configKey, proof.configFingerprint, proof.fromBlock, proof.toBlock, status, JSON.stringify(evidence), at);
  }

  function rangeFixture() {
    vi.useFakeTimers();
    const fixture = reviewedBurnFixture(DAI);
    const row = burnRow(fixture);
    vi.setSystemTime(row.timestamp * 1000);
    const proof: ProofEvidence = {
      proofId: "proof-one", configKey: mintBurnConfigKey(fixture.config), configFingerprint: "current", lawRevision: "paired-supply-zero-transfers-v1",
      chainId: row.chain_id, stablecoinId: row.stablecoin_id, tokenAddress: fixture.config.contractAddress,
      decimals: fixture.config.decimals, fromBlock: row.block_number, toBlock: row.block_number,
      openingBlock: row.block_number - 1, closingBlock: row.block_number,
      openingHash: word(10n), closingHash: fixture.log.blockHash, openingSupplyRaw: "100000000000000000000000",
      closingSupplyRaw: "80000000000000000000000", mintRaw: "0", zeroRaw: "20000000000000000000000",
      deltaRaw: "-20000000000000000000000", residualRaw: "0", eventSetDigest: "digest", mintEvidence: "source-only",
      status: "proven", checkedAt: 1_700_000_000,
      members: [{ id: row.id, direction: row.direction, amountRaw: "20000000000000000000000",
        blockNumber: row.block_number, blockHash: fixture.log.blockHash }],
    };
    const proven: MintBurnRow = { ...row, supply_proof_id: proof.proofId, amount_raw: proof.members[0].amountRaw,
      burn_type: "effective_burn", burn_review_reason: "range-supply-destruction", amount_usd: 20_000 };
    return { row, proven, proof };
  }
  async function stagedRange() {
    const data = { ...openDatabase(), ...rangeFixture() };
    await persistProof(data.db, data.proof);
    await persistMintBurnRows(data.db, [data.proven]);
    return { ...data, accept: () => acceptProof(data.db, data.proof, [data.proven]) };
  }

  it("keeps pending proof chunks unresolved, then accepts them with debt and preserves proof on receipt-only replay", async () => {
    const { db, sqlite, read, row, proven, proof, accept } = await stagedRange();
    await recalc(db, [proven]);
    expectBurnCounts(read, 0, 1);
    expect(await accept()).toBe(true);
    expectDirtyHours(read, 1);
    sqlite.exec(`CREATE TRIGGER refuse_proof_rebuild BEFORE INSERT ON mint_burn_hourly
      BEGIN SELECT RAISE(ABORT, 'refused proof rebuild'); END`);
    await expect(drainDebt(db)).rejects.toThrow("refused proof rebuild");
    expectDirtyHours(read, 1);
    sqlite.exec("DROP TRIGGER refuse_proof_rebuild");
    await drainDebt(db);
    await persistMintBurnRows(db, [{ ...row, burn_review_reason: "supply-proof-context-unavailable" }]);
    expect(read("supply_proof_id, amount_raw, burn_type, burn_review_reason"))
      .toEqual({ supply_proof_id: proof.proofId, amount_raw: proven.amount_raw,
        burn_type: "effective_burn", burn_review_reason: "range-supply-destruction" });
    expectBurnCounts(read, 1, 0);
  });

  it("certifies complementary false zero-transfers, handles overlapping accepted mint proofs, and resists legacy rollback promotion", async () => {
    const { db, sqlite, read, row, proof, accept } = await stagedRange();
    await accept();
    const mk = (id: string, raw: string, ok: boolean, dir: "mint" | "burn" = "burn"): MintBurnRow => ({ ...row, id, direction: dir, amount_raw: raw, supply_proof_id: null,
      burn_type: dir === "mint" ? null : ok ? "effective_burn" : "review_required", burn_review_reason: dir === "mint" ? null : ok ? "reviewed-supply-destruction" : "unproven-supply-destruction" });
    const rs = [mk("m1", "5000", true, "mint"), mk("b1", "20000", true), mk("b2", "10000", false)];
    const res: ProofEvidence = { ...proof, status: "residual", reason: "false-zero-transfer-residual", mintRaw: "5000", zeroRaw: "30000", deltaRaw: "-15000", residualRaw: "-10000",
      members: rs.map((r) => ({ id: r.id, direction: r.direction, amountRaw: r.amount_raw!, blockNumber: r.block_number, blockHash: proof.closingHash! })) };
    expect(completeComplementary({ ...res, deltaRaw: "-20000", residualRaw: "-5000" }, rs).reason).toBe("false-zero-transfer-residual");
    expect(completeComplementary({ ...res, deltaRaw: "-10000", residualRaw: "-15000" }, rs).reason).toBe("range-supply-assumptions-inconsistent");
    const ok = completeComplementary(res, rs);
    expect(ok).toMatchObject({ status: "residual", reason: "complementary-false-zero-proof", provenBurnRaw: "20000", falseZeroRaw: "10000", residualRaw: "0" });
    applyProof(rs, ok); await db.prepare("DELETE FROM mint_burn_events").run();
    // Seed m1 with the prior accepted status='proven' proof ID to verify overlapping wider complementary replay.
    await persistMintBurnRows(db, [{ ...rs[0]!, supply_proof_id: proof.proofId }]);
    await persistProof(db, ok); await persistMintBurnRows(db, rs); await recalc(db, rs);
    expectBurnCounts(read, 1, 1); expect(await acceptProof(db, ok, rs)).toBe(true); await drainDebt(db); expectBurnCounts(read, 1, 0);
    await persistMintBurnRows(db, rs.slice(1).map((r, i) => ({ ...r, burn_type: "review_required", burn_review_reason: i ? "unproven-supply-destruction" : "supply-proof-context-unavailable", supply_proof_id: null })));
    expect((await db.prepare("SELECT id, burn_type, burn_review_reason, supply_proof_id FROM mint_burn_events ORDER BY id").all()).results).toEqual([
      { id: "b1", burn_type: "review_required", burn_review_reason: "supply-proof-context-unavailable", supply_proof_id: null },
      { id: "b2", burn_type: "review_required", burn_review_reason: "range-proven-false-zero-transfer", supply_proof_id: ok.proofId },
      { id: "m1", burn_type: null, burn_review_reason: null, supply_proof_id: proof.proofId },
    ]);
    const legAcc = "EXISTS (SELECT 1 FROM mint_burn_supply_proofs p WHERE p.proof_id = mint_burn_events.supply_proof_id AND p.status = 'proven' AND p.lifecycle = 'accepted')";
    sqlite.prepare(`UPDATE mint_burn_events SET burn_type = CASE WHEN ? IS NULL AND ${legAcc} AND ? = 'review_required' AND ? IN ('unproven-supply-destruction','supply-proof-context-unavailable') THEN CASE WHEN direction = 'mint' THEN NULL WHEN flow_type = 'bridge_transfer' THEN 'bridge_burn' ELSE 'effective_burn' END ELSE ? END, burn_review_reason = CASE WHEN ? IS NULL AND ${legAcc} AND ? = 'review_required' AND ? IN ('unproven-supply-destruction','supply-proof-context-unavailable') THEN 'range-supply-destruction' ELSE ? END, supply_proof_id = CASE WHEN ? IS NULL AND ${legAcc} THEN supply_proof_id ELSE ? END WHERE id = 'b2'`)
      .run(null, "review_required", "unproven-supply-destruction", "review_required", null, "review_required", "unproven-supply-destruction", "unproven-supply-destruction", null, null);
    await recalc(db, rs);
    expect(sqlite.prepare("SELECT burn_type, burn_review_reason, supply_proof_id FROM mint_burn_events WHERE id = 'b2'").get())
      .toEqual({ burn_type: "review_required", burn_review_reason: "unproven-supply-destruction", supply_proof_id: null });
    expectBurnCounts(read, 0, 2);
  });

  it("invalidates changed config proofs, dirties their hours, and cannot reactivate the old evidence", async () => {
    const { db, read, proof, accept } = await stagedRange();
    await accept();
    await drainDebt(db);
    expect(await invalidateMintBurnSupplyProofs(db, proof.configKey, proof.configFingerprint)).toBe(0);
    expect(await invalidateMintBurnSupplyProofs(db, proof.configKey, "changed-law")).toBe(1);
    expect(read("burn_type, burn_review_reason"))
      .toEqual({ burn_type: "review_required", burn_review_reason: "range-supply-proof-config-changed" });
    expectDirtyHours(read, 1);
    expect(await accept()).toBe(false);
    await drainDebt(db);
    expectBurnCounts(read, 0, 1);
  });

  it("invalidates removed or changed configs against the full registry while preserving another lane", async () => {
    const { db, sqlite, read, proof } = await stagedRange();
    const removed = { ...proof, proofId: "removed-proof", configKey: "removed-config" };
    const otherLane = { ...proof, proofId: "other-lane-proof", configKey: "other-lane-config" };
    await persistProof(db, removed);
    await persistProof(db, otherLane);
    expect(await invalidateChangedConfigs(db,
      new Map([[proof.configKey, "changed"], [otherLane.configKey, otherLane.configFingerprint]]))).toBe(2);
    expect(sqlite.prepare("SELECT lifecycle FROM mint_burn_supply_proofs WHERE proof_id = ?").get(otherLane.proofId))
      .toEqual({ lifecycle: "pending" });
    expect(sqlite.prepare("SELECT invalidation_reason FROM mint_burn_supply_proofs WHERE proof_id = ?").get(removed.proofId))
      .toEqual({ invalidation_reason: "range-supply-proof-config-removed" });
    expectDirtyHours(read, 1);
  });

  it.each([false, true])("retires expired scan spans without rebuilding partial raw (%s)", async (partial) => {
    const { db, sqlite, read, proven, proof, accept } = await stagedRange();
    await accept();
    await drainDebt(db);
    const token = tokenConfig(proof.stablecoinId);
    const fromTimestamp = Math.floor(proven.timestamp / 3600) * 3600;
    const scan: MintBurnScanCoverage = { configKey: proof.configKey, configFingerprint: mintBurnScanFingerprint(token),
      chainId: token.chain.chainId, fromBlock: proof.fromBlock, toBlock: proof.toBlock,
      fromTimestamp, toTimestamp: fromTimestamp + 3600, finalizedBlock: proof.toBlock, acceptedAt: fromTimestamp + 3700 };
    const admitted = async () => mintBurnScanCoverageAdmits([token],
      await readMintBurnScanCoverage(db, [token], fromTimestamp, scan.toTimestamp), fromTimestamp, scan.toTimestamp);
    await upsertMintBurnSyncState(db, scan.configKey, scan.toBlock, "monotonic-max", scan);
    expect(await admitted()).toBe(true);
    vi.setSystemTime((proof.checkedAt + 10 * 86400) * 1000);
    if (partial) sqlite.exec("UPDATE mint_burn_hourly SET burn_count = 2, net_flow_usd = -40000");
    else sqlite.exec("DELETE FROM mint_burn_events; DELETE FROM mint_burn_supply_proofs");
    expect(await (partial ? invalidateRange(db, proof.configKey, proof.fromBlock, proof.toBlock,
      "boundary-reorg", proof.checkedAt) : invalidateChangedConfigs(db,
      new Map([[proof.configKey, "new-law"]])))).toBe(1);
    expect(await admitted()).toBe(false);
    expectDirtyHours(read, 0);
    expect(read("burn_count, net_flow_usd", "hourly"))
      .toEqual({ burn_count: partial ? 2 : 1, net_flow_usd: partial ? -40_000 : -20_000 });
    await upsertMintBurnSyncState(db, scan.configKey, scan.toBlock, "monotonic-max", scan);
    expect(await admitted()).toBe(true);
    expect(await invalidateRange(db, proof.configKey, proof.fromBlock, proof.toBlock,
      "boundary-reorg", Math.floor(Date.now() / 1000))).toBe(1);
    expect(await admitted()).toBe(false);
    expect(await invalidateChangedConfigs(db, new Map())).toBe(1);
    expect(read("config_fingerprint", "supply_proof_configs"))
      .toEqual({ config_fingerprint: "removed" });
  });

  it("fences proof acceptance atomically when debt enqueue fails and refuses immutable evidence changes", async () => {
    const { db, sqlite, read, proof, accept } = await stagedRange();
    sqlite.prepare("UPDATE mint_burn_supply_proof_configs SET config_fingerprint = 'racing-law'").run();
    expect(await accept()).toBe(false);
    sqlite.prepare("UPDATE mint_burn_supply_proof_configs SET config_fingerprint = ?").run(proof.configFingerprint);
    sqlite.exec("DELETE FROM mint_burn_dirty_hours");
    sqlite.exec(`CREATE TRIGGER refuse_proof_debt BEFORE INSERT ON mint_burn_dirty_hours
      BEGIN SELECT RAISE(ABORT, 'refused proof debt'); END`);
    await expect(accept()).rejects.toThrow("refused proof debt");
    expect(read("lifecycle", "supply_proofs")).toEqual({ lifecycle: "pending" });
    await expect(persistProof(db, { ...proof, residualRaw: "1" }))
      .rejects.toThrow("supply-proof-immutable-evidence-mismatch");
  });

  it("invalidates only proofs overlapping reorg evidence and preserves economic exclusions", async () => {
    const { db, read } = openDatabase();
    const { proven, proof } = rangeFixture();
    proven.flow_type = "bridge_transfer";
    proven.burn_type = "bridge_burn";
    await persistProof(db, proof);
    await persistMintBurnRows(db, [proven]);
    await acceptProof(db, proof, [proven]);
    expect(await invalidateRange(db, proof.configKey, proof.toBlock + 1, proof.toBlock + 2,
      "boundary-reorg", proof.checkedAt)).toBe(0);
    expect(await invalidateRange(db, proof.configKey, proof.fromBlock, proof.toBlock,
      "boundary-reorg", proof.checkedAt)).toBe(1);
    expect(read("flow_type")).toEqual({ flow_type: "bridge_transfer" });
  });

  it.each(["changed-member", "missing-member", "changed-boundary"])("invalidates %s and descendant proof evidence", async (change) => {
    const { db, sqlite, read, proof, accept } = await stagedRange();
    await accept();
    const descendant: ProofEvidence = { ...proof, proofId: "proof-descendant",
      members: [{ ...proof.members[0], id: "descendant", blockNumber: proof.toBlock + 1, blockHash: word(13n) }],
      fromBlock: proof.toBlock + 1, toBlock: proof.toBlock + 2, openingBlock: proof.toBlock,
      closingBlock: proof.toBlock + 2, openingHash: proof.closingHash, closingHash: word(13n) };
    await persistProof(db, descendant);
    const replay: ProofEvidence = { ...proof, proofId: "proof-replay", checkedAt: proof.checkedAt + 1,
      ...(change === "missing-member" ? { members: [], eventSetDigest: "empty" }
        : change === "changed-boundary" ? { closingHash: word(99n) }
          : { members: [{ ...proof.members[0], blockHash: word(99n) }] }) };
    expect(await invalidateConflicts(db, replay))
      .toEqual({ invalidated: 2, conflict: true, reason: "range-supply-proof-canonical-conflict" });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mint_burn_supply_proofs WHERE lifecycle = 'invalidated'").get())
      .toEqual({ n: 2 });
    expectDirtyHours(read, 1);
  });

  it("stores no failed or quiet witnesses and accepts an empty proof without rows", async () => {
    const { db, sqlite } = openDatabase();
    const { proof } = rangeFixture();
    for (const status of ["unavailable", "residual"] as const) {
      await persistProof(db, { ...proof, status });
      expect(await acceptProof(db, { ...proof, status }, [])).toBe(false);
    }
    const quiet = { ...proof, members: [], zeroRaw: "0", deltaRaw: "0", closingSupplyRaw: proof.openingSupplyRaw };
    await persistProof(db, quiet);
    expect(await acceptProof(db, quiet, [])).toBe(true);
    expect(sqlite.prepare(`SELECT (SELECT COUNT(*) FROM mint_burn_supply_proofs) AS proofs,
      (SELECT COUNT(*) FROM mint_burn_supply_proof_configs) AS configs`).get()).toEqual({ proofs: 0, configs: 0 });
  });

  it("does not infer disappeared members from an unavailable raw scan and bounds conflict readback", async () => {
    const { db, sqlite } = openDatabase();
    const { proof } = rangeFixture();
    await persistProof(db, proof);
    const unavailable: ProofEvidence = { ...proof, proofId: "unavailable", status: "unavailable",
      members: [], eventSetDigest: undefined, openingHash: undefined, closingHash: undefined };
    expect(await invalidateConflicts(db, unavailable)).toEqual({ invalidated: 0, conflict: false });
    const insert = proofWriter(sqlite, proof);
    for (let index = 0; index < 101; index++) {
      const checkedAt = proof.checkedAt + index;
      for (const [prefix, row] of [["identical", proof], ["unavailable", unavailable]] as const) {
        const proofId = prefix + "-proof-" + index;
        insert(proofId, { ...row, proofId, checkedAt }, checkedAt, row.status);
      }
    }
    expect(await invalidateConflicts(db, proof)).toEqual({ invalidated: 0, conflict: false });
    for (let index = 0; index < 100; index++) {
      insert("different-proof-" + index, { ...proof, eventSetDigest: "digest-" + index });
    }
    expect(await invalidateConflicts(db, proof))
      .toEqual({ invalidated: 0, conflict: false, reason: "supply-proof-conflict-check-limit" });
  });

  it.each([
    ["non-array members", (evidence: Record<string, unknown>) => { evidence.members = "none"; }],
    ["a member without its block hash", (evidence: Record<string, unknown>) => {
      const [member] = evidence.members as Array<Record<string, unknown>>;
      evidence.members = [{ ...member, blockHash: undefined }];
    }],
  ] as const)("treats stored evidence with %s as a conflict instead of reading it", async (_label, corrupt) => {
    const { db, sqlite } = openDatabase();
    const { proof } = rangeFixture();
    const evidence: Record<string, unknown> = { ...proof, proofId: "proof-corrupt" };
    corrupt(evidence);
    proofWriter(sqlite, proof)("proof-corrupt", evidence);
    expect(await invalidateConflicts(db, proof))
      .toEqual({ invalidated: 1, conflict: true, reason: "supply-proof-stored-evidence-invalid" });
  });

  for (const entry of reviewedFalseBurnEntries) {
    it(`${entry.stablecoinId} counts proven burns only without turning an unsupported raw law into a mismatch`, async () => {
      const fixture = reviewedBurnFixture(entry.stablecoinId);
      const { db, read } = openDatabase();
      const rows: MintBurnRow[] = [];
      for (const actualBurn of [false, true]) {
        const txHash = abiWord(actualBurn ? 21n : 20n);
        const context = burnContext(fixture, actualBurn, txHash);
        const logs = context.receipt!.logs;
        contextMock.mockResolvedValueOnce(new Map([[txHash, context]]));
        const parsed = [burnRow(fixture, [logs[0]])];
        await classifyBridgeBurnRows(parsed, fixture.config, [endpoint()],
          { count: 0, limit: 20 }, new Map());
        parsed[0].amount_usd = 20_000;
        rows.push(...parsed);
      }
      await persistMintBurnRows(db, rows);
      await recalc(db, rows);
      expect(read("burn_count, burn_volume_usd, net_flow_usd", "hourly"))
        .toEqual({ burn_count: 1, burn_volume_usd: 20_000, net_flow_usd: -20_000 });
      expect(read("COUNT(*) AS n")).toEqual({ n: 2 });
      expect(auditInput({ config: fixture.config }))
        .toMatchObject({ status: "unsupported", reason: entry.unsupportedReason });
    });
  }

  it("reconciles retained legacy classifications with durable hourly debt and preserves actual burns", async () => {
    const fixture = reviewedBurnFixture(DAI);
    const { db, read } = openDatabase();
    const contexts = new Map<string, AlchemyLogsModule.AlchemyTransactionContextBatch>();
    const rows: MintBurnRow[] = [];
    for (const actualBurn of [false, true]) {
      const txHash = abiWord(actualBurn ? 21n : 20n);
      const context = burnContext(fixture, actualBurn, txHash);
      contexts.set(txHash, context);
      const parsed = burnRow(fixture, [context.receipt!.logs[0]]);
      rows.push({ ...parsed, burn_type: "effective_burn", burn_review_reason: null, amount_usd: 20_000 });
    }
    await insertMintBurnRows(db, rows);
    await recalc(db, rows);
    contextMock.mockResolvedValueOnce(contexts);
    expect(await reconcileFixtureBurns(db, fixture)).toBe(2);
    // A crash here leaves old hourly bytes and recoverable durable debt, not a lost repair.
    expect(read("burn_count", "hourly")).toEqual({ burn_count: 2 });
    expectDirtyHours(read, 1);
    await drainDebt(db);
    expect(read("burn_count, burn_volume_usd", "hourly"))
      .toEqual({ burn_count: 1, burn_volume_usd: 20_000 });
    expectDirtyHours(read, 0);
    expect(await reconcileFixtureBurns(db, fixture)).toBe(0);
  });

  async function seedBurnBatch(id: string, count: number, mode: "legacy" | "retry") {
    const onlyLastAvailable = mode === "retry";
    const fixture = reviewedBurnFixture(id);
    const database = openDatabase();
    const contexts = new Map<string, AlchemyLogsModule.AlchemyTransactionContextBatch>();
    const rows: MintBurnRow[] = [];
    for (let index = 0; index < count; index++) {
      const txHash = abiWord(BigInt(30 + index));
      const context = burnContext(fixture, onlyLastAvailable, txHash);
      if (!onlyLastAvailable || index === count - 1) contexts.set(txHash, context);
      const logs = context.receipt!.logs;
      const row = burnRow(fixture, onlyLastAvailable ? [logs[0]] : logs);
      rows.push(onlyLastAvailable ? {
        ...row, timestamp: row.timestamp + index, burn_type: "review_required",
        burn_review_reason: "supply-proof-context-unavailable",
      } : { ...row, burn_type: "effective_burn", burn_review_reason: null });
    }
    await insertMintBurnRows(database.db, rows);
    contextMock.mockResolvedValue(contexts);
    return { ...database, rows, run: () => reconcileFixtureBurns(database.db, fixture) };
  }

  it("bounds retained reconciliation and makes progress beyond the first batch", async () => {
    const { sqlite, run } = await seedBurnBatch("eurs-stasis", 25, "legacy");
    expect(await run()).toBe(20);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mint_burn_events WHERE burn_review_reason IS NULL").get()).toEqual({ n: 5 });
    expect(await run()).toBe(5);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM mint_burn_events WHERE burn_type = 'review_required'").get()).toEqual({ n: 25 });
    expect(await run()).toBe(0);
  });

  it("advances past twenty unavailable receipts and wraps without losing retry eligibility", async () => {
    const { sqlite, read, rows, run } = await seedBurnBatch(DAI, 21, "retry");
    await run();
    await run();
    expect(sqlite.prepare("SELECT burn_type FROM mint_burn_events WHERE id = ?").get(rows[20].id))
      .toEqual({ burn_type: "effective_burn" });
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM mint_burn_events
      WHERE burn_review_reason = 'supply-proof-context-unavailable'`).get()).toEqual({ n: 20 });
    contextMock.mockClear();
    await run();
    expect(contextMock).toHaveBeenCalled();
    expect(read("COUNT(*) AS n")).toEqual({ n: 21 });
  });

  it("does not reconstruct a partially pruned hour from its surviving raw burn", async () => {
    const fixture = reviewedBurnFixture(DAI);
    const { db, sqlite, read } = openDatabase();
    const parsed = burnRow(fixture);
    const row: MintBurnRow = { ...parsed, timestamp: 1_699_999_199,
      amount_usd: 20_000, burn_type: "effective_burn", burn_review_reason: null };
    await insertMintBurnRows(db, [row]);
    await recalc(db, [row]);
    // The retained aggregate includes an already-pruned sibling.
    sqlite.exec("UPDATE mint_burn_hourly SET burn_count = 2, burn_volume_usd = 45000, net_flow_usd = -45000");
    expect(await reconcileFixtureBurns(db, fixture)).toBe(0);
    expect(read("burn_count, burn_volume_usd", "hourly"))
      .toEqual({ burn_count: 2, burn_volume_usd: 45_000 });
    expectDirtyHours(read, 0);
    expect(contextMock).not.toHaveBeenCalled();
  });

  it("rolls back dirty-hour enqueue when its paired classification mutation fails", async () => {
    const fixture = reviewedBurnFixture(DAI);
    const { db, sqlite, read } = openDatabase();
    const row = burnRow(fixture);
    await insertMintBurnRows(db, [{ ...row, burn_type: "effective_burn", burn_review_reason: null }]);
    await recalc(db, [row]);
    sqlite.exec(`CREATE TRIGGER refuse_burn_repair BEFORE UPDATE OF burn_type ON mint_burn_events
      BEGIN SELECT RAISE(ABORT, 'refused repair'); END`);
    await expect(updateEventClassifications(db, [row])).rejects.toThrow("refused repair");
    expect(read("burn_type, burn_review_reason"))
      .toEqual({ burn_type: "effective_burn", burn_review_reason: null });
    expectDirtyHours(read, 0);
  });
});

describe("conditional range destruction proofs", () => {
  function expectProofReason(input: Parameters<typeof completeProof>[0], reason: string) {
    expect(completeProof(input).reason).toBe(reason);
  }

  const daiSample = () => sample(DAI, 2n, 1n);
  function sample(id: string, mint: bigint, zero: bigint, delta = mint - zero) {
    const token = tokenConfig(id);
    const logs = [log("mint", mint), log("burn", zero, 1)]
      .filter((item) => BigInt(item.data) > 0n).map((item) => ({ ...item, address: token.contractAddress }));
    const boundary = { ...ready(), fromSupplyRaw: (10n ** 30n).toString(), toSupplyRaw: (10n ** 30n + delta).toString() };
    const guard = runtimeEntry(token)?.supplyBurnProof?.range?.guard;
    if (guard?.status === "pinned") boundary.views = { from: { rangeImplementation: word(BigInt(guard.expected)) },
      to: { rangeImplementation: word(BigInt(guard.expected)) } };
    return { ...rangeLogs(token, logs), boundary };
  }
  it.each([
    [DAI, "23102350376131474782440044", "23035402583576159626989568", "66947792555315155450476"],
    ["usdd-tron-dao-reserve", "175062047919566023590918", "175168687129000000000000", "-106639209433976409082"],
    [DAI, "217997446533011548411769173", "230256077730574711853048692", "-12258631197563163441279519"],
    ["usdd-tron-dao-reserve", "884452026740638281846429", "751759459274000000000000", "132692567466638281846429"],
  ])("proves sampled %s raw integers beyond Number precision (%s)", (id, mint, zero, delta) => {
    const proof = completeProof(sample(id, BigInt(mint), BigInt(zero), BigInt(delta)));
    expect(proof).toMatchObject({ status: "proven", mintRaw: mint, zeroRaw: zero, deltaRaw: delta, residualRaw: "0" });
    expect(proof.members).toHaveLength(2);
    expect(proof.eventSetDigest).toMatch(/^[0-9a-f]{64}$/);
  });
  it.each([
    [DAI, "1000000000000000000", "17331907050708556709906128"],
    ["usdd-tron-dao-reserve", "750426822258", "4407563319673499500278769"],
  ])("rejects the historical %s false-zero control without tolerance", (id, zero, supply) => {
    const args = sample(id, 0n, BigInt(zero), 0n);
    args.boundary.fromSupplyRaw = supply;
    args.boundary.toSupplyRaw = supply;
    expect(completeProof(args)).toMatchObject({ status: "residual", reason: "false-zero-transfer-residual",
      residualRaw: `-${zero}` });
  });
  it("requires the reviewed family and admits AUSD behind its reviewed dispatch guard", () => {
    for (const token of MINT_BURN_CONFIGS) {
      const eligibility = rangeEligibility(token);
      if (eligibility.supported) expect(runtimeEntry(token)?.unsupportedReason)
        .toMatch(/^zero-address-transfer-without-supply-change:/);
    }
    expect(rangeEligibility(tokenConfig("ausd-agora")).supported).toBe(true);
    expect(rangeEligibility(tokenConfig("m-m0")).supported).toBe(false);
    const args = daiSample();
    const entry = runtimeEntry(args.config)!;
    const reviewed = reviewedEntry(DAI);
    expect(validateEntry({ ...reviewed, totalSupplyView: { isStoredSum: false } }))
      .toContainEqual(expect.stringContaining("invalid conditional range law"));
    expect(resolveMintBurnRangeProofEligibility({ ...entry, invariant: "usdo-bonus-multiplier-shares" }, args.config).supported).toBe(false);
  });
  it("includes dust before economic filtering and never promotes members of a failed range", () => {
    const args = sample(DAI, 1n, 10n);
    const proof = completeProof(args);
    expect(proof).toMatchObject({ status: "proven", mintRaw: "1", zeroRaw: "10", deltaRaw: "-9" });
    const failed = completeProof({ ...args, boundary: { ...args.boundary, toSupplyRaw: args.boundary.fromSupplyRaw } });
    const row = { id: proof.members[1].id, direction: "burn", block_number: 102, flow_type: "standard", burn_type: "review_required" } as MintBurnRow;
    applyProof([row], failed);
    expect(row.supply_proof_id).toBeUndefined();
    expect(row.burn_type).toBe("review_required");
    row.amount_raw = "9";
    expect(() => applyProof([row], proof)).toThrow("range-proof-member-raw-mismatch");
    expect(row.amount_raw).toBe("9");
  });
  it("refuses USYC counterfeit offsetting cycles, but proves the sampled mint-free burn", () => {
    expect(completeProof(sample("usyc-hashnote", 100000000n, 100000000n, 0n)))
      .toMatchObject({ status: "unavailable", reason: "range-mint-evidence-required" });
    expect(completeProof(sample("usyc-hashnote", 0n, 100000000n)))
      .toMatchObject({ status: "proven", mintRaw: "0", zeroRaw: "100000000", deltaRaw: "-100000000" });
  });
  it("replays the Nov 27 USYC bridge and fee receipts through the mint-free range gate", async () => {
    const fixture = reviewedBurnFixture("usyc-hashnote");
    const token = fixture.config.contractAddress.slice(2), transfer = fixture.config.events[0].topicHash.slice(2);
    const router = "231d51f23dad8a58b867c47884e88e6e122f3f12", minter = "fd78ee919681417d192449715b2594ab58f5d002";
    const teller = "ee35f963bfc71b51ec95147f26c030d674ea30e6", shares = "27b63775c14e", fee = "93e2c23ca";
    // Exact proof-bearing logs, with each ABI word stored without left padding.
    const receipts = [
      ["0x51b9aa1ff526fc5656e5770a67ed5d11d9104d2094507ac8f88f94024baeff4d", "0x1947191", 0x2d, true, [
        [token, `${transfer} 0 ${router}`, shares],
        [teller, `dcbc1c05240f31ff3ad067ef1ee35ce4997762752e3a095284754544f4c709d7 ${router} ${router}`, `2d79883d2000 ${shares}`],
        [teller, `3672435a0cb047a194a35f62a596f99687620b27db9f6690553d4f7e5e3b98e4 ${router} ${router}`, `2d79883d2000 ${shares} fe4480d719eb16e 0`],
        [token, `${transfer} ${router} ${minter}`, shares],
        [token, `${transfer} ${minter} 0`, shares],
        [`81d40f21f12a8f0e3252bccb954d722d4c464b64`, `8c5261668696ce22758910d05bab8f186d6eb247ceac2af2e82c7dc17669b036`, `20 178 100000000000000110000000000000000000000000000000000000000 28b5a0e9c621a5ba daa536219b3a228c8168cf5d00000000000000000000000028b5a0e9c621a5ba daa536219b3a228c8168cf5d0000000000000000000000000000000000000000 7d000000000000000010000000000000000 136471a34f6ef19fe571effc1ca711fdb8e49f2b0000000000000000 87433fec6f8d9df13d1e17c4b11364ecd2e93a510000000000000000 27b63775c14e0000000000000000 231d51f23dad8a58b867c47884e88e6e122f3f120000000000000000 0 0 0`],
        [`28b5a0e9c621a5badaa536219b3a228c8168cf5d`, `c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5 ${token} ${router} 7d0`, `${shares} 87433fec6f8d9df13d1e17c4b11364ecd2e93a51 11 28b5a0e9c621a5badaa536219b3a228c8168cf5d 0 0 e0 0`],
      ]],
      ["0xf35de6dd9d0679a5de68a16cf84afdd49ff64224bd554617489e971cedb7bb37", "0x19476d5", 0x257, false, [
        [token, `${transfer} 0 ed96e247655361031aee6514cd1b89c7141b59d5`, fee],
        [`74f2199aeb743f68f05943e5715a33eaf2b61f53`, `9eb97636dd72f6900ac13af43ef8f121ec7f80d9d5d65ec478a0c2750b203075`, `232 fe58b1cc5ab8cee`],
        [`9fde717a21c5b272b8956d3aa0c3551e1ffd23d7`, `4aa002eeef409b39c0a68c1e9974c8e847463e35e0032ec6d251786a3eb2bc2d ${token} 232`, `7b36884559998 43bf3c02f0 6b9c25ad7a4ad 6b09871b fe44e353eeb2447 ${fee} 26186d0220`],
      ]],
    ] as const;
    for (const [hash, blockNumber, start, bridge, tuples] of receipts) {
      const to = `0x${bridge ? router : "9fde717a21c5b272b8956d3aa0c3551e1ffd23d7"}`;
      const block = Number(blockNumber), blockHash = word(12n), pad = (value: string) => value.padStart(64, "0");
      const logs = tuples.map(([address, topics, data], index) => ({ ...fixture.log, address: `0x${address}`,
        logIndex: `0x${(start + index).toString(16)}`, blockNumber, blockHash, transactionHash: hash,
        topics: topics.split(" ").map((value) => `0x${pad(value)}`), data: `0x${data.split(" ").map(pad).join("")}` }));
      const proof = completeProof(sample("usyc-hashnote", 1n, bridge ? 1n : 0n, bridge ? 0n : 1n));
      expect(proof).toMatchObject({ status: "unavailable", reason: "range-mint-evidence-required" });
      const cases = bridge ? ["ok", "emitter", "amount", "order", "extra"]
        : ["ok", "aggregator", "duplicate-report", "emitter", "amount", "recipient"];
      for (const change of cases) {
        const receiptLogs = structuredClone(logs);
        const witness = receiptLogs[bridge ? 6 : 2]!;
        if (change === "aggregator") {
          receiptLogs.splice(2, 0, { ...receiptLogs[1], logIndex: witness.logIndex });
          witness.logIndex = `0x${(start + 3).toString(16)}`;
        }
        if (change === "duplicate-report") receiptLogs.push({ ...witness, logIndex: `0x${(start + 3).toString(16)}` });
        if (change === "emitter") witness.address = fixture.log.address;
        if (change === "amount") {
          const offset = bridge ? 2 : 2 + 5 * 64;
          witness.data = witness.data.slice(0, offset) + pad("1") + witness.data.slice(offset + 64);
        }
        if (change === "order") [receiptLogs[1].logIndex, receiptLogs[3].logIndex] = [receiptLogs[3].logIndex, receiptLogs[1].logIndex];
        if (change === "extra") receiptLogs.push({ ...receiptLogs[0], logIndex: `0x${(start + tuples.length).toString(16)}` });
        if (change === "recipient") receiptLogs[0].topics[2] = word(1n);
        const rows = fixture.config.events.flatMap((event) => parseMintBurnLogs(fixture.config, event,
          receiptLogs.filter((entry) => entry.address === fixture.config.contractAddress && entry.topics[0] === event.topicHash
            && entry.topics[event.direction === "mint" ? 1 : 2] === word(0n)),
          new Map([[block, 1_795_737_600]]), fixture.priceContext).rows);
        contextMock.mockResolvedValueOnce(new Map([[hash, {
          tx: { hash, to, input: "0x", from: fixture.config.contractAddress, blockHash, blockNumber },
          receipt: { to, transactionHash: hash, blockNumber, blockHash, status: "0x1", logs: receiptLogs },
        }]]));
        const result = await classifyBridgeBurnRows(rows, fixture.config, [endpoint()],
          { count: 0, limit: 20 }, new Map());
        applyProof(rows, proof);
        expect(result.txContextShortfalls).toBe(0);
        expect(rows).toHaveLength(bridge ? change === "extra" ? 3 : 2 : 1);
        for (const row of rows) expect([row.flow_type, row.burn_type], change).toEqual(change === "ok" || change === "aggregator"
          ? [bridge ? "bridge_transfer" : "protocol_internal", row.direction === "burn" ? "bridge_burn" : null]
          : ["standard", "review_required"]);
      }
    }
  });
  it("withholds both USYC mint semantics and exact net when the mint-free guard fails", () => {
    const proof = completeProof(sample("usyc-hashnote", 1n, 1n, 0n));
    const rows = [{ id: "mint", direction: "mint", flow_type: "standard", burn_type: null }] as MintBurnRow[];
    applyProof(rows, proof);
    expect(rows[0]).toMatchObject({ burn_type: "review_required", burn_review_reason: "range-mint-evidence-required" });
  });
  it.each(["usyc-hashnote", "eurs-stasis", "ausd-agora"])("requires both %s pins and an exhaustive change-free range", (id) => {
    const args = sample(id, 0n, 1n);
    expectProofReason({ ...args, boundary: { ...args.boundary, views: undefined } }, "range-guard-evidence-missing");
    expect(completeProof({ ...args, boundary: { ...args.boundary,
      views: { from: { rangeImplementation: word(1n) }, to: args.boundary.views!.to } } }).reason).toBe("range-guard-mismatch");
    const guard = runtimeEntry(args.config)!.supplyBurnProof!.range!.guard!;
    if (guard.status !== "pinned") throw new Error("missing fixture pin");
    expect(completeProof({ ...args, conservationLogs: [{
      eventDef: { signature: "Changed(address)", topicHash: guard.changeTopic, role: "guard" }, logs: [log("mint", 0n)],
    }] }).reason).toBe("range-implementation-changed");
  });
  it("requires complete logs, canonical boundaries, and refuses positive residual or positive zero-to-zero", () => {
    const args = daiSample();
    expectProofReason({ ...args, complete: false }, "incomplete-log-range");
    expectProofReason({ ...args, boundary: undefined }, "boundary-evidence-missing");
    expectProofReason({ ...args, boundary: { status: "unavailable", reason: RPC_FAILED } }, RPC_FAILED);
    expectProofReason({ ...args, boundary: { ...args.boundary, toBlockHash: word(99n) } }, "closing-log-hash-mismatch");
    expectProofReason(sample(DAI, 2n, 1n, 0n), "range-supply-assumptions-inconsistent");
    args.logs[0].logs[0].removed = true;
    expectProofReason({ ...args, complete: false }, "removed-log-reorg");
    args.logs[0].logs[0].removed = false;
    args.logs[0].logs[0].topics[2] = word(0n);
    expectProofReason(args, "ambiguous-zero-transfer");
  });
  it("proves a complete empty range and keeps exact subset boundaries in its identity", () => {
    const args = sample(DAI, 0n, 0n);
    const proof = completeProof(args);
    expect(proof).toMatchObject({ status: "proven", mintRaw: "0", zeroRaw: "0", members: [] });
    expect(completeProof({ ...args, fromBlock: 102 }).proofId).not.toBe(proof.proofId);
  });
  it("skips all supply receipt requests for a proven non-bridge range and preserves bridge exclusions", async () => {
    const args = sample(DAI, 0n, 20000n * 10n ** 18n);
    const proof = completeProof(args);
    const fixture = reviewedBurnFixture(DAI);
    const row = parseMintBurnLogs(args.config, fixture.eventDef, args.logs[1].logs,
      new Map([[102, 1024]]), fixture.priceContext).rows[0];
    await classifyBridgeBurnRows([row], args.config, [], { count: 0, limit: 25 }, new Map(), undefined, { rangeSupplyProof: proof });
    applyProof([row], proof);
    expect(contextMock).not.toHaveBeenCalled();
    expect(row).toMatchObject({ burn_type: "effective_burn", supply_proof_id: proof.proofId });
    row.flow_type = "bridge_transfer";
    row.burn_type = "bridge_burn";
    applyProof([row], proof);
    expect(row).toMatchObject({ flow_type: "bridge_transfer", burn_type: "bridge_burn" });
  });
  it("binds source law and decimal/config drift to proof identity", () => {
    const args = daiSample();
    const entry = runtimeEntry(args.config)!;
    const proof = completeProof(args);
    const missingLaw = completeProof({ ...args, lawFor: () => ({ ...entry, supplyBurnProof: undefined }) });
    expect(missingLaw).toMatchObject({ status: "unavailable", mintEvidence: "require-empty", reason: "range-law-unreviewed" });
    expect(mintBurnConservationFingerprint(args.config, () => ({ ...entry,
      supplyBurnProof: { ...entry.supplyBurnProof, range: { law: "paired-supply-zero-transfers-v1", mintEvidence: "require-empty" } } })))
      .not.toBe(proof.configFingerprint);
    expect(completeProof({ ...args, config: { ...args.config, decimals: 6 } }).status).toBe("unavailable");
  });
});
