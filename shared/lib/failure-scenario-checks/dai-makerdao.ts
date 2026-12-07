import { encodeFunctionData, formatUnits, hexToString, keccak256, parseAbi, parseAbiItem } from "viem";
import type { Address, Hex } from "viem";
import {
  memoizeRead,
  requireScenarioChain,
  scenarioSourceAddress,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckValue,
  type ScenarioCheckVerdict,
} from "./context";

const ABI = parseAbi([
  "function hat() view returns (address)",
  "function approvals(address candidate) view returns (uint256)",
  "function delay() view returns (uint256)",
  "function owner() view returns (address)",
  "function authority() view returns (address)",
  "function proxy() view returns (address)",
  "function min() view returns (uint256)",
  "function Sum() view returns (uint256)",
  "function gem() view returns (address)",
  "function end() view returns (address)",
  "function live() view returns (uint256)",
  "function wards(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function dai(address account) view returns (uint256)",
  "function sin(address account) view returns (uint256)",
  "function pocket() view returns (address)",
  "function vat() view returns (address)",
  "function dai() view returns (address)",
  "function daiJoin() view returns (address)",
  "function usds() view returns (address)",
  "function tin() view returns (uint256)",
  "function tout() view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function paused() view returns (bool)",
  "function isBlacklisted(address account) view returns (bool)",
  "function list() view returns (bytes32[])",
  "function getAddress(bytes32 key) view returns (address)",
  "function ilks(bytes32 ilk) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)",
  "function urns(bytes32 ilk, address urn) view returns (uint256 ink, uint256 art)",
  "function ilk() view returns (bytes32)",
  "function buffer() view returns (address)",
  "function suck(address u, address v, uint256 rad)",
  "function mint(address usr, uint256 wad)",
]);

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
const ZERO = "0x0000000000000000000000000000000000000000";
const ZERO_WORD = "0x0000000000000000000000000000000000000000000000000000000000000000";

const PSM_WARD_EVENTS = [
  parseAbiItem("event Rely(address indexed usr)"),
  parseAbiItem("event Deny(address indexed usr)"),
] as const;

interface EsmState {
  min: bigint;
  staked: bigint;
  upperBound: bigint;
  gem: `0x${string}`;
  end: `0x${string}`;
  live: bigint;
  endLive: bigint;
  endWard: bigint;
}

interface VowBalances {
  credit: bigint;
  debt: bigint;
  net: bigint;
}

interface BookState {
  ilks: `0x${string}`[];
  positions: { key: string; vault: string; ilk: string; buffer: string; inkWad: string; debtRad: string; bufferUsdsWad: string }[];
  debts: { ilk: string; debtRad: bigint; lineRad: bigint }[];
}

function baseline(context: ScenarioCheckContext, id: string): bigint {
  const block = context.record.falsifiers.find((entry) => entry.id === id)?.checkedAtBlock;
  if (block == null) throw new Error(`No recorded baseline block for ${id}`);
  return BigInt(block);
}

function condition(context: ScenarioCheckContext, id: string): string {
  const text = context.record.falsifiers.find((entry) => entry.id === id)?.condition;
  if (!text) throw new Error(`No recorded condition for ${id}`);
  return text;
}

function sourcePin(context: ScenarioCheckContext, sourceId: string): bigint {
  const block = context.record.sources.find((entry) => entry.id === sourceId)?.block;
  if (block == null) throw new Error(`No recorded source block for ${sourceId}`);
  return BigInt(block);
}

function decimalPlaces(value: string): number {
  const dot = value.indexOf(".");
  return dot >= 0 ? value.length - dot - 1 : 0;
}

function name(key: `0x${string}`): string {
  return hexToString(key, { size: 32 }).replace(/\u0000+$/, "");
}

function isExecutionRevert(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { name?: string; code?: number; details?: string; cause?: unknown };
    if (entry.name === "ExecutionRevertedError" || entry.code === 3 || /execution reverted/i.test(entry.details ?? "")) return true;
    current = entry.cause;
  }
  return false;
}

