import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256 } from "viem";
import { describe, expect, it, vi } from "vitest";
import { FailureScenariosByIdSchema } from "@shared/lib/failure-scenarios";
import * as scenarioRegistry from "../../lib/failure-scenario-checks";
import {
  ERC1967_SLOTS,
  SAFE_SENTINEL,
  SAFE_SLOTS,
  readErc1967Proxy,
  readSafeWithOwnerCodeBytes,
  readSafeWithOwnerCodeHashes,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  type ScenarioCheckContext,
  type ScenarioDocument,
  type ScenarioDocumentBaselines,
  type ScenarioReadClient,
} from "../../lib/failure-scenario-checks/context";
import {
  assertScenarioRegistry,
  pinScenarioChain,
  documentText,
  parseDocumentRefreshSelection,
  planDocumentRefresh,
  readScenarioDocumentBaselines,
  serializeScenarioDocumentBaselines,
} from "../verify-failure-scenarios";
import {
  assertApprovalUrl, buildScenarioBrief, findApprovedBaseline, recordScenarioApproval, renderScenarioBrief,
} from "../approve-failure-scenario";
import { computeFailureScenarioContentHash } from "@shared/lib/failure-scenarios";

const { FAILURE_SCENARIO_CHECKS } = scenarioRegistry;

const records = FailureScenariosByIdSchema.parse(JSON.parse(readFileSync("data/failure-scenarios.json", "utf8")));
const record = records["usds-sky"]!;
const watch = scenarioDocumentWatch("terms", "Fixture terms", [{ sourceId: "terms", publisher: "Fixture" }], "Human review required.");
const documentRecord = { ...record, sources: [{ id: "terms", label: "Fixture terms", url: "https://example.com/terms" as const, observedAt: "2026-10-07" }] };

function document(html: string, metadata: Partial<NonNullable<ScenarioDocument["fingerprint"]>> = {}): ScenarioDocument {
  const normalizedText = documentText(html);
  return {
    sourceId: "terms", url: "https://example.com/terms", publisher: "Fixture", fetchedAt: "2026-10-07T12:00:00.000Z", normalizedText,
    fingerprint: { contentHash: createHash("sha256").update(normalizedText).digest("hex"), revision: null, lastModified: null, etag: null, ...metadata },
  };
}

async function compareDocuments(recorded: ScenarioDocument, fetched: ScenarioDocument) {
  return watch.run({ record: documentRecord, chains: {}, memo: new Map(), documentWatch: { recorded: [recorded], fetched: [fetched] } });
}

function html(noise: string, substance = "Verified customers may redeem at a minimum of $100,000.") {
  return `<html><head><script nonce="${noise}">window.timestamp="${noise}";window.session="${noise}";</script><link href="/assets/${noise}.css?cache=${noise}"></head><body><main data-build-id="${noise}"><h1>Redemption terms</h1><p>Last updated: February 26, 2026</p><p>${substance}</p><img src="/assets/${noise}.png?token=${noise}"><a href="/fees?session=${noise}">Fees</a></main><footer>Request ${noise}</footer></body></html>`;
}

it("admits only matching records and providers on the pinned chain and fork", async () => {
  assertScenarioRegistry(records);
  for (const invalid of [{ ...records, orphan: record }, {}]) expect(() => assertScenarioRegistry(invalid)).toThrow("registry mismatch");
  let drift = "";
  const providers = ["wrong", "height", "primary", "fork", "backup"].map((host) => `https://${host}.test`);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    let host = new URL(String(url)).hostname.split(".")[0];
    if (host === "backup" && drift) host = drift;
    if (method === "eth_call") {
      if (host === "primary") return new Response(null, { status: 503 });
      if (host === "legacy" && params[1].blockHash) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "bad block" } });
      return Response.json({ jsonrpc: "2.0", id, result: params[1] });
    }
    const result = method === "eth_chainId" ? (host === "wrong" ? "0x2" : "0x1")
      : { number: host === "height" ? "0x2" : "0x1", timestamp: "0x1", hash: "0x" + (host === "fork" ? "b" : "a").repeat(64) };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  try {
    const pin = await pinScenarioChain(1, providers, 1n);
    expect(pin.providers).toEqual(["primary.test", "backup.test"]);
    const read = () => pin.client.request({ method: "eth_call", params: [{}, "0x1"] });
    expect(await read()).toEqual({ blockHash: pin.block.hash, requireCanonical: true });
    drift = "legacy";
    expect(await read()).toBe("0x1");
    for (drift of ["wrong", "fork"]) await expect(read()).rejects.toThrow("mismatch");
    await expect(pinScenarioChain(1, providers, 3n)).rejects.toThrow("No provider");
  } finally { fetch.mockRestore(); }
});

describe("scenario document substance fingerprints", () => {
  it("still detects an injected substantive redemption edit with unchanged transport headers", async () => {
    const result = await compareDocuments(document(html("one")), document(html("two", "Every holder may redeem without any minimum.")));
    expect(result.verdict).toBe("changed");
    expect(result.observed).toMatchObject({ differences: [{ sourceId: "terms", observedExcerpt: expect.stringContaining("Every holder") }] });
  });

  it("retains printed date changes and independently compares printed revisions", async () => {
    const before = document(html("one"));
    const after = document(html("two").replace("February 26, 2026", "October 7, 2026"));
    expect((await compareDocuments(before, after)).verdict).toBe("changed");
    expect((await compareDocuments(before, { ...before, fingerprint: { ...before.fingerprint!, revision: "Version October 7, 2026" } })).verdict).toBe("changed");
  });

  it("retains the PDF byte-hash safeguard and source identity checks", async () => {
    const before = document(html("one"), { fileHash: "a".repeat(64) });
    expect((await compareDocuments(before, document(html("one"), { fileHash: "b".repeat(64) }))).verdict).toBe("changed");
    expect((await compareDocuments(before, { ...before, url: "https://example.com/replaced-terms" })).verdict).toBe("changed");
  });
});

