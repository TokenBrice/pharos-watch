import { formatUnits, hexToString, keccak256, pad, parseAbi, parseAbiItem, toHex } from "viem";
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
  "function buds(address account) view returns (uint256)",
  "function can(address owner, address spender) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function asset() view returns (address)",
  "function usds() view returns (address)",
  "function usdsJoin() view returns (address)",
  "function vat() view returns (address)",
  "function vow() view returns (address)",
  "function ssr() view returns (uint256)",
  "function chi() view returns (uint256)",
  "function rho() view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function getImplementation() view returns (address)",
  "function susds() view returns (address)",
  "function cfgs(bytes32 key) view returns (uint96 min, uint96 max, uint64 step)",
  "function tau() view returns (uint256)",
  "function bad() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function dai(address account) view returns (uint256)",
  "function sin(address account) view returns (uint256)",
  "function pocket() view returns (address)",
  "function psm() view returns (address)",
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
]);

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const SAFE_GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const ZERO = "0x0000000000000000000000000000000000000000";
const SENTINEL = "0x0000000000000000000000000000000000000001";
const RAY = 10n ** 27n;
const WAD = 10n ** 18n;
const SSR_CFG_KEY = pad(toHex("SSR"), { dir: "right", size: 32 });

const WARD_EVENTS = [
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

function name(key: `0x${string}`): string {
  return hexToString(key, { size: 32 }).replace(/\u0000+$/, "");
}

function code(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<`0x${string}`> {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `susds-code:1:${sourceId}:${blockNumber}`, async () => {
    const bytecode = await client.getBytecode({ address: scenarioSourceAddress(context.record, sourceId), blockNumber });
    if (typeof bytecode !== "string" || bytecode === "0x" || bytecode.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(bytecode)) {
      throw new Error(`No valid runtime bytecode for ${sourceId} at ${blockNumber}`);
    }
    return keccak256(bytecode as `0x${string}`);
  });
}

async function readImplSlot(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<string> {
  const { client } = requireScenarioChain(context);
  const storage = await client.getStorageAt({ address: scenarioSourceAddress(context.record, sourceId), slot: IMPL_SLOT, blockNumber });
  if (!storage || !/^0x0{24}[0-9a-f]{40}$/i.test(storage)) throw new Error(`${sourceId} implementation slot unavailable or malformed`);
  const address = `0x${storage.slice(-40)}`.toLowerCase();
  if (address === ZERO) throw new Error(`${sourceId} implementation slot is empty`);
  return address;
}

async function replayWards(
  context: ScenarioCheckContext,
  targetSourceId: string,
  pin: bigint,
  reviewedRoster: readonly string[],
): Promise<string[]> {
  const { client, blockNumber } = requireScenarioChain(context);
  if (blockNumber < pin) throw new Error(`${targetSourceId} ward roster cannot be verified before its reviewed pin`);
  const address = scenarioSourceAddress(context.record, targetSourceId);
  const wards = new Set(reviewedRoster);
  for (let fromBlock = pin + 1n; fromBlock <= blockNumber; fromBlock += 5_000n) {
    const toBlock = fromBlock + 4_999n < blockNumber ? fromBlock + 4_999n : blockNumber;
    const logs = await client.getLogs({ address, events: WARD_EVENTS, fromBlock, toBlock, strict: true });
    for (const log of logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
      if (log.removed) throw new Error(`Removed log in pinned ${targetSourceId} ward history`);
      const ward = log.args.usr.toLowerCase();
      if (log.eventName === "Rely") wards.add(ward);
      else wards.delete(ward);
    }
  }
  return [...wards].sort();
}

function susdsVaultSnapshot(context: ScenarioCheckContext, blockNumber: bigint) {
  const { client } = requireScenarioChain(context);
  return memoizeRead(context, `susds-vault-snapshot:1:${blockNumber}`, async () => {
    const susds = scenarioSourceAddress(context.record, "susds");
    const usds = scenarioSourceAddress(context.record, "usds");
    const [ssr, chi, rho, totalSupply, totalAssets, convertOneShare, usdsBalanceInVault, usdsTotalSupply] = await Promise.all([
      client.readContract({ address: susds, abi: ABI, functionName: "ssr", blockNumber }),
      client.readContract({ address: susds, abi: ABI, functionName: "chi", blockNumber }),
      client.readContract({ address: susds, abi: ABI, functionName: "rho", blockNumber }),
      client.readContract({ address: susds, abi: ABI, functionName: "totalSupply", blockNumber }),
      client.readContract({ address: susds, abi: ABI, functionName: "totalAssets", blockNumber }),
      client.readContract({ address: susds, abi: ABI, functionName: "convertToAssets", args: [WAD], blockNumber }),
      client.readContract({ address: usds, abi: ABI, functionName: "balanceOf", args: [susds], blockNumber }),
      client.readContract({ address: usds, abi: ABI, functionName: "totalSupply", blockNumber }),
    ]);
    return { ssr, chi, rho, totalSupply, totalAssets, convertOneShare, usdsBalanceInVault, usdsTotalSupply };
  });
}

function allocatorAddresses(context: ScenarioCheckContext, blockNumber: bigint): Promise<Record<string, `0x${string}`>> {
  const chain = requireScenarioChain(context);
  return memoizeRead(context, `susds-allocator-addresses:1:${blockNumber}`, async () => {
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
    id: "susds-governance-route",
    label: "Chief-to-PauseProxy route retains sUSDS and USDS authority",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const chief = scenarioSourceAddress(context.record, "chief");
      const pause = scenarioSourceAddress(context.record, "pause");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const susds = scenarioSourceAddress(context.record, "susds");
      const usds = scenarioSourceAddress(context.record, "usds");
      const recorded = {
        chiefLive: "1",
        pauseAuthority: chief.toLowerCase(),
        pauseProxy: proxy.toLowerCase(),
        proxyOwner: pause.toLowerCase(),
        susdsAsset: usds.toLowerCase(),
        susdsWard: "1",
        usdsWard: "1",
      };
      const [chiefLive, pauseAuthority, pauseProxy, proxyOwner, susdsAsset, susdsWard, usdsWard] = await Promise.all([
        client.readContract({ address: chief, abi: ABI, functionName: "live", blockNumber }),
        client.readContract({ address: pause, abi: ABI, functionName: "authority", blockNumber }),
        client.readContract({ address: pause, abi: ABI, functionName: "proxy", blockNumber }),
        client.readContract({ address: proxy, abi: ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "asset", blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "wards", args: [proxy], blockNumber }),
        client.readContract({ address: usds, abi: ABI, functionName: "wards", args: [proxy], blockNumber }),
      ]);
      const observed = {
        chiefLive: chiefLive.toString(),
        pauseAuthority: pauseAuthority.toLowerCase(),
        pauseProxy: pauseProxy.toLowerCase(),
        proxyOwner: proxyOwner.toLowerCase(),
        susdsAsset: susdsAsset.toLowerCase(),
        susdsWard: susdsWard.toString(),
        usdsWard: usdsWard.toString(),
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Tests whether the live Chief still authorizes DSPause and PauseProxy, whether PauseProxy retains ward authority on both sUSDS and USDS, and whether sUSDS still wraps USDS.",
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
      const [chiefLive, authority, momWard] = await Promise.all([
        client.readContract({ address: chief, abi: ABI, functionName: "live", blockNumber }),
        client.readContract({ address: mom, abi: ABI, functionName: "authority", blockNumber }),
        client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [mom], blockNumber }),
      ]);
      const observed = {
        chiefLive: chiefLive.toString(),
        authority: authority.toLowerCase(),
        momWard: momWard.toString(),
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "DssLitePsmMom must delegate authorization to the live Chief and retain its LitePSM ward. Routine hat rotations preserve this immediate halt route.",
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
    label: "Chief, Pause and PauseProxy retain their reviewed runtimes",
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
        reason: "Code drift requires source review of the Chief election and the Pause scheduling, cancellation and execution gates.",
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
        reason: "An owner could cancel a spell independently of the hat. Review that defense if an owner is named.",
      };
    },
  },
  {
    id: "susds-vault-controls",
    label: "sUSDS proxy, implementation and SSR accrual wiring match the reviewed deployment",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "susds-vault-controls");
      const susds = scenarioSourceAddress(context.record, "susds");
      const usds = scenarioSourceAddress(context.record, "usds");
      const usdsJoin = scenarioSourceAddress(context.record, "usds-join");
      const vat = scenarioSourceAddress(context.record, "vat");
      const vow = scenarioSourceAddress(context.record, "vow");
      const implementation = scenarioSourceAddress(context.record, "susds-impl").toLowerCase();
      const observedImplementation = await readImplSlot(context, "susds", blockNumber);
      if (observedImplementation !== implementation) {
        return {
          verdict: "changed",
          recorded: implementation,
          observed: observedImplementation,
          reason: "sUSDS implementation changed; a human must inspect ERC-4626 share minting, withdrawal controls, freeze/seizure and SSR accrual semantics before re-approval.",
        };
      }
      const [
        getImpl, susdsUsds, susdsVat, susdsVow, susdsUsdsJoin,
        joinUsds, joinVat, vatWardSusds, vatCanJoin, usdsWardJoin,
        recordedProxyCode, recordedImplCode, recordedJoinCode,
        observedProxyCode, observedImplCode, observedJoinCode,
      ] = await Promise.all([
        client.readContract({ address: susds, abi: ABI, functionName: "getImplementation", blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "usds", blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "vat", blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "vow", blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "usdsJoin", blockNumber }),
        client.readContract({ address: usdsJoin, abi: ABI, functionName: "usds", blockNumber }),
        client.readContract({ address: usdsJoin, abi: ABI, functionName: "vat", blockNumber }),
        client.readContract({ address: vat, abi: ABI, functionName: "wards", args: [susds], blockNumber }),
        client.readContract({ address: vat, abi: ABI, functionName: "can", args: [susds, usdsJoin], blockNumber }),
        client.readContract({ address: usds, abi: ABI, functionName: "wards", args: [usdsJoin], blockNumber }),
        code(context, "susds", pin),
        code(context, "susds-impl", pin),
        code(context, "usds-join", pin),
        code(context, "susds", blockNumber),
        code(context, "susds-impl", blockNumber),
        code(context, "usds-join", blockNumber),
      ]);
      const recorded = {
        implementation,
        getImplementation: implementation,
        usds: usds.toLowerCase(),
        vat: vat.toLowerCase(),
        vow: vow.toLowerCase(),
        usdsJoin: usdsJoin.toLowerCase(),
        joinUsds: usds.toLowerCase(),
        joinVat: vat.toLowerCase(),
        vatWardSusds: "1",
        vatCanJoin: "1",
        usdsWardJoin: "1",
        proxyCode: recordedProxyCode,
        implementationCode: recordedImplCode,
        usdsJoinCode: recordedJoinCode,
      };
      const observed = {
        implementation: observedImplementation,
        getImplementation: getImpl.toLowerCase(),
        usds: susdsUsds.toLowerCase(),
        vat: susdsVat.toLowerCase(),
        vow: susdsVow.toLowerCase(),
        usdsJoin: susdsUsdsJoin.toLowerCase(),
        joinUsds: joinUsds.toLowerCase(),
        joinVat: joinVat.toLowerCase(),
        vatWardSusds: vatWardSusds.toString(),
        vatCanJoin: vatCanJoin.toString(),
        usdsWardJoin: usdsWardJoin.toString(),
        proxyCode: observedProxyCode,
        implementationCode: observedImplCode,
        usdsJoinCode: observedJoinCode,
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Unchanged reviewed sUSDS implementation mints shares only against transferred USDS, has no holder freeze or withdrawal lock, and funds SSR accrual through Vat.suck(vow) and UsdsJoin.exit.",
      };
    },
  },
  {
    id: "susds-wards-and-spbeam",
    label: "sUSDS ward roster and SPBEAM delegated SSR controller match the reviewed pin",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "susds-wards-and-spbeam");
      const susds = scenarioSourceAddress(context.record, "susds");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const spbeam = scenarioSourceAddress(context.record, "spbeam");
      const spbeamMom = scenarioSourceAddress(context.record, "spbeam-mom");
      const spbeamSafe = scenarioSourceAddress(context.record, "spbeam-safe");
      const chief = scenarioSourceAddress(context.record, "chief");
      const reviewedRoster = [proxy.toLowerCase(), spbeam.toLowerCase()].sort();
      const [
        observedRoster,
        wardProxy, wardSpbeam,
        spbeamSusds, spbeamCfg, spbeamTau, spbeamBad,
        spbeamWardProxy, spbeamWardMom, spbeamBudSafe,
        momOwner, momAuthority,
        recordedSpbeamCode, recordedMomCode,
        observedSpbeamCode, observedMomCode,
      ] = await Promise.all([
        replayWards(context, "susds", pin, reviewedRoster),
        client.readContract({ address: susds, abi: ABI, functionName: "wards", args: [proxy], blockNumber }),
        client.readContract({ address: susds, abi: ABI, functionName: "wards", args: [spbeam], blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "susds", blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "cfgs", args: [SSR_CFG_KEY], blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "tau", blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "bad", blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "wards", args: [proxy], blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "wards", args: [spbeamMom], blockNumber }),
        client.readContract({ address: spbeam, abi: ABI, functionName: "buds", args: [spbeamSafe], blockNumber }),
        client.readContract({ address: spbeamMom, abi: ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: spbeamMom, abi: ABI, functionName: "authority", blockNumber }),
        code(context, "spbeam", pin),
        code(context, "spbeam-mom", pin),
        code(context, "spbeam", blockNumber),
        code(context, "spbeam-mom", blockNumber),
      ]);
      const recorded = {
        susdsWards: reviewedRoster,
        wardProxy: "1",
        wardSpbeam: "1",
        spbeamSusds: susds.toLowerCase(),
        ssrMinBps: "200",
        ssrMaxBps: "3000",
        ssrStepBps: "400",
        spbeamTauSeconds: "57600",
        spbeamBad: "0",
        spbeamWardProxy: "1",
        spbeamWardMom: "1",
        spbeamBudSafe: "1",
        spbeamMomOwner: proxy.toLowerCase(),
        spbeamMomAuthority: chief.toLowerCase(),
        spbeamCode: recordedSpbeamCode,
        spbeamMomCode: recordedMomCode,
      };
      const observed = {
        susdsWards: observedRoster,
        wardProxy: wardProxy.toString(),
        wardSpbeam: wardSpbeam.toString(),
        spbeamSusds: spbeamSusds.toLowerCase(),
        ssrMinBps: spbeamCfg[0].toString(),
        ssrMaxBps: spbeamCfg[1].toString(),
        ssrStepBps: spbeamCfg[2].toString(),
        spbeamTauSeconds: spbeamTau.toString(),
        spbeamBad: spbeamBad.toString(),
        spbeamWardProxy: spbeamWardProxy.toString(),
        spbeamWardMom: spbeamWardMom.toString(),
        spbeamBudSafe: spbeamBudSafe.toString(),
        spbeamMomOwner: momOwner.toLowerCase(),
        spbeamMomAuthority: momAuthority.toLowerCase(),
        spbeamCode: observedSpbeamCode,
        spbeamMomCode: observedMomCode,
      };
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Replays sUSDS ward events since the reviewed pin and checks SPBEAM's immutable rate-setter runtime, bounds and halt wiring. Any new sUSDS ward could invoke UUPS upgrades outside PauseProxy.",
      };
    },
  },
  {
    id: "usds-holder-controls",
    label: "Underlying USDS proxy and implementation retain the reviewed holder controls",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context);
      const pin = baseline(context, "usds-holder-controls");
      const implementation = scenarioSourceAddress(context.record, "usds-impl").toLowerCase();
      const observedImplementation = await readImplSlot(context, "usds", blockNumber);
      if (observedImplementation !== implementation) {
        return {
          verdict: "changed",
          recorded: implementation,
          observed: observedImplementation,
          reason: "USDS implementation changed; a human must inspect parent token pause, freeze, blacklist, seizure and mint semantics before re-approval.",
        };
      }
      const recorded = {
        implementation,
        proxyCode: await code(context, "usds", pin),
        implementationCode: await code(context, "usds-impl", pin),
      };
      const observed = {
        implementation: observedImplementation,
        proxyCode: await code(context, "usds", blockNumber),
        implementationCode: await code(context, "usds-impl", blockNumber),
      };
      return {
        verdict: observed.proxyCode === recorded.proxyCode && observed.implementationCode === recorded.implementationCode ? "holds" : "changed",
        recorded,
        observed,
        reason: "Unchanged reviewed USDS implementation has no holder freeze or admin seizure, while PauseProxy remains authorized to mint unbacked USDS or upgrade USDS.",
      };
    },
  },
  {
    id: "litepsm-exit-wiring",
    label: "LitePSM exit wiring and emergency-halt code match the reviewed deployment",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const wrapper = scenarioSourceAddress(context.record, "psm-wrapper");
      const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const pin = baseline(context, "litepsm-exit-wiring");
      const [
        pinPocket, psmGem, wrapperGem, wrapperPsm, observedPocket, momOwner, proxyWard,
        recordedPsmCode, recordedWrapperCode, recordedMomCode,
        observedPsmCode, observedWrapperCode, observedMomCode,
      ] = await Promise.all([
        client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber: pin }),
        client.readContract({ address: psm, abi: ABI, functionName: "gem", blockNumber }),
        client.readContract({ address: wrapper, abi: ABI, functionName: "gem", blockNumber }),
        client.readContract({ address: wrapper, abi: ABI, functionName: "psm", blockNumber }),
        client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber }),
        client.readContract({ address: mom, abi: ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [proxy], blockNumber }),
        code(context, "lite-psm", pin),
        code(context, "psm-wrapper", pin),
        code(context, "lite-psm-mom", pin),
        code(context, "lite-psm", blockNumber),
        code(context, "psm-wrapper", blockNumber),
        code(context, "lite-psm-mom", blockNumber),
      ]);
      const recorded = {
        gem: scenarioSourceAddress(context.record, "usdc").toLowerCase(),
        psm: psm.toLowerCase(),
        pocket: pinPocket.toLowerCase(),
        momOwner: proxy.toLowerCase(),
        proxyWard: "1",
        psmCode: recordedPsmCode,
        wrapperCode: recordedWrapperCode,
        momCode: recordedMomCode,
      };
      const observed = {
        gem: psmGem.toLowerCase(),
        wrapperGem: wrapperGem.toLowerCase(),
        psm: wrapperPsm.toLowerCase(),
        pocket: observedPocket.toLowerCase(),
        momOwner: momOwner.toLowerCase(),
        proxyWard: proxyWard.toString(),
        psmCode: observedPsmCode,
        wrapperCode: observedWrapperCode,
        momCode: observedMomCode,
      };
      return {
        verdict: observed.gem === recorded.gem && observed.wrapperGem === recorded.gem && observed.psm === recorded.psm
          && observed.pocket === recorded.pocket && observed.momOwner === recorded.momOwner && observed.proxyWard === recorded.proxyWard
          && observed.psmCode === recorded.psmCode && observed.wrapperCode === recorded.wrapperCode && observed.momCode === recorded.momCode
          ? "holds" : "changed",
        recorded,
        observed,
        reason: "Drift requires reviewing the downstream USDS-to-USDC exit route and which contract can reopen it.",
      };
    },
  },
  {
    id: "litepsm-wards",
    label: "LitePSM ward roster retains the reviewed halt and reopen roles",
    async run(context) {
      const pin = baseline(context, "litepsm-wards");
      const recorded = ["lite-psm-mom", "pause-proxy"].map((id) => scenarioSourceAddress(context.record, id).toLowerCase()).sort();
      const observed = await replayWards(context, "lite-psm", pin, recorded);
      return {
        verdict: JSON.stringify(recorded) === JSON.stringify(observed) ? "holds" : "changed",
        recorded,
        observed,
        reason: "Replays ward events since the reviewed roster. An added ward could reopen the USDC exit outside the reviewed governance route.",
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
        reason: "New, removed or replaced Chainlog vault/buffer entries require renewed look-through of the shared collateral book behind USDS.",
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
        reason: "Exact approval-weight movement is informational, even if the rounded published figure is unchanged. Chief.lift requires strictly more than this live weight.",
      };
    },
  },
  {
    id: "susds-nav-rate",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "sUSDS NAV share rate (chi)" },
    label: "ERC-4626 USDS-per-share NAV exchange rate and live SSR",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === "sUSDS NAV share rate (chi)")!.value;
      const match = published.match(/^([\d.]+) USDS$/);
      if (!match) throw new Error(`Cannot parse recorded sUSDS NAV rate: ${published}`);
      const snap = await susdsVaultSnapshot(context, blockNumber);
      const precision = match[1].split(".")[1]?.length ?? 0;
      const denominator = 10n ** BigInt(18 - precision);
      const rounded = (snap.convertOneShare + denominator / 2n) / denominator;
      const recordedInt = BigInt(match[1].replace(".", ""));
      const ssrApyPct = ((Math.pow(Number(snap.ssr) / 1e27, 31_536_000) - 1) * 100).toFixed(2);
      return {
        verdict: rounded === recordedInt ? "holds" : "changed",
        recorded: published,
        observed: {
          convertToAssets1e18Wad: snap.convertOneShare.toString(),
          usdsPerShare: (Number(snap.convertOneShare) / 1e18).toFixed(precision),
          chiRay: snap.chi.toString(),
          ssrRay: snap.ssr.toString(),
          ssrApyPct,
          rhoTimestamp: snap.rho.toString(),
        },
        reason: "sUSDS is a USDS-denominated ERC-4626 NAV share whose exchange rate compounds continuously with SSR, not a fixed $1 peg. Rounding drift is informational.",
      };
    },
  },
  {
    id: "susds-vault-assets",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "sUSDS vault assets" },
    label: "sUSDS ERC-4626 totalAssets against published vault size",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const published = context.record.keyFigures.find((entry) => entry.label === "sUSDS vault assets")!.value;
      const match = published.match(/^([\d.]+)bn USDS$/);
      if (!match) throw new Error(`Cannot parse recorded sUSDS vault assets figure: ${published}`);
      const snap = await susdsVaultSnapshot(context, blockNumber);
      const precision = match[1].split(".")[1]?.length ?? 0;
      const denominator = 10n ** BigInt(27 - precision);
      const rounded = (snap.totalAssets + denominator / 2n) / denominator;
      const recordedInt = BigInt(match[1].replace(".", ""));
      const shareOfUsdsPct = snap.usdsTotalSupply > 0n
        ? (Number((snap.totalAssets * 1_000n + snap.usdsTotalSupply / 2n) / snap.usdsTotalSupply) / 10).toFixed(1)
        : "0.0";
      return {
        verdict: rounded === recordedInt ? "holds" : "changed",
        recorded: published,
        observed: {
          totalAssetsWad: snap.totalAssets.toString(),
          billionUsds: (Number(snap.totalAssets) / 1e27).toFixed(precision),
          totalSupplySharesWad: snap.totalSupply.toString(),
          idleUsdsInVaultWad: snap.usdsBalanceInVault.toString(),
          usdsTotalSupplyWad: snap.usdsTotalSupply.toString(),
          shareOfEthereumUsdsPct: shareOfUsdsPct,
        },
        reason: "Rounded to the precision of the record's key figure. Redemptions pay USDS, not USDC directly.",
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
      const precision = match[1].split(".")[1]?.length ?? 0;
      const denominator = 10n ** BigInt(15 - precision);
      const rounded = (balance + denominator / 2n) / denominator;
      const recorded = BigInt(match[1].replace(".", ""));
      return {
        verdict: rounded === recorded ? "holds" : "changed",
        recorded: published,
        observed: { pocket, balanceUsdcBaseUnits: balance.toString(), billionUsdc: (Number(balance) / 1e15).toFixed(precision) },
        reason: "Rounded to the precision of the record's key figure; this shared USDC pocket serves sUSDS redeemers only after withdrawing to USDS and competes with USDS and DAI exits.",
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
      const address = scenarioSourceAddress(context.record, "vat");
      const vow = scenarioSourceAddress(context.record, "vow");
      const readBalances = async (block: bigint): Promise<VowBalances> => {
        const credit = await client.readContract({ address, abi: ABI, functionName: "dai", args: [vow], blockNumber: block });
        const debt = await client.readContract({ address, abi: ABI, functionName: "sin", args: [vow], blockNumber: block });
        return { credit, debt, net: credit - debt };
      };
      const previous = await readBalances(sourcePin(context, "vow"));
      const current = await readBalances(blockNumber);
      const values = (state: VowBalances) => ({ creditRad: state.credit.toString(), recognizedDebtRad: state.debt.toString(), netRad: state.net.toString() });
      return {
        verdict: current.net === previous.net ? "holds" : "changed",
        recorded: values(previous),
        observed: values(current),
        reason: "Net DAI credit is informational. sUSDS drip accrual adds directly to Vat.sin(vow), which already includes queued debt.",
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
      const currentBn = (Number(total) / 1e54).toFixed(publishedTotal[1].split(".")[1]?.length ?? 0);
      const positionsMatch = JSON.stringify(previous.positions) === JSON.stringify(current.positions);
      return {
        verdict: sharesMatch && Number(count[1].replaceAll(",", "")) === current.ilks.length
          && currentBn === publishedTotal[1].replaceAll(",", "") && positionsMatch ? "holds" : "changed",
        recorded: { published, sourceBlock: sourcePin(context, "ils").toString(), allocatorPositions: previous.positions },
        observed: { block: blockNumber.toString(), ilkCount: current.ilks.length, totalIlkDebtRad: total.toString(), totalIlkDebtBillionUsd: currentBn, ilkWeights: weights, allocatorPositions: current.positions },
        reason: "Vat Art * rate is rad (10^45 units/USD); weights divide by summed registered ilk debt backing USDS and DAI. Exact allocator-position drift is informational and never proves full economic look-through.",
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
      const values = (state: EsmState) => ({
        min: state.min.toString(),
        stakedMkrWad: state.staked.toString(),
        reachableMkrUpperBoundWad: state.upperBound.toString(),
        gem: state.gem,
        end: state.end,
        live: state.live.toString(),
        endLive: state.endLive.toString(),
        endWard: state.endWard.toString(),
      });
      const recorded = { ...values(previous), code: await code(context, "esm", pin) };
      const observed = { ...values(current), code: await code(context, "esm", blockNumber) };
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
    label: "Pocket inventory remains the zero-fee downstream cash-exit ceiling",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const usdc = scenarioSourceAddress(context.record, "usdc");
      const wrapper = scenarioSourceAddress(context.record, "psm-wrapper");
      const dai = scenarioSourceAddress(context.record, "dai");
      const [pocket, snap, daiSupply, tout, paused, psmBlacklisted, wrapperBlacklisted, vat] = await Promise.all([
        client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber }),
        susdsVaultSnapshot(context, blockNumber),
        client.readContract({ address: dai, abi: ABI, functionName: "totalSupply", blockNumber }),
        client.readContract({ address: psm, abi: ABI, functionName: "tout", blockNumber }),
        client.readContract({ address: usdc, abi: ABI, functionName: "paused", blockNumber }),
        client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [psm], blockNumber }),
        client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [wrapper], blockNumber }),
        client.readContract({ address: psm, abi: ABI, functionName: "vat", blockNumber }),
      ]);
      const [balance, allowance, pocketBlacklisted, vatLive] = await Promise.all([
        client.readContract({ address: usdc, abi: ABI, functionName: "balanceOf", args: [pocket], blockNumber }),
        client.readContract({ address: usdc, abi: ABI, functionName: "allowance", args: [pocket, psm], blockNumber }),
        client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [pocket], blockNumber }),
        client.readContract({ address: vat, abi: ABI, functionName: "live", blockNumber }),
      ]);
      const recorded = { toutWad: "0", paused: false, pocketBlacklisted: false, psmBlacklisted: false, wrapperBlacklisted: false, vatLive: "1" };
      const observed: ScenarioCheckValue = {
        pocket: pocket.toLowerCase(),
        pocketUsdcBaseUnits: balance.toString(),
        allowanceUsdcBaseUnits: allowance.toString(),
        susdsTotalAssetsWad: snap.totalAssets.toString(),
        usdsSupplyWad: snap.usdsTotalSupply.toString(),
        daiSupplyWad: daiSupply.toString(),
        toutWad: tout.toString(),
        paused,
        pocketBlacklisted,
        psmBlacklisted,
        wrapperBlacklisted,
        vatLive: vatLive.toString(),
      };
      return {
        verdict: tout === 0n && allowance >= balance && !paused && !pocketBlacklisted && !psmBlacklisted
          && !wrapperBlacklisted && vatLive === 1n && balance * 10n ** 12n < snap.usdsTotalSupply + daiSupply ? "holds" : "changed",
        recorded,
        observed,
        reason: "Reports zero-fee downstream exit availability, pocket allowance and shared USDC inventory relative to sUSDS vault assets, USDS supply and combined USDS plus DAI supply.",
      };
    },
  },
  {
    id: "susds-drip-and-spbeam-safe",
    kind: "observation",
    label: "sUSDS idle USDS backing and SPBEAM facilitator Safe posture",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const safe = scenarioSourceAddress(context.record, "spbeam-safe");
      const [snap, threshold, owners, modulesPage, guardWord] = await Promise.all([
        susdsVaultSnapshot(context, blockNumber),
        client.readContract({ address: safe, abi: ABI, functionName: "getThreshold", blockNumber }),
        client.readContract({ address: safe, abi: ABI, functionName: "getOwners", blockNumber }),
        client.readContract({ address: safe, abi: ABI, functionName: "getModulesPaginated", args: [SENTINEL, 10n], blockNumber }),
        client.getStorageAt({ address: safe, slot: SAFE_GUARD_SLOT, blockNumber }),
      ]);
      if (!guardWord || !/^0x0{24}[0-9a-f]{40}$/i.test(guardWord)) {
        throw new Error("SPBEAM facilitator Safe guard storage unavailable or malformed");
      }
      const guard = `0x${guardWord.slice(-40)}`.toLowerCase();
      const [modules, nextModule] = modulesPage;
      const projectedAccrual = snap.totalAssets > snap.usdsBalanceInVault ? snap.totalAssets - snap.usdsBalanceInVault : 0n;
      const recorded = {
        ssrAtLeastRay: true,
        chiAtLeastRay: true,
        safeThreshold: "2",
        safeOwnerCount: 3,
        safeGuard: ZERO,
        safeModulesEmpty: true,
      };
      const observed = {
        ssrRay: snap.ssr.toString(),
        chiRay: snap.chi.toString(),
        idleUsdsInVaultWad: snap.usdsBalanceInVault.toString(),
        totalAssetsWad: snap.totalAssets.toString(),
        projectedUnDrippedAccrualWad: projectedAccrual.toString(),
        safeThreshold: threshold.toString(),
        safeOwnerCount: owners.length,
        safeOwners: owners.map((addr) => addr.toLowerCase()).sort(),
        safeGuard: guard,
        safeModulesEmpty: modules.length === 0 && nextModule.toLowerCase() === SENTINEL,
      };
      const holds = snap.ssr >= RAY && snap.chi >= RAY && threshold === 2n && owners.length === 3
        && guard === ZERO && modules.length === 0 && nextModule.toLowerCase() === SENTINEL;
      return {
        verdict: holds ? "holds" : "changed",
        recorded,
        observed,
        reason: "Verifies non-negative SSR accumulator state, idle USDS vault coverage versus projected accrual, and the 2-of-3 SPBEAM facilitator Safe configuration.",
      };
    },
  },
];

export default checks;