/** Deterministic revert is an observation; any transport/RPC error stays unavailable. */
async function simulate(
  context: ScenarioCheckContext,
  account: Address,
  to: Address,
  data: Hex,
  blockNumber: bigint,
): Promise<"call succeeded" | "execution reverted"> {
  const { client } = requireScenarioChain(context);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

async function code(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<`0x${string}`> {
  const { client } = requireScenarioChain(context);
  const bytecode = await client.getBytecode({ address: scenarioSourceAddress(context.record, sourceId), blockNumber });
  if (!bytecode || bytecode === "0x") throw new Error(`No runtime bytecode for ${sourceId} at ${blockNumber}`);
  return keccak256(bytecode);
}

function allocatorAddresses(context: ScenarioCheckContext, blockNumber: bigint): Promise<Record<string, `0x${string}`>> {
  const chain = requireScenarioChain(context);
  return memoizeRead(context, `dai-allocator-addresses:1:${blockNumber}`, async () => {
    const { client } = chain;
    const chainlog = scenarioSourceAddress(context.record, "chainlog");
    const keys = (await client.readContract({ address: chainlog, abi: ABI, functionName: "list", blockNumber }))
      .filter((key) => /^ALLOCATOR_.*_(VAULT|BUFFER)$/.test(name(key))).sort();
    if (keys.length === 0) throw new Error("Chainlog contains no allocator vaults or buffers");
    const allocators: Record<string, `0x${string}`> = {};
    for (const key of keys) {
      allocators[name(key)] = (await client.readContract({ address: chainlog, abi: ABI, functionName: "getAddress", args: [key], blockNumber })).toLowerCase() as `0x${string}`;
    }
    return allocators;
  });
}

async function book(context: ScenarioCheckContext, blockNumber: bigint): Promise<BookState> {
  const { client } = requireScenarioChain(context);
  const registry = scenarioSourceAddress(context.record, "ils");
  const ilks = [...await client.readContract({ address: registry, abi: ABI, functionName: "list", blockNumber })].sort();
  if (new Set(ilks).size !== ilks.length || ilks.length === 0) throw new Error("Ilk registry enumeration is empty or contains duplicates");
  const allocators = await allocatorAddresses(context, blockNumber);
  const vat = scenarioSourceAddress(context.record, "vat");
  const debts: BookState["debts"] = [];
  for (const ilk of ilks) {
    try {
      const [art, rate, , line] = await client.readContract({ address: vat, abi: ABI, functionName: "ilks", args: [ilk], blockNumber });
      debts.push({ ilk: name(ilk), debtRad: art * rate, lineRad: line });
    } catch (error) {
      throw new Error(`Cannot measure registered ilk ${name(ilk)}: Vat.ilks at block ${blockNumber} needs a working historical eth_call provider. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const positions: BookState["positions"] = [];
  for (const [key, address] of Object.entries(allocators)) {
    if (!key.endsWith("_VAULT")) continue;
    try {
      const allocatorVat = await client.readContract({ address, abi: ABI, functionName: "vat", blockNumber });
      if (allocatorVat.toLowerCase() !== vat.toLowerCase()) throw new Error(`Allocator Vat ${allocatorVat} differs from the recorded shared-book Vat ${vat}`);
      const ilk = await client.readContract({ address, abi: ABI, functionName: "ilk", blockNumber });
      const buffer = await client.readContract({ address, abi: ABI, functionName: "buffer", blockNumber });
      const [ink, art] = await client.readContract({ address: vat, abi: ABI, functionName: "urns", args: [ilk, address], blockNumber });
      const [, rate] = await client.readContract({ address: vat, abi: ABI, functionName: "ilks", args: [ilk], blockNumber });
      const usds = await client.readContract({ address, abi: ABI, functionName: "usds", blockNumber });
      if (usds.toLowerCase() !== scenarioSourceAddress(context.record, "usds").toLowerCase()) throw new Error(`Allocator buffer token ${usds} differs from the recorded USDS`);
      const bufferUsds = await client.readContract({ address: usds, abi: ABI, functionName: "balanceOf", args: [buffer], blockNumber });
      positions.push({ key, vault: address, ilk: name(ilk), buffer: buffer.toLowerCase(), inkWad: ink.toString(), debtRad: (art * rate).toString(), bufferUsdsWad: bufferUsds.toString() });
    } catch (error) {
      throw new Error(`Cannot measure ${key} (${address}) at block ${blockNumber}: need vault ilk/buffer/usds getters, Vat urn debt and buffer balance before reporting allocator figures. ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { ilks, positions, debts };
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "dai-mint-route",
    label: "Chief-to-PauseProxy route retains unbacked Vat.suck and DaiJoin mint authority",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const chief = scenarioSourceAddress(context.record, "chief");
      const pause = scenarioSourceAddress(context.record, "pause");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const vat = scenarioSourceAddress(context.record, "vat");
      const vow = scenarioSourceAddress(context.record, "vow");
      const daiJoin = scenarioSourceAddress(context.record, "dai-join");
      const dai = scenarioSourceAddress(context.record, "dai");
      const recorded = {
        chiefLive: "1",
        pauseAuthority: chief.toLowerCase(),
        pauseProxy: proxy.toLowerCase(),
        proxyOwner: pause.toLowerCase(),
        vatLive: "1",
        vatWardProxy: "1",
        daiJoinLive: "1",
        daiJoinVat: vat.toLowerCase(),
        daiJoinDai: dai.toLowerCase(),
        daiWardJoin: "1",
        vatSuckProbe: "call succeeded",
        daiMintFromJoinProbe: "call succeeded",
      };
      const suckData = encodeFunctionData({ abi: ABI, functionName: "suck", args: [vow, proxy, 10n ** 45n] });
      const mintData = encodeFunctionData({ abi: ABI, functionName: "mint", args: [proxy, 10n ** 18n] });
      const observed = {
        chiefLive: (await client.readContract({ address: chief, abi: ABI, functionName: "live", blockNumber })).toString(),
        pauseAuthority: (await client.readContract({ address: pause, abi: ABI, functionName: "authority", blockNumber })).toLowerCase(),
        pauseProxy: (await client.readContract({ address: pause, abi: ABI, functionName: "proxy", blockNumber })).toLowerCase(),
        proxyOwner: (await client.readContract({ address: proxy, abi: ABI, functionName: "owner", blockNumber })).toLowerCase(),
        vatLive: (await client.readContract({ address: vat, abi: ABI, functionName: "live", blockNumber })).toString(),
        vatWardProxy: (await client.readContract({ address: vat, abi: ABI, functionName: "wards", args: [proxy], blockNumber })).toString(),
        daiJoinLive: (await client.readContract({ address: daiJoin, abi: ABI, functionName: "live", blockNumber })).toString(),
        daiJoinVat: (await client.readContract({ address: daiJoin, abi: ABI, functionName: "vat", blockNumber })).toLowerCase(),
        daiJoinDai: (await client.readContract({ address: daiJoin, abi: ABI, functionName: "dai", blockNumber })).toLowerCase(),
        daiWardJoin: (await client.readContract({ address: dai, abi: ABI, functionName: "wards", args: [daiJoin], blockNumber })).toString(),
        vatSuckProbe: await simulate(context, proxy, vat, suckData, blockNumber),
        daiMintFromJoinProbe: await simulate(context, daiJoin, dai, mintData, blockNumber),
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Tests whether the live Chief still authorizes DSPause and PauseProxy to call Vat.suck and mint DAI via live DaiJoin. Routine hat rotations preserve this route.",
      };
    },
  },
  {
    id: "litepsm-halt-authority",
    label: "The live Chief hat can still halt the LitePSM immediately",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const chief = scenarioSourceAddress(context.record, "chief");
      const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const recorded = { chiefLive: "1", authority: chief.toLowerCase(), momWard: "1" };
      const observed = {
        chiefLive: (await client.readContract({ address: chief, abi: ABI, functionName: "live", blockNumber })).toString(),
        authority: (await client.readContract({ address: mom, abi: ABI, functionName: "authority", blockNumber })).toLowerCase(),
        momWard: (await client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [mom], blockNumber })).toString(),
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "The Mom must delegate authorization to the live Chief and retain its LitePSM ward. Routine hat rotations preserve this route.",
      };
    },
  },
  {
    id: "pause-delay",
    label: "DSPause retains the reviewed 48-hour delay",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const seconds = condition(context, "pause-delay").match(/differs from ([\d,]+) seconds/)?.[1];
      if (!seconds) throw new Error("No exact recorded pause delay");
      const reviewed = BigInt(seconds.replaceAll(",", ""));
      const recorded = { delaySeconds: reviewed.toString() };
      const actual = await client.readContract({ address: scenarioSourceAddress(context.record, "pause"), abi: ABI, functionName: "delay", blockNumber });
      return {
        verdict: actual === reviewed ? "holds" : "changed",
        recorded,
        observed: { delaySeconds: actual.toString() },
        reason: "Any delay change outdates the stated notice and reopening window without closing either path. The timing code has a separate runtime check.",
      };
    },
  },
  {
    id: "governance-runtime",
    label: "Chief, DSPause and PauseProxy retain their reviewed runtimes",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const read = (block: bigint) => Promise.all(["chief", "pause", "pause-proxy"].map(async (id) => ({
        id, codeHash: await code(context, id, block),
      })));
      const recorded = await read(baseline(context, "governance-runtime"));
      const observed = await read(blockNumber);
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Code drift requires source review of the Chief election and the DSPause scheduling, cancellation and execution gates.",
      };
    },
  },
  {
    id: "dai-immutability-and-controls",
    label: "DAI remains non-upgradeable without direct PauseProxy ward authority, and Vat/DaiJoin runtimes match the pin",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "dai-immutability-and-controls");
      const dai = scenarioSourceAddress(context.record, "dai");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const storage = await client.getStorageAt({ address: dai, slot: IMPL_SLOT, blockNumber });
      if (!storage || !/^0x[0-9a-f]{64}$/i.test(storage)) throw new Error("DAI ERC-1967 implementation slot read unavailable or malformed");
      const recorded = {
        erc1967ImplSlot: ZERO_WORD,
        daiWardProxy: "0",
        daiCode: await code(context, "dai", pin),
        daiJoinCode: await code(context, "dai-join", pin),
        vatCode: await code(context, "vat", pin),
      };
      const observed = {
        erc1967ImplSlot: storage.toLowerCase(),
        daiWardProxy: (await client.readContract({ address: dai, abi: ABI, functionName: "wards", args: [proxy], blockNumber })).toString(),
        daiCode: await code(context, "dai", blockNumber),
        daiJoinCode: await code(context, "dai-join", blockNumber),
        vatCode: await code(context, "vat", blockNumber),
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Unchanged non-proxy DAI has no upgrade, pause, freeze, blacklist or allowance-free admin burn surface, and PauseProxy still lacks direct DAI ward status.",
      };
    },
  },
  {
    id: "spell-veto",
    label: "DSPause has no separate owner with cancellation authority",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const address = scenarioSourceAddress(context.record, "pause");
      const observed = (await client.readContract({ address, abi: ABI, functionName: "owner", blockNumber })).toLowerCase();
      return {
        verdict: observed === ZERO ? "holds" : "changed",
        recorded: ZERO,
        observed,
        reason: "An owner could cancel a spell independently of the hat. Review that defence if an owner is named.",
      };
    },
  },
  {
    id: "litepsm-exit-wiring",
    label: "LitePSM exit wiring and emergency-halt code match the reviewed deployment",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const pin = baseline(context, "litepsm-exit-wiring");
      const recorded = {
        gem: scenarioSourceAddress(context.record, "usdc").toLowerCase(),
        dai: scenarioSourceAddress(context.record, "dai").toLowerCase(),
        daiJoin: scenarioSourceAddress(context.record, "dai-join").toLowerCase(),
        vat: scenarioSourceAddress(context.record, "vat").toLowerCase(),
        pocket: (await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber: pin })).toLowerCase(),
        momOwner: proxy.toLowerCase(),
        proxyWard: "1",
        psmCode: await code(context, "lite-psm", pin),
        momCode: await code(context, "lite-psm-mom", pin),
      };
      const observed = {
        gem: (await client.readContract({ address: psm, abi: ABI, functionName: "gem", blockNumber })).toLowerCase(),
        dai: (await client.readContract({ address: psm, abi: ABI, functionName: "dai", blockNumber })).toLowerCase(),
        daiJoin: (await client.readContract({ address: psm, abi: ABI, functionName: "daiJoin", blockNumber })).toLowerCase(),
        vat: (await client.readContract({ address: psm, abi: ABI, functionName: "vat", blockNumber })).toLowerCase(),
        pocket: (await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber })).toLowerCase(),
        momOwner: (await client.readContract({ address: mom, abi: ABI, functionName: "owner", blockNumber })).toLowerCase(),
        proxyWard: (await client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [proxy], blockNumber })).toString(),
        psmCode: await code(context, "lite-psm", blockNumber),
        momCode: await code(context, "lite-psm-mom", blockNumber),
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Drift requires reviewing the direct DAI-to-USDC exit route and which contract can reopen LitePSM.",
      };
    },
  },
  {
    id: "litepsm-wards",
    label: "LitePSM ward roster retains the reviewed halt and reopen roles",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "litepsm-wards");
      if (blockNumber < pin) throw new Error("LitePSM ward roster cannot be verified before its reviewed pin");
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const mom = scenarioSourceAddress(context.record, "lite-psm-mom").toLowerCase() as `0x${string}`;
      const proxy = scenarioSourceAddress(context.record, "pause-proxy").toLowerCase() as `0x${string}`;
      const recorded = [mom, proxy].sort();
      const wards = new Set(recorded);
      for (let fromBlock = pin + 1n; fromBlock <= blockNumber; fromBlock += 5_000n) {
        const toBlock = fromBlock + 4_999n < blockNumber ? fromBlock + 4_999n : blockNumber;
        const logs = await client.getLogs({ address: psm, events: PSM_WARD_EVENTS, fromBlock, toBlock, strict: true });
        for (const log of logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
          if (log.removed) throw new Error("Removed log in pinned LitePSM ward history");
          const ward = log.args.usr.toLowerCase() as `0x${string}`;
          if (log.eventName === "Rely") wards.add(ward);
          else wards.delete(ward);
        }
      }
      const momLive = await client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [mom], blockNumber });
      const proxyLive = await client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [proxy], blockNumber });
      if (momLive !== 1n) wards.delete(mom);
      if (proxyLive !== 1n) wards.delete(proxy);
      const observed = [...wards].sort();
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Replays Rely/Deny events since the reviewed roster and confirms both baseline wards remain active. An added ward could reopen the exit outside the reviewed governance route.",
      };
    },
  },
  {
    id: "allocator-identities",
    label: "Allocator vault and buffer identities against the reviewed pin",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const recorded = await allocatorAddresses(context, baseline(context, "allocator-identities"));
      const observed = await allocatorAddresses(context, blockNumber);
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "New, removed or replaced Chainlog vault/buffer entries require renewed look-through. Ilk roster movement is reported with the shared-book figure.",
      };
    },
  },
  {
    id: "hat-approval-weight",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Approvals to beat" },
    label: "Live SKY approvals needed to outvote the sitting hat",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const chief = scenarioSourceAddress(context.record, "chief");
      const pin = sourcePin(context, "chief");
      const readWeight = async (block: bigint) => {
        const hat = await client.readContract({ address: chief, abi: ABI, functionName: "hat", blockNumber: block });
        const approvals = await client.readContract({ address: chief, abi: ABI, functionName: "approvals", args: [hat], blockNumber: block });
        return { hat: hat.toLowerCase(), approvalsWad: approvals.toString(), approvalsSky: formatUnits(approvals, 18) };
      };
      const previous = await readWeight(pin);
      const current = await readWeight(blockNumber);
      return {
        verdict: current.hat === previous.hat && current.approvalsWad === previous.approvalsWad ? "holds" : "changed",
        recorded: { published: context.record.keyFigures.find((entry) => entry.label === "Approvals to beat")!.value, sourceBlock: pin.toString(), ...previous },
        observed: current,
        reason: "Exact approval-weight movement is informational, even if the rounded published figure is unchanged. Chief.lift requires strictly more than this live weight, not a frozen snapshot or a majority of supply.",
      };
    },
  },
  {
    id: "litepsm-cash-at-par",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "USDC in the LitePSM pocket" },
    label: "LitePSM pocket balance against the published cash figure",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === "USDC in the LitePSM pocket")!.value;
      const match = published.match(/^([\d.]+)bn USDC$/);
      if (!match) throw new Error(`Cannot parse recorded cash figure: ${published}`);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const pocket = await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber });
      const balance = await client.readContract({ address: scenarioSourceAddress(context.record, "usdc"), abi: ABI, functionName: "balanceOf", args: [pocket], blockNumber });
      const precision = decimalPlaces(match[1]);
      const denominator = 10n ** BigInt(15 - precision);
      const rounded = (balance + denominator / 2n) / denominator;
      const recorded = BigInt(match[1].replace(".", ""));
      return {
        verdict: rounded === recorded ? "holds" : "changed",
        recorded: published,
        observed: { pocket: pocket.toLowerCase(), balanceUsdcBaseUnits: balance.toString(), billionUsdc: (Number(balance) / 1e15).toFixed(precision) },
        reason: "Rounded to the precision of the record's key figure; availability restrictions are reported separately.",
      };
    },
  },
  {
    id: "vow-surplus",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Vow cushion at the pin" },
    label: "Vow credit against its recognized debt",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const vat = scenarioSourceAddress(context.record, "vat");
      const vow = scenarioSourceAddress(context.record, "vow");
      const readBalances = async (block: bigint): Promise<VowBalances> => {
        const credit = await client.readContract({ address: vat, abi: ABI, functionName: "dai", args: [vow], blockNumber: block });
        const debt = await client.readContract({ address: vat, abi: ABI, functionName: "sin", args: [vow], blockNumber: block });
        return { credit, debt, net: credit - debt };
      };
      const previous = await readBalances(sourcePin(context, "vow"));
      const current = await readBalances(blockNumber);
      const values = (state: VowBalances) => ({ creditRad: state.credit.toString(), recognizedDebtRad: state.debt.toString(), netRad: state.net.toString() });
      return {
        verdict: current.net === previous.net ? "holds" : "changed",
        recorded: values(previous),
        observed: values(current),
        reason: "Net DAI credit is informational. Vat.sin already includes queued Vow.Sin debt.",
      };
    },
  },
  {
    id: "dai-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "DAI holders" },
    label: "Ethereum DAI and USDS contract supply against the published holder exposure",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const published = context.record.exposure.find((entry) => entry.label === "DAI holders")!.detail;
      const daiMatch = published.match(/([\d.]+)bn DAI/);
      const usdsMatch = published.match(/([\d.]+)bn USDS/);
      if (!daiMatch || !usdsMatch) throw new Error("DAI holders exposure lacks parseable DAI or USDS supply figures");
      const dai = scenarioSourceAddress(context.record, "dai");
      const usds = scenarioSourceAddress(context.record, "usds");
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const [daiSupply, usdsSupply, psmDai] = await Promise.all([
        client.readContract({ address: dai, abi: ABI, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: usds, abi: ABI, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: dai, abi: ABI, functionName: "balanceOf", args: [psm], blockNumber }),
      ]);
      const formatBn = (wad: bigint, precision: number) => (Number(wad) / 1e27).toFixed(precision);
      const daiBn = formatBn(daiSupply, decimalPlaces(daiMatch[1]));
      const usdsBn = formatBn(usdsSupply, decimalPlaces(usdsMatch[1]));
      return {
        verdict: daiBn === daiMatch[1] && usdsBn === usdsMatch[1] ? "holds" : "changed",
        recorded: { published, daiBillion: daiMatch[1], usdsBillion: usdsMatch[1] },
        observed: {
          daiSupplyWad: daiSupply.toString(),
          daiBillion: daiBn,
          usdsSupplyWad: usdsSupply.toString(),
          usdsBillion: usdsBn,
          litePsmDaiWad: psmDai.toString(),
        },
        reason: "Supply movement is informational and tracks the denominator behind static LitePSM exit coverage.",
      };
    },
  },
  {
    id: "shared-book-positions",
    kind: "figure",
    recordField: { collection: "exposure", label: "Shared collateral book" },
    label: "Shared ilk debt weights and allocator positions",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const published = context.record.exposure.find((entry) => entry.label === "Shared collateral book")!.detail;
      const current = await book(context, blockNumber);
      const previous = await book(context, sourcePin(context, "ils"));
      const total = current.debts.reduce((sum, entry) => sum + entry.debtRad, 0n);
      if (total === 0n) throw new Error("Registered ilk book has zero debt; no debt-share denominator");
      const weights = current.debts.map((entry) => ({
        ilk: entry.ilk,
        debtRad: entry.debtRad.toString(),
        debtCeilingRad: entry.lineRad.toString(),
        sharePercent: Number((entry.debtRad * 1_000n + total / 2n) / total) / 10,
      }));
      const publishedShares = [...published.matchAll(/([\d.]+)% (LitePSM USDC|Spark|Bloom|Obex|Grove)/g)];
      if (publishedShares.length !== 5) throw new Error("Shared collateral book does not contain five parseable recorded debt shares");
      const groups: Record<string, string> = {
        "LitePSM USDC": "LITE-PSM-USDC-A",
        Spark: "ALLOCATOR-SPARK-A",
        Bloom: "ALLOCATOR-BLOOM-A",
        Obex: "ALLOCATOR-OBEX-A",
        Grove: "ALLOCATOR-GROVE-A",
      };
      const sharesMatch = publishedShares.every((match) => weights.find((entry) => entry.ilk === groups[match[2]])?.sharePercent === Number(match[1]));
      const count = published.match(/([\d,]+) ilks/);
      const publishedTotal = published.match(/carried \$([\d,.]+)bn of Vat debt/);
      if (!count || !publishedTotal) throw new Error("Shared collateral book lacks a parseable ilk count or total debt figure");
      const currentBn = (Number(total) / 1e54).toFixed(decimalPlaces(publishedTotal[1]));
      const positionsMatch = JSON.stringify(previous.positions) === JSON.stringify(current.positions);
      return {
        verdict: sharesMatch && Number(count[1].replaceAll(",", "")) === current.ilks.length
          && currentBn === publishedTotal[1].replaceAll(",", "") && positionsMatch ? "holds" : "changed",
        recorded: { published, sourceBlock: sourcePin(context, "ils").toString(), allocatorPositions: previous.positions },
        observed: { block: blockNumber.toString(), ilkCount: current.ilks.length, totalIlkDebtRad: total.toString(), totalIlkDebtBillionUsd: currentBn, ilkWeights: weights, allocatorPositions: current.positions },
        reason: "Vat Art * rate is rad (10^45 units/USD); weights divide by summed registered ilk debt, not DAI supply. Exact allocator-position and share drift is informational, never a verdict of full economic look-through.",
      };
    },
  },
  {
    id: "esm-can-fire",
    kind: "observation",
    label: "ESM activation threshold against staked and potentially stakeable MKR",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const address = scenarioSourceAddress(context.record, "esm");
      const pin = sourcePin(context, "esm");
      const readState = async (block: bigint): Promise<EsmState> => {
        const min = await client.readContract({ address, abi: ABI, functionName: "min", blockNumber: block });
        const staked = await client.readContract({ address, abi: ABI, functionName: "Sum", blockNumber: block });
        const gem = await client.readContract({ address, abi: ABI, functionName: "gem", blockNumber: block });
        const supply = await client.readContract({ address: gem, abi: ABI, functionName: "totalSupply", blockNumber: block });
        const held = await client.readContract({ address: gem, abi: ABI, functionName: "balanceOf", args: [address], blockNumber: block });
        if (held > supply) throw new Error("ESM MKR balance exceeds token supply");
        const end = await client.readContract({ address, abi: ABI, functionName: "end", blockNumber: block });
        const live = await client.readContract({ address, abi: ABI, functionName: "live", blockNumber: block });
        const endLive = await client.readContract({ address: end, abi: ABI, functionName: "live", blockNumber: block });
        const endWard = await client.readContract({ address: end, abi: ABI, functionName: "wards", args: [address], blockNumber: block });
        const upperBound = staked + supply - held;
        return { min, staked, upperBound, gem, end, live, endLive, endWard };
      };
      const previous = await readState(pin);
      const current = await readState(blockNumber);
      const values = (state: EsmState): ScenarioCheckValue => ({
        min: state.min.toString(),
        stakedMkrWad: state.staked.toString(),
        reachableMkrUpperBoundWad: state.upperBound.toString(),
        gem: state.gem,
        end: state.end,
        live: state.live.toString(),
        endLive: state.endLive.toString(),
        endWard: state.endWard.toString(),
      });
      const recorded = { ...(values(previous) as Record<string, ScenarioCheckValue>), code: await code(context, "esm", pin) };
      const observed = { ...(values(current) as Record<string, ScenarioCheckValue>), code: await code(context, "esm", blockNumber) };
      const wiringChanged = current.gem.toLowerCase() !== previous.gem.toLowerCase() || current.end.toLowerCase() !== previous.end.toLowerCase();
      const reachable = current.live === 1n && current.endLive === 1n && current.endWard === 1n && current.min <= current.upperBound;
      return {
        verdict: observed.code !== recorded.code || wiringChanged || reachable ? "changed" : "holds",
        recorded,
        observed,
        reason: current.min > current.upperBound
          ? "Even staking every remaining MKR cannot reach min; the supply-based upper bound is deliberately generous."
          : current.staked >= current.min && current.live === 1n && current.endLive === 1n && current.endWard === 1n
            ? "The live ESM already has enough staked MKR and is an End ward."
            : "Threshold is no longer ruled out by supply alone; human review must establish accessible MKR and shutdown wiring.",
      };
    },
  },
  {
    id: "litepsm-availability",
    kind: "observation",
    label: "Pocket inventory remains the zero-fee DAI cash-exit ceiling",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const usdc = scenarioSourceAddress(context.record, "usdc");
      const dai = scenarioSourceAddress(context.record, "dai");
      const pocket = await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber });
      const balance = await client.readContract({ address: usdc, abi: ABI, functionName: "balanceOf", args: [pocket], blockNumber });
      const daiSupply = await client.readContract({ address: dai, abi: ABI, functionName: "totalSupply", blockNumber });
      const allowance = await client.readContract({ address: usdc, abi: ABI, functionName: "allowance", args: [pocket, psm], blockNumber });
      const tin = await client.readContract({ address: psm, abi: ABI, functionName: "tin", blockNumber });
      const tout = await client.readContract({ address: psm, abi: ABI, functionName: "tout", blockNumber });
      const paused = await client.readContract({ address: usdc, abi: ABI, functionName: "paused", blockNumber });
      const pocketBlacklisted = await client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [pocket], blockNumber });
      const psmBlacklisted = await client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [psm], blockNumber });
      const vat = await client.readContract({ address: psm, abi: ABI, functionName: "vat", blockNumber });
      const vatLive = await client.readContract({ address: vat, abi: ABI, functionName: "live", blockNumber });
      const recorded = { tinWad: "0", toutWad: "0", paused: false, pocketBlacklisted: false, psmBlacklisted: false, vatLive: "1" };
      const observed = {
        pocket: pocket.toLowerCase(),
        pocketUsdcBaseUnits: balance.toString(),
        allowanceUsdcBaseUnits: allowance.toString(),
        daiSupplyWad: daiSupply.toString(),
        tinWad: tin.toString(),
        toutWad: tout.toString(),
        paused,
        pocketBlacklisted,
        psmBlacklisted,
        vatLive: vatLive.toString(),
      };
      return {
        verdict: tout === 0n && allowance >= balance && !paused && !pocketBlacklisted && !psmBlacklisted
          && vatLive === 1n && balance * 10n ** 12n < daiSupply ? "holds" : "changed",
        recorded,
        observed,
        reason: "Reports zero-fee DAI exit availability, pocket allowance and USDC inventory relative to Ethereum DAI supply. Restrictions can make actual exit capacity lower than the balance.",
      };
    },
  },
];

export default checks;