const skyPin = BigInt(record.evidencePin.block);
const skyOther = "0x0000000000000000000000000000000000000001";
const skyApprovals = 7_021_965_956n * 10n ** 18n;
interface SkyOverrides {
  hat?: string; approvals?: bigint; live?: bigint; usdsWard?: bigint; momWard?: bigint; delay?: bigint;
  pauseAuthority?: string; momAuthority?: string; pauseProxy?: string; proxyOwner?: string; currentCode?: string;
  logs?: readonly { eventName: "Rely" | "Deny"; usr: string }[];
}

function skyContext(overrides: SkyOverrides = {}): ScenarioCheckContext {
  const [chief, pause, proxy, mom, psm] = ["chief", "pause", "pause-proxy", "lite-psm-mom", "lite-psm"].map((id) => scenarioSourceAddress(record, id).toLowerCase());
  const client = {
    readContract: vi.fn(async ({ address, functionName, args, blockNumber }: { address: string; functionName: string; args?: readonly string[]; blockNumber: bigint }) => {
      const pinned = blockNumber === skyPin;
      switch (functionName) {
        case "hat": return pinned ? scenarioSourceAddress(record, "sitting-hat") : overrides.hat ?? scenarioSourceAddress(record, "sitting-hat");
        case "approvals": return pinned ? skyApprovals : overrides.approvals ?? skyApprovals;
        case "live": return overrides.live ?? 1n;
        case "owner": return address.toLowerCase() === pause ? "0x0000000000000000000000000000000000000000" : overrides.proxyOwner ?? pause;
        case "authority": return address.toLowerCase() === mom ? overrides.momAuthority ?? chief : overrides.pauseAuthority ?? chief;
        case "proxy": return overrides.pauseProxy ?? proxy;
        case "wards": return address.toLowerCase() === psm && args?.[0]?.toLowerCase() === mom ? overrides.momWard ?? 1n : overrides.usdsWard ?? 1n;
        case "delay": return overrides.delay ?? 172_800n;
        default: throw new Error(`Unexpected read ${functionName}`);
      }
    }),
    getBytecode: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => blockNumber === skyPin ? "0x6000" : overrides.currentCode ?? "0x6000"),
    getLogs: vi.fn(async () => (overrides.logs ?? []).map(({ eventName, usr }, logIndex) => ({ eventName, args: { usr }, blockNumber: skyPin + 1n, logIndex, removed: false }))),
  } as unknown as ScenarioReadClient;
  return { record, chains: { 1: { client, blockNumber: skyPin + 1n } }, memo: new Map() };
}

const skyChecks = FAILURE_SCENARIO_CHECKS["usds-sky"]!.checks;
const runSky = (id: string, overrides: SkyOverrides = {}) => skyChecks.find((check) => check.id === id)!.run(skyContext(overrides));

describe("Sky governance route, halt authority and live figures", () => {
  it.each<SkyOverrides>([{ live: 0n }, { usdsWard: 0n }, { pauseAuthority: skyOther }, { pauseProxy: skyOther }, { proxyOwner: skyOther }])("breaks the Chief-to-PauseProxy route on %o", async (override) => {
    expect((await runSky("hat-approvals-bar", override)).verdict).toBe("changed");
  });

  it.each(["dai-makerdao", "susds-sky"])("checks the pinned delegate share for %s", async (id) => {
    const check = FAILURE_SCENARIO_CHECKS[id]!.checks.find((entry) => entry.id === "chief-top-delegate-share")!;
    const rec = structuredClone(records[id]!);
    rec.keyFigures.find((figure) => figure.label === "Largest Chief VoteDelegate share")!.value = "54.7%";
    const readContract = vi.fn().mockResolvedValueOnce(5465n).mockResolvedValueOnce(10000n);
    const client = { readContract } as unknown as ScenarioReadClient;
    const context = { record: rec, chains: { 1: { client, blockNumber: skyPin } }, memo: new Map() };
    expect(await check.run(context)).toMatchObject({ verdict: "holds", observed: { sharePct: "54.7%" } });
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({
      address: scenarioSourceAddress(rec, "chief"), functionName: "deposits",
      args: [scenarioSourceAddress(rec, "chief-top-delegate")], blockNumber: skyPin,
    }));
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({
      address: scenarioSourceAddress(rec, "sky"), functionName: "balanceOf",
      args: [scenarioSourceAddress(rec, "chief")], blockNumber: skyPin,
    }));
    readContract.mockResolvedValueOnce(5464n).mockResolvedValueOnce(10000n);
    expect((await check.run(context)).verdict).toBe("changed");
    readContract.mockResolvedValueOnce(0n).mockResolvedValueOnce(0n);
    expect((await check.run(context)).verdict).toBe("unavailable");
  });

  it("reports hat rotation, weight and code drift outside the route verdict", async () => {
    expect((await runSky("hat-approvals-bar", { hat: skyOther, approvals: 1n, currentCode: "0x6001" })).verdict).toBe("holds");
    expect((await runSky("hat-approval-weight", { hat: skyOther })).verdict).toBe("changed");
    expect((await runSky("hat-approval-weight", { approvals: 1n })).verdict).toBe("changed");
    expect((await runSky("governance-runtime", { currentCode: "0x6001" })).verdict).toBe("changed");
    expect((await runSky("governance-runtime")).verdict).toBe("holds");
  });

  it.each([[172_799n, "changed"], [172_800n, "holds"], [172_801n, "changed"]] as const)("treats a %s-second Pause delay as %s", async (delay, verdict) => {
    expect((await runSky("pause-delay", { delay })).verdict).toBe(verdict);
  });

  it("needs the live Chief, the Mom's Chief authority and its LitePSM ward for the immediate halt", async () => {
    for (const override of [{ live: 0n }, { momWard: 0n }, { momAuthority: skyOther }]) expect((await runSky("litepsm-halt-authority", override)).verdict).toBe("changed");
    expect((await runSky("litepsm-halt-authority", { hat: skyOther })).verdict).toBe("holds");
  });

  it("replays LitePSM ward events after the reviewed roster", async () => {
    expect((await runSky("litepsm-wards")).verdict).toBe("holds");
    expect((await runSky("litepsm-wards", { logs: [{ eventName: "Rely", usr: skyOther }] })).verdict).toBe("changed");
    expect((await runSky("litepsm-wards", { logs: [{ eventName: "Rely", usr: skyOther }, { eventName: "Deny", usr: skyOther }] })).verdict).toBe("holds");
  });
});

const capChecks = FAILURE_SCENARIO_CHECKS["cusd-cap"]!.checks;
const capRecord = records["cusd-cap"]!;
const capDevSafe = scenarioSourceAddress(capRecord, "dev-safe");
const capVault = scenarioSourceAddress(capRecord, "yearn-fr-usdc");
const capOwners = [
  "0x62d0b3c0a77be77eab2060266a95ffad9e6a3f51",
  "0x7c29f6a93df60bcd3b20f03b57a2f9e698fd4128",
  "0xa62f87a9d4b5ee1f83cb644ea076832a396101b8",
  "0xdd30a4712e6b34926d4f5aa99c1881573407538c",
  "0xdf466fa3ddd0042d990fa9a023e040884cbad439",
];
const capZeroWord = `0x${"0".repeat(64)}`;
const capCloneTarget = "d8063123bba3b480569244ae66bfe72b6c84b00d";
const capCloneCode = `0x363d3d373d3d3d363d73${capCloneTarget}5af43d82803e903d91602b57fd5bf3`;

function capContext(overrides: {
  storage?: { slot: "guard" | "module"; value: string | undefined };
  bytecode?: { value: string | undefined };
  supply?: bigint;
  threshold?: bigint;
  roleMask?: bigint;
  borrows?: bigint;
} = {}): ScenarioCheckContext {
  const client = {
    getStorageAt: vi.fn(async ({ slot }: { slot: string }) => {
      const kind = slot === "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8" ? "guard" : "module";
      return overrides.storage?.slot === kind ? overrides.storage.value : capZeroWord;
    }),
    getBytecode: vi.fn(async () => overrides.bytecode ? overrides.bytecode.value : capCloneCode),
    getBlock: vi.fn(async ({ blockNumber }: { blockNumber: bigint }) => {
      expect(blockNumber).toBe(26176412n);
      return { hash: "0x56f2912d76897450bce60bae7090204c9b7fdc54223472a5d54571b319b999d1" };
    }),
    getLogs: vi.fn(async () => []),
    readContract: vi.fn(async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case "getThreshold": return overrides.threshold ?? 3n;
        case "getOwners": return capOwners;
        case "roles": return overrides.roleMask ?? 16383n;
        case "fractionalReserveVault": return capVault;
        case "getMinDelay": return 86400n;
        case "hasRole": return true;
        case "totalSupply": return overrides.supply ?? 100n * 10n ** 18n;
        case "totalBorrows": return overrides.borrows ?? 76n * 10n ** 6n;
        default: throw new Error(`Unexpected Cap read ${functionName}`);
      }
    }),
  } as unknown as ScenarioReadClient;
  return { record: capRecord, chains: { 1: { client, blockNumber: 26521648n } }, memo: new Map() };
}

function runCapCheck(id: string, overrides: Parameters<typeof capContext>[0] = {}) {
  return capChecks.find((check) => check.id === id)!.run(capContext(overrides));
}

describe("Cap pinned scenario evidence", () => {
  it.each(["guard", "module"] as const)("rejects unavailable or malformed %s storage rather than inventing zero", async (slot) => {
    for (const value of [undefined, "", "0x", "0x00", `0x${"0".repeat(63)}`, `0x${"g".repeat(64)}`, `0x${"0".repeat(66)}`]) {
      await expect(runCapCheck("safe-composition", { storage: { slot, value } })).rejects.toMatchObject({
        name: "ScenarioReadUnavailableError",
        message: expect.stringContaining("Storage word unavailable"),
      });
    }
  });

  it("retains complete zero words as observed empty Safe state", async () => {
    const result = await runCapCheck("safe-composition");
    expect(result).toMatchObject({
      verdict: "holds",
      observed: { threshold: 3, owners: capOwners, guard: `0x${"0".repeat(40)}`, moduleHead: "none" },
    });
  });

  it.each([
    { borrows: 24_999_999n, verdict: "changed", displayed: 25 },
    { borrows: 85_830_000n, verdict: "holds", displayed: 85.83 },
  ])("compares the rounded published share for $borrows raw USDC units", async ({ borrows, verdict, displayed }) => {
    const result = await runCapCheck("operator-lending-share", { borrows });
    expect(result).toMatchObject({ verdict, observed: { borrowSharePct: displayed } });
    expect(capChecks.find((check) => check.id === "operator-lending-share")?.kind).toBe("figure");
  });

  it("measures three-owner authorization independently of Safe configuration drift", async () => {
    expect((await runCapCheck("safe-quorum", { threshold: 2n })).verdict).toBe("holds");
    expect((await runCapCheck("safe-quorum", { threshold: 4n })).verdict).toBe("changed");
    expect((await runCapCheck("safe-composition", { threshold: 2n })).verdict).toBe("changed");
  });

  it("tests the withdrawal-limit role independently of clone drift", async () => {
    expect(await runCapCheck("fr-vault-roles", { roleMask: 512n })).toMatchObject({
      verdict: "holds", observed: { roleMask: "512" },
    });
    expect((await runCapCheck("fr-vault-roles", { roleMask: 16383n - 512n })).verdict).toBe("changed");
  });

  it("tests the reallocation roles independently of the withdrawal-limit role", async () => {
    expect((await runCapCheck("fr-vault-debt-roles", { roleMask: 193n })).verdict).toBe("holds");
    for (const bit of [1n, 64n, 128n]) {
      expect((await runCapCheck("fr-vault-debt-roles", { roleMask: 16383n - bit })).verdict).toBe("changed");
    }
  });

  it("accepts the complete reviewed minimal proxy and its current pointer", async () => {
    expect(await runCapCheck("fr-vault-runtime")).toMatchObject({ verdict: "holds", observed: { cloneTarget: `0x${capCloneTarget}`, vault: capVault } });
  });
  it("replays the entire proposer suffix through the evidence pin", async () => {
    const context = capContext(), check = capChecks.find((e) => e.id === "timelock-proposer")!;
    expect(await check.run(context)).toMatchObject({ verdict: "holds", observed: { minDelaySec: 86400, replayedProposers: [capDevSafe], cachedThroughBlock: 26176412 } });
    const logs = vi.mocked(context.chains[1]!.client.getLogs);
    expect(logs).toHaveBeenCalledTimes(35);
    expect(logs).toHaveBeenNthCalledWith(1, expect.objectContaining({ fromBlock: 26176413n, toBlock: 26186412n }));
    expect(logs).toHaveBeenLastCalledWith(expect.objectContaining({ toBlock: 26521648n }));
  });
  it.each([`0x003d3d373d3d3d363d73${capCloneTarget}5af43d82803e903d91602b57fd5bf3`, `0x363d3d373d3d3d363d73${capCloneTarget}5af43d82803e903d91602b57fd5bf2`, `0x613fff5f5260205ff300${capCloneTarget}${"00".repeat(15)}`, `0x363d3d373d3d3d363d73${"0".repeat(40)}5af43d82803e903d91602b57fd5bf3`])("detects a runtime or target change: %s", async (value) => {
    expect((await runCapCheck("fr-vault-runtime", { bytecode: { value } })).verdict).toBe("changed");
  });
  it.each([undefined, "", "0x", "0x0", "0xzz"])("preserves missing or malformed runtime as unavailable: %s", async (value) => {
    await expect(runCapCheck("fr-vault-runtime", { bytecode: { value } })).rejects.toMatchObject({ name: "ScenarioReadUnavailableError", message: expect.stringContaining("Bytecode unavailable") });
  });
});

describe("shared proxy and Safe reads", () => {
  const proxy = "0x0000000000000000000000000000000000000010";
  const implementation = "0x0000000000000000000000000000000000000020";
  const owner = "0x0000000000000000000000000000000000000030";
  const word = (address: string) => `0x${address.slice(2).padStart(64, "0")}`;
  const context = (client: unknown): ScenarioCheckContext => ({
    record, chains: { 56: { client: client as ScenarioReadClient, blockNumber: 123n } }, memo: new Map(),
  });

  it("pins both ERC-1967 slots and rejects a missing admin word", async () => {
    const getStorageAt = vi.fn().mockResolvedValueOnce(word(implementation)).mockResolvedValueOnce(word(owner));
    const read = () => readErc1967Proxy(context({ getStorageAt }), 56, proxy, 123n);
    expect(await read()).toEqual({ implementation, proxyAdmin: owner });
    expect(getStorageAt.mock.calls).toEqual([ERC1967_SLOTS.implementation, ERC1967_SLOTS.admin].map(
      (slot) => [{ address: proxy, slot, blockNumber: 123n }],
    ));
    getStorageAt.mockResolvedValueOnce(word(implementation)).mockResolvedValueOnce(undefined);
    await expect(read()).rejects.toThrow(/Storage word unavailable/);
  });

  it("preserves each Safe owner evidence format and the required signer policy", async () => {
    const owners = [owner];
    const ctx = context({
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === "getOwners") return owners;
        if (functionName === "getThreshold") return 1n;
        if (functionName === "getModulesPaginated") return [[], SAFE_SENTINEL];
        throw new Error(`Unexpected read ${functionName}`);
      },
      getStorageAt: async ({ slot }: { slot: string }) => slot === SAFE_SLOTS.singleton ? word(implementation) : word("0x"),
      getBytecode: async ({ address }: { address: string }) => address === owner ? undefined : "0x6000",
    });
    const args = [ctx, 56, proxy, 123n, keccak256] as const;
    expect((await readSafeWithOwnerCodeBytes(...args)).owners).toEqual([{ address: owner, codeBytes: 0 }]);
    expect((await readSafeWithOwnerCodeHashes(...args)).owners).toEqual([{ address: owner, codeHash: null }]);
    owners.length = 0;
    await expect(readSafeWithOwnerCodeBytes(...args, { requireOwners: true })).rejects.toThrow(/empty signer roster/);
    await expect(readSafeWithOwnerCodeHashes(...args, { requireOwners: true })).rejects.toThrow(/empty signer roster/);
    expect((await readSafeWithOwnerCodeHashes(...args)).owners).toEqual([]);
  });
});

describe("PYUSD and USD1 bytecode fail-closed checks", () => {
  const addr = "0x0000000000000000000000000000000000000001";
  const addrWord = `0x${"0".repeat(24)}${"0".repeat(39)}1`;
  const usd1Check = FAILURE_SCENARIO_CHECKS["usd1-world-liberty-financial"]!.checks.find((c) => c.id === "single-key-minter")!;
  const pyusdCheck = FAILURE_SCENARIO_CHECKS["pyusd-paypal"]!.checks.find((c) => c.id === "upgrade-admin-codeless")!;

  it.each([null, "", "0x1", "0xzz"])("rejects malformed or null bytecode (%s) instead of treating it as EOA", async (badCode) => {
    const usd1Client = {
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => functionName === "owner" ? addr : [addr]),
      getBytecode: vi.fn(async () => badCode),
    } as unknown as ScenarioReadClient;
    await expect(usd1Check.run({ record: records["usd1-world-liberty-financial"]!, chains: { 1: { client: usd1Client, blockNumber: 1n } }, memo: new Map() }))
      .rejects.toThrow(/Malformed or missing bytecode/);

    const pyusdClient = {
      getStorageAt: vi.fn(async () => addrWord),
      readContract: vi.fn(async () => addr),
      getBytecode: vi.fn(async ({ address }: { address: string }) => address.toLowerCase() === addr ? badCode : "0x6000"),
      call: vi.fn(async () => ({ data: "0x" })),
    } as unknown as ScenarioReadClient;
    await expect(pyusdCheck.run({ record: records["pyusd-paypal"]!, chains: { 1: { client: pyusdClient, blockNumber: 1n } }, memo: new Map() }))
      .rejects.toThrow(/Malformed or missing bytecode/);
  });

  it.each([undefined, "0x"])("treats explicit empty bytecode (%s) as EOA in USD1 minter check", async (emptyCode) => {
    const usd1Client = {
      readContract: vi.fn(async ({ functionName }: { functionName: string }) => functionName === "owner" ? addr : [addr]),
      getBytecode: vi.fn(async () => emptyCode),
    } as unknown as ScenarioReadClient;
    expect((await usd1Check.run({ record: records["usd1-world-liberty-financial"]!, chains: { 1: { client: usd1Client, blockNumber: 1n } }, memo: new Map() })).verdict)
      .toBe("holds");
  });
});

describe("Sky shared collateral book parser", () => {
  const b32 = (s: string) => `0x${Buffer.from(s).toString("hex").padEnd(64, "0")}` as `0x${string}`;
  const cases = [
    { id: "dai-makerdao", totalBn: 8_915_000_000n, shares: { "LITE-PSM-USDC-A": 487n, "ALLOCATOR-SPARK-A": 246n, "ALLOCATOR-BLOOM-A": 168n, "ALLOCATOR-OBEX-A": 25n, "ALLOCATOR-GROVE-A": 15n } },
    { id: "usds-sky", totalBn: 7_587_000_000n, shares: { "LITE-PSM-USDC-A": 373n, "ALLOCATOR-SPARK-A": 342n, "ALLOCATOR-BLOOM-A": 159n, "ALLOCATOR-GROVE-A": 17n } },
    { id: "susds-sky", totalBn: 8_915_000_000n, shares: { "LITE-PSM-USDC-A": 487n, "ALLOCATOR-SPARK-A": 246n, "ALLOCATOR-BLOOM-A": 168n, "ALLOCATOR-OBEX-A": 25n, "ALLOCATOR-GROVE-A": 15n } },
  ] as const;

  it.each(cases)("parses LitePSM USDC and every configured debt share for checked-in $id", async ({ id, totalBn, shares }) => {
    const rec = records[id]!;
    const vat = scenarioSourceAddress(rec, "vat");
    const usds = scenarioSourceAddress(rec, "usds");
    const ils = scenarioSourceAddress(rec, "ils");
    const chainlog = scenarioSourceAddress(rec, "chainlog");
    const vault = "0x0000000000000000000000000000000000000101" as `0x${string}`;
    const buffer = "0x0000000000000000000000000000000000000102" as `0x${string}`;
    const entries = Object.entries(shares);
    const totalWad = totalBn * 10n ** 18n;
    const ilkList: `0x${string}`[] = [
      ...entries.map(([k]) => b32(k)),
      ...Array.from({ length: 32 - entries.length }, (_, i) => b32(`OTHER-${i}`)),
    ];
    const runWithPsmDelta = async (psmDeltaTenths: bigint) => {
      const debtByIlk = new Map<string, bigint>();
      let assigned = 0n;
      for (const [k, tenths] of entries) {
        const adj = k === "LITE-PSM-USDC-A" ? tenths + psmDeltaTenths : tenths;
        const wad = (totalWad * adj) / 1_000n;
        debtByIlk.set(b32(k), wad);
        assigned += wad;
      }
      debtByIlk.set(b32("OTHER-0"), totalWad - assigned);
      const client = {
        readContract: vi.fn(async ({ address, functionName, args }: { address: string; functionName: string; args?: readonly unknown[] }) => {
          const a = address.toLowerCase();
          if (a === ils.toLowerCase() && functionName === "list") return ilkList;
          if (a === chainlog.toLowerCase() && functionName === "list") return [b32("ALLOCATOR_SPARK_VAULT"), b32("ALLOCATOR_SPARK_BUFFER")];
          if (a === chainlog.toLowerCase() && functionName === "getAddress") return args?.[0] === b32("ALLOCATOR_SPARK_VAULT") ? vault : buffer;
          if (a === vat.toLowerCase() && functionName === "ilks") return [debtByIlk.get(String(args?.[0])) ?? 0n, 10n ** 27n, 0n, 0n, 0n];
          if (a === vat.toLowerCase() && functionName === "urns") return [0n, 0n];
          if (a === vault.toLowerCase() && functionName === "vat") return vat;
          if (a === vault.toLowerCase() && functionName === "ilk") return b32("ALLOCATOR-SPARK-A");
          if (a === vault.toLowerCase() && functionName === "buffer") return buffer;
          if (a === vault.toLowerCase() && functionName === "usds") return usds;
          if (a === usds.toLowerCase() && functionName === "balanceOf") return 0n;
          throw new Error(`Unexpected Sky read ${address}.${functionName}`);
        }),
      } as unknown as ScenarioReadClient;
      const check = FAILURE_SCENARIO_CHECKS[id]!.checks.find((c) => c.id === "shared-book-positions")!;
      return check.run({ record: rec, chains: { 1: { client, blockNumber: 26_600_000n } }, memo: new Map() });
    };
    expect((await runWithPsmDelta(0n)).verdict).toBe("holds");
    expect((await runWithPsmDelta(10n)).verdict).toBe("changed");
  });
});

const reviewedBaselines = readScenarioDocumentBaselines();
const eurcWatches = Object.entries(reviewedBaselines["eurc-circle"]!);
const hashOf = (label: string) => createHash("sha256").update(label).digest("hex");
const refetch = (overrides: Record<string, string | null> = {}) => eurcWatches.map(([checkId, documents]) => ({
  checkId,
  fetched: documents.map((entry): ScenarioDocument => {
    if (!Object.hasOwn(overrides, entry.sourceId)) return { ...entry, fetchedAt: "2026-12-20T00:00:00.000Z" };
    const contentHash = overrides[entry.sourceId];
    return contentHash === null
      ? { sourceId: entry.sourceId, url: entry.url, publisher: entry.publisher, fetchedAt: "2026-12-20T00:00:00.000Z", unavailableReason: "HTTP 503" }
      : { ...entry, fetchedAt: "2026-12-20T00:00:00.000Z", normalizedText: `revised ${entry.sourceId}`, fingerprint: { ...entry.fingerprint!, contentHash } };
  }),
}));

describe("explicit document baseline refresh", () => {
  const select = (expected: Record<string, string>) => ({ sourceIds: new Set(Object.keys(expected)), expected: new Map(Object.entries(expected)) });

  it("records only the selected EURC source and leaves the other baseline entries byte-identical", () => {
    expect(eurcWatches.flatMap(([, documents]) => documents)).toHaveLength(12);
    const reviewed = hashOf("eea-terms v2");
    // Two documents changed upstream; the maintainer reviewed only eea-terms.
    const plan = planDocumentRefresh(reviewedBaselines, "eurc-circle", refetch({ "eea-terms": reviewed, "mica-whitepaper": hashOf("unreviewed") }), select({ "eea-terms": reviewed }));
    expect(plan.refused).toBe(false);
    expect(plan.rows.map(({ id, sourceId, status }) => `${id}:${sourceId}:${status}`)).toEqual([
      "mica-redemption-terms:eea-terms:recorded", "standing-backstop:eea-terms:recorded",
    ]);
    const before = eurcWatches.flatMap(([checkId, documents]) => documents.map((entry) => ({ checkId, entry })));
    const after = Object.entries(plan.baselines["eurc-circle"]!).flatMap(([checkId, documents]) => documents.map((entry) => ({ checkId, entry })));
    expect(after.map(({ checkId, entry }) => `${checkId}:${entry.sourceId}`)).toEqual(before.map(({ checkId, entry }) => `${checkId}:${entry.sourceId}`));
    after.forEach(({ entry }, index) => {
      if (entry.sourceId === "eea-terms") expect(entry.fingerprint?.contentHash).toBe(reviewed);
      else expect(entry).toBe(before[index]!.entry);
    });
    expect(after.find(({ entry }) => entry.sourceId === "mica-whitepaper")!.entry.fingerprint?.contentHash).not.toBe(hashOf("unreviewed"));
    for (const coin of Object.keys(reviewedBaselines).filter((id) => id !== "eurc-circle")) expect(plan.baselines[coin]).toBe(reviewedBaselines[coin]);
  });

  it("refuses the whole refresh when a selected document changed again or is unavailable", () => {
    for (const fetched of [hashOf("eea-terms v3"), null]) {
      const plan = planDocumentRefresh(reviewedBaselines, "eurc-circle", refetch({ "eea-terms": fetched, "reserve-disclosures": hashOf("ok") }), select({
        "eea-terms": hashOf("eea-terms v2"), "reserve-disclosures": hashOf("ok"),
      }));
      expect(plan.refused).toBe(true);
      expect(plan.baselines).toBe(reviewedBaselines);
      expect(plan.rows.filter((row) => row.status === "refused").map((row) => row.sourceId)).toEqual(["eea-terms", "eea-terms"]);
      expect(plan.rows.find((row) => row.status === "refused")?.reason).toMatch(fetched ? /changed after review/ : /unavailable/i);
    }
  });

  it.each<[string, Parameters<typeof parseDocumentRefreshSelection>[0], RegExp]>([
    ["selection without refresh", { refresh: false, coin: "eurc-circle", sourceIds: "eea-terms", expectFingerprints: [] }, /require --refresh-documents/],
    ["refresh without a coin", { refresh: true, coin: undefined, sourceIds: "eea-terms", expectFingerprints: [] }, /requires --coin/],
    ["refresh of every source", { refresh: true, coin: "eurc-circle", sourceIds: undefined, expectFingerprints: [] }, /requires --source-id/],
    ["an unwatched source", { refresh: true, coin: "eurc-circle", sourceIds: "terms", expectFingerprints: [`terms=${"a".repeat(64)}`] }, /not a watched document source/],
    ["a selected source without its fingerprint", { refresh: true, coin: "eurc-circle", sourceIds: "eea-terms,mica-whitepaper", expectFingerprints: [`eea-terms=${"a".repeat(64)}`] }, /missing mica-whitepaper/],
    ["a fingerprint for an unselected source", { refresh: true, coin: "eurc-circle", sourceIds: "eea-terms", expectFingerprints: [`eea-terms=${"a".repeat(64)}`, `mica-whitepaper=${"b".repeat(64)}`] }, /not listed in --source-id/],
    ["a malformed fingerprint", { refresh: true, coin: "eurc-circle", sourceIds: "eea-terms", expectFingerprints: ["eea-terms=ABC"] }, /64 lowercase hex/],
  ])("rejects %s as a usage error", (_name, options, message) => {
    const watched = new Set(eurcWatches.flatMap(([, documents]) => documents.map((entry) => entry.sourceId)));
    expect(() => parseDocumentRefreshSelection(options, watched)).toThrow(expect.objectContaining({ exitCode: 2, message: expect.stringMatching(message) }));
  });

  it("round-trips deduplicated scenario document baselines losslessly and fails closed on corruption", () => {
    const raw = readFileSync("shared/data/failure-scenario-documents.json", "utf8");
    const parsed = JSON.parse(raw) as { texts: Record<string, string>; baselines: ScenarioDocumentBaselines };
    const textKeys = Object.keys(parsed.texts);
    expect(textKeys).toEqual([...textKeys].sort());
    const docs = Object.values(reviewedBaselines).flatMap((checks) => Object.values(checks).flat());
    expect(docs.length).toBeGreaterThan(0);
    const expectedTextKeys = [...new Set(docs.map((entry) => entry.fingerprint?.contentHash).filter((hash): hash is string => Boolean(hash)))].sort();
    expect(textKeys).toEqual(expectedTextKeys);
    for (const entry of docs) {
      expect(entry.normalizedText).toBeTypeOf("string");
      expect(createHash("sha256").update(entry.normalizedText!, "utf8").digest("hex")).toBe(entry.fingerprint?.contentHash);
    }
    expect(serializeScenarioDocumentBaselines(reviewedBaselines)).toBe(raw);

    const dir = mkdtempSync(join(tmpdir(), "scenario-docs-roundtrip-"));
    try {
      const roundTripPath = join(dir, "docs.json");
      writeFileSync(roundTripPath, serializeScenarioDocumentBaselines(reviewedBaselines));
      expect(readScenarioDocumentBaselines(roundTripPath)).toEqual(reviewedBaselines);

      const danglingPath = join(dir, "dangling.json");
      writeFileSync(danglingPath, JSON.stringify({ texts: {}, baselines: parsed.baselines }));
      expect(() => readScenarioDocumentBaselines(danglingPath)).toThrow(/Missing deduplicated text/);

      // Tampered text under an existing contentHash must fail closed on read.
      const tamperedHash = textKeys[0]!;
      const tamperedPath = join(dir, "tampered.json");
      writeFileSync(tamperedPath, JSON.stringify({
        texts: { ...parsed.texts, [tamperedHash]: `${parsed.texts[tamperedHash]!} tampered` },
        baselines: parsed.baselines,
      }));
      expect(() => readScenarioDocumentBaselines(tamperedPath)).toThrow(/Text hash mismatch/);

      // Orphan/unreferenced text key must fail closed on read.
      const orphanText = "unreferenced orphan document text";
      const orphanHash = createHash("sha256").update(orphanText, "utf8").digest("hex");
      const orphanPath = join(dir, "orphan.json");
      writeFileSync(orphanPath, JSON.stringify({
        texts: { ...parsed.texts, [orphanHash]: orphanText },
        baselines: parsed.baselines,
      }));
      expect(() => readScenarioDocumentBaselines(orphanPath)).toThrow(/Orphan deduplicated text/);

      // Inline normalizedText on disk must be rejected instead of bypassing `texts`.
      const inlineBaselines = structuredClone(parsed.baselines);
      const firstCoin = Object.keys(inlineBaselines)[0]!;
      const firstCheck = Object.keys(inlineBaselines[firstCoin]!)[0]!;
      const firstDoc = inlineBaselines[firstCoin]![firstCheck]![0]!;
      firstDoc.normalizedText = parsed.texts[firstDoc.fingerprint!.contentHash]!;
      const inlinePath = join(dir, "inline.json");
      writeFileSync(inlinePath, JSON.stringify({ texts: parsed.texts, baselines: inlineBaselines }));
      expect(() => readScenarioDocumentBaselines(inlinePath)).toThrow(/Inline normalizedText is not allowed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Tampered text under an old hash must fail closed on serialize.
    const mismatchedHash = "a".repeat(64);
    const mismatchedDoc = document(html("one"), { contentHash: mismatchedHash });
    expect(() => serializeScenarioDocumentBaselines({
      coinA: { check1: [{ ...mismatchedDoc, normalizedText: "tampered text" }] },
    })).toThrow(/Content hash mismatch/);

    // Fingerprinted entry without normalizedText must fail closed on serialize.
    const { normalizedText: _dropped, ...withoutText } = document(html("two"));
    expect(() => serializeScenarioDocumentBaselines({
      coinA: { check1: [withoutText] },
    })).toThrow(/Missing normalizedText/);
  });
});

describe("scenario approval brief and hash-bound recording", () => {
  const eurc = records["eurc-circle"]!;
  const eurcDraft = { ...eurc, review: { status: "draft" as const } };
  const sourceFile = readFileSync("data/failure-scenarios.json", "utf8");
  const hash = computeFailureScenarioContentHash(eurc);

  it("lists the primary sources to check on a first approval and names the exact fingerprint", () => {
    const brief = buildScenarioBrief(eurcDraft, { unavailableReason: "never approved" });
    expect(brief).toMatchObject({ reviewState: "draft", contentSha256: hash, changes: null, recommendation: { decision: "approve-if-confirmed" } });
    const card = renderScenarioBrief(brief);
    expect(card).toContain(`Primary sources to check (${eurc.sources.length})`);
    expect(card).toContain(`--record-approval --coin eurc-circle --approved-by "<maintainer>" --content-sha256 ${hash} --approval-url "<github-permalink>"`);
  });

  it("reports changed primary sources and conditions against the last approved version", () => {
    const previous = { ...eurc, sources: eurc.sources.map((source, index) => index === 0 ? { ...source, url: "https://example.com/old" as const } : source) };
    const revised = { ...eurc, falsifiers: eurc.falsifiers.map((falsifier, index) => index === 0 ? { ...falsifier, status: "met" as const } : falsifier) };
    const brief = buildScenarioBrief(revised, { scenario: previous, commit: "c".repeat(40), reviewedBy: "Maintainer", reviewedAt: "2026-12-01T00:00:00.000Z" });
    expect(brief.changes?.sources).toEqual([{ kind: "changed", key: eurc.sources[0]!.id, label: eurc.sources[0]!.label, fields: ["url"] }]);
    expect(brief.changes?.falsifiers).toEqual([{ kind: "changed", key: eurc.falsifiers[0]!.id, label: eurc.falsifiers[0]!.condition, fields: ["status"] }]);
    expect(brief.recommendation.decision).toBe("do-not-approve");
  });

  it("reports reordered branch steps and sources even when every keyed value matches", () => {
    const scenario = records["usds-sky"]!;
    const baseline = { scenario, commit: "abc", reviewedBy: "Owner", reviewedAt: "2026-12-01" };
    const revised = structuredClone(scenario);
    revised.branchPoint!.branches[0]!.stages.reverse();
    expect(renderScenarioBrief(buildScenarioBrief(revised, baseline))).toContain("stage order");
    expect(renderScenarioBrief(buildScenarioBrief({ ...scenario, sources: [...scenario.sources].reverse() }, baseline)))
      .toContain("sources structure or ordering");
  });

  it("finds the approved baseline in history and skips unapproved or mismatched revisions", () => {
    const approved = JSON.stringify({ "eurc-circle": { ...eurc, review: { status: "approved", reviewedBy: "Maintainer", reviewedAt: "2026-12-01T00:00:00.000Z", contentSha256: hash } } });
    const tampered = JSON.stringify({ "eurc-circle": { ...eurc, review: { status: "approved", reviewedBy: "Maintainer", reviewedAt: "2026-12-01T00:00:00.000Z", contentSha256: "f".repeat(64) } } });
    const draft = JSON.stringify({ "eurc-circle": eurcDraft });
    const revisions: Record<string, string> = { new: draft, mid: tampered, old: approved };
    expect(findApprovedBaseline("eurc-circle", undefined, (commit) => revisions[commit]!, ["new", "mid", "old"])).toMatchObject({ commit: "old", reviewedBy: "Maintainer" });
    expect(findApprovedBaseline("eurc-circle", "e".repeat(64), (commit) => revisions[commit]!, ["new", "mid", "old"])).toHaveProperty("unavailableReason");
  });

  it("records only an approval whose fingerprint matches the current content", () => {
    expect(() => recordScenarioApproval(sourceFile, { coinId: "eurc-circle", approvedBy: "Maintainer", contentSha256: "a".repeat(64), now: new Date("2026-12-20T00:00:00Z") }))
      .toThrow(/contentSha256 mismatch.*No file changed/);
    const { next, scenario } = recordScenarioApproval(sourceFile, { coinId: "eurc-circle", approvedBy: "Maintainer", contentSha256: hash, now: new Date("2026-12-20T00:00:00Z") });
    expect(scenario.review).toEqual({ status: "approved", reviewedBy: "Maintainer", reviewedAt: "2026-12-20T00:00:00.000Z", contentSha256: hash });
    const written = FailureScenariosByIdSchema.parse(JSON.parse(next));
    expect(computeFailureScenarioContentHash(written["eurc-circle"]!)).toBe(hash);
    expect(Object.keys(written)).toEqual(Object.keys(records));
    for (const coin of Object.keys(records).filter((id) => id !== "eurc-circle")) expect(written[coin]).toEqual(records[coin]);
  });

  it("validates GitHub issue, pull request, and comment permalink approval URLs", () => {
    const valid = [
      "https://github.com/TokenBrice/pharos-watch/issues/2815",
      "https://github.com/TokenBrice/pharos-watch/issues/2815#issuecomment-8133118263",
      "https://github.com/TokenBrice/pharos-watch/pull/2857",
      "https://github.com/TokenBrice/pharos-watch/pull/2857#pullrequestreview-123456",
      "https://github.com/TokenBrice/pharos-watch/pull/2857#discussion_r987654",
    ];
    for (const url of valid) {
      expect(assertApprovalUrl(url)).toBe(url);
      const { scenario } = recordScenarioApproval(sourceFile, {
        coinId: "eurc-circle", approvedBy: "Maintainer", contentSha256: hash, now: new Date("2026-12-20T00:00:00Z"), approvalUrl: url,
      });
      expect(scenario.review).toMatchObject({ status: "approved", approvalUrl: url, contentSha256: hash });
    }
    for (const invalid of [
      "http://github.com/TokenBrice/pharos-watch/issues/2815",
      "https://example.com/TokenBrice/pharos-watch/issues/2815",
      "https://github.com/other-owner/pharos-watch/issues/2815",
      "https://user:pass@github.com/TokenBrice/pharos-watch/issues/2815",
      "https://github.com:8443/TokenBrice/pharos-watch/issues/2815",
      "https://github.com/TokenBrice/pharos-watch/blob/main/README.md",
      "https://github.com/TokenBrice/pharos-watch/issues/0",
      "https://github.com/TokenBrice/pharos-watch/issues/2815?tab=readme",
      "https://github.com/TokenBrice/pharos-watch/issues/2815#other",
      "DEC-20261220-1",
    ]) {
      expect(() => assertApprovalUrl(invalid)).toThrow(/GitHub issue, pull request, or comment permalink URL/);
      expect(() => recordScenarioApproval(sourceFile, {
        coinId: "eurc-circle", approvedBy: "Maintainer", contentSha256: hash, now: new Date("2026-12-20T00:00:00Z"), approvalUrl: invalid,
      })).toThrow(/GitHub issue, pull request, or comment permalink URL/);
    }
  });
});
