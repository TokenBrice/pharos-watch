import { encodeFunctionData, keccak256, parseAbi } from "viem";
import {
  memoizeRead, requireScenarioChain, scenarioSourceAddress,
  type ScenarioCheck, type ScenarioCheckContext, type ScenarioCheckValue, type ScenarioCheckVerdict,
} from "./context";

const ABI = parseAbi([
  "function owner() view returns (address)",
  "function admin() view returns (address)",
  "function dao() view returns (address)",
  "function emergency_dao() view returns (address)",
  "function emergency_admin() view returns (address)",
  "function implementation() view returns (address)",
  "function stablecoin() view returns (address)",
  "function minter() view returns (address)",
  "function daoOperator() view returns (address)",
  "function voteOwnership() view returns (address)",
  "function voteDelegate() view returns (address)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[], address)",
  "function operatorCount() view returns (uint256)",
  "function operatorList(uint256 index) view returns (address)",
  "function operators(address account) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function voteTime() view returns (uint64)",
  "function supportRequiredPct() view returns (uint64)",
  "function minAcceptQuorumPct() view returns (uint64)",
  "function debt_ceiling_residual(address recipient) view returns (uint256)",
  "function peg_keepers(uint256 index) view returns ((address, address, bool, bool))",
  "function pool() view returns (address)",
  "function coins(uint256 index) view returns (address)",
  "function balances(uint256 index) view returns (uint256)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function set_debt_ceiling(address recipient, uint256 amount)",
  "function execute(address target, bytes data) returns (bytes)",
  "function execute(address target, uint256 value, bytes data)",
]);
const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const SENTINEL = "0x0000000000000000000000000000000000000001";
const ZERO_SLOT = `0x${"0".repeat(64)}`;
/** Fresh plain address (no code, no Factory residual) used only as an eth_call recipient. */
const MINT_PROBE = "0x1000000000000000000000000000000000000001";
const PROBE_CEILING = 1_000_000n * 10n ** 18n;
const PEGKEEPER_COUNT = 5n;
/** Aragon Voting's percentage base (100% = 1e18). */
const PCT_BASE = 10n ** 18n;

function baselineBlock(context: ScenarioCheckContext, id: string): bigint {
  const block = context.record.falsifiers.find((entry) => entry.id === id)?.checkedAtBlock;
  if (block === undefined) throw new Error(`No recorded baseline block for ${id}`);
  return BigInt(block);
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string): ScenarioCheckVerdict {
  return { verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed", observed, recorded, ...(reason ? { reason } : {}) };
}

function target(context: ScenarioCheckContext, label: string): `0x${string}` {
  const address = context.record.stages.flatMap((stage) => stage.targets ?? []).find((entry) => entry.label === label)?.address;
  if (!address) throw new Error(`Recorded ${label} target is missing`);
  return address;
}

function keyFigure(context: ScenarioCheckContext, label: string): string {
  const figure = context.record.keyFigures.find((entry) => entry.label === label);
  if (!figure) throw new Error(`Recorded key figure ${label} is missing`);
  return figure.value;
}

const lower = (address: string) => address.toLowerCase();

/** Name/code walk, not instanceof: viem's CJS and ESM builds can both be loaded. */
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

async function codeHashes(context: ScenarioCheckContext, addresses: Record<string, `0x${string}`>, blockNumber: bigint): Promise<Record<string, string>> {
  const { client } = requireScenarioChain(context);
  const hashes: Record<string, string> = {};
  for (const [id, address] of Object.entries(addresses)) {
    const code = await client.getBytecode({ address, blockNumber });
    if (!code || code === "0x") throw new Error(`No deployed code for ${id} at block ${blockNumber}`);
    hashes[id] = keccak256(code);
  }
  return hashes;
}

function readSafe(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint) {
  return memoizeRead(context, `1:${blockNumber}:safe:${sourceId}`, async () => {
    const { client } = requireScenarioChain(context);
    const safe = scenarioSourceAddress(context.record, sourceId);
    const [threshold, owners, modules, guard, singleton] = await Promise.all([
      client.readContract({ address: safe, abi: ABI, functionName: "getThreshold", blockNumber }),
      client.readContract({ address: safe, abi: ABI, functionName: "getOwners", blockNumber }),
      client.readContract({ address: safe, abi: ABI, functionName: "getModulesPaginated", args: [SENTINEL, 100n], blockNumber }),
      client.getStorageAt({ address: safe, slot: GUARD_SLOT, blockNumber }),
      client.getStorageAt({ address: safe, slot: "0x0", blockNumber }),
    ]);
    if (!guard || guard.length !== 66 || !singleton || singleton.length !== 66) throw new Error(`Incomplete Safe storage read for ${sourceId}`);
    // A nonempty first page already proves drift; do not mistake truncation for absence.
    return {
      threshold: Number(threshold), owners: owners.map(lower).sort(),
      modules: [...modules[0]].map(lower), nextModule: lower(modules[1]),
      guard: lower(guard), singleton: lower(singleton),
    };
  });
}

function readVeCrvShare(context: ScenarioCheckContext) {
  return memoizeRead(context, `1:${requireScenarioChain(context).blockNumber}:vecrv-share`, async () => {
    const { client, blockNumber } = requireScenarioChain(context);
    const vecrv = scenarioSourceAddress(context.record, "vecrv");
    const [balance, supply] = await Promise.all([
      client.readContract({ address: vecrv, abi: ABI, functionName: "balanceOf", args: [scenarioSourceAddress(context.record, "voterproxy")], blockNumber }),
      client.readContract({ address: vecrv, abi: ABI, functionName: "totalSupply", blockNumber }),
    ]);
    if (supply === 0n) throw new Error("veCRV total voting power is zero; share is undefined");
    return { balance, supply };
  });
}

/** Percent with two decimals, rounded half up, from integer arithmetic. */
function percent(part: bigint, whole: bigint): string {
  const hundredths = (part * 20_000n / whole + 1n) / 2n;
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}%`;
}

/** Millions with two decimals, rounded half up. */
function millions(units: bigint): string {
  const hundredths = (units * 2n / 10_000n + 1n) / 2n;
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}M`;
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "extension-owner",
    label: "Vote-extension owner remains the recorded Convex Safe",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const owner = await client.readContract({ address: scenarioSourceAddress(context.record, "extension"), abi: ABI, functionName: "owner", blockNumber });
      return compare(lower(owner), lower(scenarioSourceAddress(context.record, "safe")),
        "A different owner needs maintainer review: it breaks the path only if it delays or conditions setDaoOperator and revertControl.");
    },
  },
  {
    id: "caster-handoff-delay",
    label: "Safe can replace the Booster's vote caster in one transaction",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const safe = lower(scenarioSourceAddress(context.record, "safe"));
      const extension = scenarioSourceAddress(context.record, "extension");
      const booster = scenarioSourceAddress(context.record, "booster");
      const boosterOwner = scenarioSourceAddress(context.record, "boosterowner");
      const secondary = scenarioSourceAddress(context.record, "boosterowner-secondary");
      const [delegate, extensionOwner, boosterOwnerOf, boosterOwnerOwner, secondaryOwner] = await Promise.all([
        client.readContract({ address: booster, abi: ABI, functionName: "voteDelegate", blockNumber }),
        client.readContract({ address: extension, abi: ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: booster, abi: ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: boosterOwner, abi: ABI, functionName: "owner", blockNumber }),
        client.readContract({ address: secondary, abi: ABI, functionName: "owner", blockNumber }),
      ]);
      const extensionRoute = lower(delegate) === lower(extension) && lower(extensionOwner) === safe;
      const wrapperRoute = lower(boosterOwnerOf) === lower(boosterOwner) && lower(boosterOwnerOwner) === lower(secondary) && lower(secondaryOwner) === safe;
      return {
        verdict: extensionRoute || wrapperRoute ? "holds" : "changed",
        observed: { voteDelegate: lower(delegate), extensionOwner: lower(extensionOwner), boosterOwner: lower(boosterOwnerOf), boosterOwnerOwner: lower(boosterOwnerOwner), secondaryOwner: lower(secondaryOwner), extensionRoute, wrapperRoute },
        recorded: { safe, extensionRoute: true, wrapperRoute: true },
        reason: "Either the Safe-owned extension (setDaoOperator, revertControl) or the BoosterOwnerSecondary → BoosterOwner → Booster.setVoteDelegate chain keeps a no-delay caster replacement; runtime identity is the caster-chain-identity re-pin.",
      };
    },
  },
  {
    id: "safe-guard",
    label: "Convex Safe threshold at most 3 and no transaction guard",
    async run(context) {
      const safe = await readSafe(context, "safe", requireScenarioChain(context).blockNumber);
      return {
        verdict: safe.threshold <= 3 && safe.guard === ZERO_SLOT ? "holds" : "changed",
        observed: { threshold: safe.threshold, owners: safe.owners.length, guard: safe.guard },
        recorded: { maxThreshold: 3, guard: ZERO_SLOT },
      };
    },
  },
  {
    id: "convex-vecrv-share",
    label: "Convex veCRV share stays strictly above Ownership Voting's required support",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const [{ balance, supply }, support] = await Promise.all([
        readVeCrvShare(context),
        client.readContract({ address: scenarioSourceAddress(context.record, "voting"), abi: ABI, functionName: "supportRequiredPct", blockNumber }),
      ]);
      // Mirrors Voting._isValuePct: floor(yea * 1e18 / votingPower) > supportRequiredPct, strict.
      return {
        verdict: balance * PCT_BASE / supply > support ? "holds" : "changed",
        observed: { sharePct: percent(balance, supply), supportRequiredPct: support.toString(), balance: balance.toString(), totalSupply: supply.toString(), block: blockNumber.toString() },
        recorded: { boundary: "strictly above supportRequiredPct", block: baselineBlock(context, "convex-vecrv-share").toString() },
        reason: "Head-state share and threshold are not a future vote snapshot; a share at or below the required support (a falling share or a raised threshold) breaks the outright-pass premise. The 51% constant itself is the voting-rules re-pin.",
      };
    },
  },
  {
    id: "arbitrary-mint-recipient",
    label: "Voting → Agent → LendingOwnerProxy → Factory mint path simulates for a fresh recipient",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const factory = scenarioSourceAddress(context.record, "factory");
      const [probeCode, residual] = await Promise.all([
        client.getBytecode({ address: MINT_PROBE, blockNumber }),
        client.readContract({ address: factory, abi: ABI, functionName: "debt_ceiling_residual", args: [MINT_PROBE], blockNumber }),
      ]);
      if ((probeCode && probeCode !== "0x") || residual !== 0n) throw new Error("Mint probe address is no longer a fresh plain address; choose a new probe");
      const ceiling = encodeFunctionData({ abi: ABI, functionName: "set_debt_ceiling", args: [MINT_PROBE, PROBE_CEILING] });
      const viaProxy = encodeFunctionData({ abi: ABI, functionName: "execute", args: [factory, ceiling] });
      const viaAgent = encodeFunctionData({ abi: ABI, functionName: "execute", args: [scenarioSourceAddress(context.record, "lending-owner-proxy"), 0n, viaProxy] });
      const recorded = { from: lower(scenarioSourceAddress(context.record, "voting")), to: lower(target(context, "DAO Agent")), reverts: false };
      try {
        // Read-only eth_call with Ownership Voting as sender: exercises the Agent's EXECUTE_ROLE,
        // LendingOwnerProxy's DAO-only execute, the Factory's admin check and crvUSD's minter check.
        await client.call({ account: scenarioSourceAddress(context.record, "voting"), to: target(context, "DAO Agent"), data: viaAgent, blockNumber });
      } catch (error) {
        if (!isExecutionRevert(error)) throw error;
        const message = (error as { shortMessage?: string }).shortMessage ?? String(error);
        return { verdict: "changed", observed: { ...recorded, reverts: true, error: message }, recorded, reason: "The simulated vote execution reverted: a passed vote may no longer mint to an arbitrary recipient. Maintainer review required." };
      }
      return { verdict: "holds", observed: recorded, recorded, reason: "Simulated with eth_call only; set_debt_ceiling above a zero residual mints, so a non-reverting call means the minter path stands. No transaction is sent." };
    },
  },
  {
    id: "safe-signers",
    label: "Convex Safe owners, singleton, modules and minimum threshold",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const [current, baseline] = await Promise.all([
        readSafe(context, "safe", blockNumber),
        readSafe(context, "safe", baselineBlock(context, "safe-signers")),
      ]);
      return compare(
        { owners: current.owners, singleton: current.singleton, modules: current.modules, nextModule: current.nextModule, thresholdAtLeast3: current.threshold >= 3 },
        { owners: baseline.owners, singleton: baseline.singleton, modules: [], nextModule: SENTINEL, thresholdAtLeast3: true },
        "Signer rotation, a lower threshold or an enabled module leaves the path standing but outdates the record.",
      );
    },
  },
  {
    id: "caster-chain-identity",
    label: "Caster-chain runtimes, current caster and vote target",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const extension = scenarioSourceAddress(context.record, "extension");
      const contracts = {
        extension, booster: scenarioSourceAddress(context.record, "booster"),
        boosterowner: scenarioSourceAddress(context.record, "boosterowner"),
        "boosterowner-secondary": scenarioSourceAddress(context.record, "boosterowner-secondary"),
      };
      const [caster, voteOwnership] = await Promise.all([
        client.readContract({ address: extension, abi: ABI, functionName: "daoOperator", blockNumber }),
        client.readContract({ address: extension, abi: ABI, functionName: "voteOwnership", blockNumber }),
      ]);
      return compare(
        { codeHashes: await codeHashes(context, contracts, blockNumber), caster: lower(caster), voteOwnership: lower(voteOwnership) },
        {
          codeHashes: await codeHashes(context, contracts, baselineBlock(context, "caster-chain-identity")),
          caster: lower(scenarioSourceAddress(context.record, "executor")), voteOwnership: lower(scenarioSourceAddress(context.record, "voting")),
        },
      );
    },
  },
  {
    id: "mint-chain-identity",
    label: "Factory admin, LendingOwnerProxy pointers, minter, Agent implementation and runtimes",
    async run(context) {
      const { client } = requireScenarioChain(context);
      const factory = scenarioSourceAddress(context.record, "factory");
      const proxy = scenarioSourceAddress(context.record, "lending-owner-proxy");
      const token = target(context, "crvUSD");
      const agent = target(context, "DAO Agent");
      const read = async (pin: bigint) => {
        const [admin, dao, emergencyDao, stablecoin, minter, agentImplementation] = await Promise.all([
          client.readContract({ address: factory, abi: ABI, functionName: "admin", blockNumber: pin }),
          client.readContract({ address: proxy, abi: ABI, functionName: "dao", blockNumber: pin }),
          client.readContract({ address: proxy, abi: ABI, functionName: "emergency_dao", blockNumber: pin }),
          client.readContract({ address: factory, abi: ABI, functionName: "stablecoin", blockNumber: pin }),
          client.readContract({ address: token, abi: ABI, functionName: "minter", blockNumber: pin }),
          client.readContract({ address: agent, abi: ABI, functionName: "implementation", blockNumber: pin }),
        ]);
        return {
          pointers: { admin: lower(admin), dao: lower(dao), emergencyDao: lower(emergencyDao), stablecoin: lower(stablecoin), minter: lower(minter), agentImplementation: lower(agentImplementation) },
          codeHashes: await codeHashes(context, { factory, "lending-owner-proxy": proxy, crvusd: token }, pin),
        };
      };
      const baseline = await read(baselineBlock(context, "mint-chain-identity"));
      const observed = await read(requireScenarioChain(context).blockNumber);
      return compare(observed, {
        pointers: {
          ...baseline.pointers,
          admin: lower(proxy), dao: lower(agent), emergencyDao: lower(scenarioSourceAddress(context.record, "emergency-dao-safe")),
          stablecoin: lower(token), minter: lower(factory),
        },
        codeHashes: baseline.codeHashes,
      });
    },
  },
  {
    id: "voting-rules",
    label: "Ownership Voting implementation, duration, support and quorum",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const voting = scenarioSourceAddress(context.record, "voting");
      const [implementation, voteTime, support, quorum] = await Promise.all([
        client.readContract({ address: voting, abi: ABI, functionName: "implementation", blockNumber }),
        client.readContract({ address: voting, abi: ABI, functionName: "voteTime", blockNumber }),
        client.readContract({ address: voting, abi: ABI, functionName: "supportRequiredPct", blockNumber }),
        client.readContract({ address: voting, abi: ABI, functionName: "minAcceptQuorumPct", blockNumber }),
      ]);
      // Recorded values: the verified implementation source and the 7-day, 51% and 30% rules in the record text.
      return compare(
        { implementation: lower(implementation), voteTime: voteTime.toString(), supportRequiredPct: support.toString(), minAcceptQuorumPct: quorum.toString() },
        { implementation: lower(scenarioSourceAddress(context.record, "voting-impl")), voteTime: "604800", supportRequiredPct: "510000000000000000", minAcceptQuorumPct: "300000000000000000" },
      );
    },
  },
  {
    id: "emergency-dao-scope",
    label: "Emergency DAO 5-of-9 and its LendingOwnerProxy and PegKeeper roles",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const edao = await readSafe(context, "emergency-dao-safe", blockNumber);
      const [proxyEmergency, regulatorEmergency] = await Promise.all([
        client.readContract({ address: scenarioSourceAddress(context.record, "lending-owner-proxy"), abi: ABI, functionName: "emergency_dao", blockNumber }),
        client.readContract({ address: scenarioSourceAddress(context.record, "pegkeeper-regulator"), abi: ABI, functionName: "emergency_admin", blockNumber }),
      ]);
      const safe = lower(scenarioSourceAddress(context.record, "emergency-dao-safe"));
      return compare(
        { threshold: edao.threshold, owners: edao.owners.length, proxyEmergencyDao: lower(proxyEmergency), regulatorEmergencyAdmin: lower(regulatorEmergency) },
        { threshold: 5, owners: 9, proxyEmergencyDao: safe, regulatorEmergencyAdmin: safe },
        "Individual signer rotation is routine and not compared.",
      );
    },
  },
  {
    id: "core-operator-set",
    label: "ConvexCore operators are only the Convex Safe and FxGaugeExecutor",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const core = scenarioSourceAddress(context.record, "convexcore");
      const count = await client.readContract({ address: core, abi: ABI, functionName: "operatorCount", blockNumber });
      const operators: string[] = [];
      for (let index = 0n; index < count; index++) {
        const operator = await client.readContract({ address: core, abi: ABI, functionName: "operatorList", args: [index], blockNumber });
        const enabled = await client.readContract({ address: core, abi: ABI, functionName: "operators", args: [operator], blockNumber });
        if (!enabled) throw new Error(`Operator array/mapping disagree for ${operator} at block ${blockNumber}`);
        operators.push(lower(operator));
      }
      return compare(operators.sort(), [lower(scenarioSourceAddress(context.record, "safe")), lower(scenarioSourceAddress(context.record, "fx-gauge-executor"))].sort(),
        "A new operator leaves the Safe route standing but could drive CurveVoteExecutor through the turnout-dependent vlCVX poll, a lower-key route this record does not describe.");
    },
  },
  {
    kind: "figure",
    id: "figure-safe-threshold",
    label: "Convex Safe threshold of owners",
    recordField: { collection: "keyFigures", label: "Convex Safe signature threshold" },
    async run(context) {
      const safe = await readSafe(context, "safe", requireScenarioChain(context).blockNumber);
      return compare(`${safe.threshold} of ${safe.owners.length}`, keyFigure(context, "Convex Safe signature threshold"));
    },
  },
  {
    kind: "figure",
    id: "figure-vecrv-share",
    label: "Convex share of veCRV, two decimals",
    recordField: { collection: "keyFigures", label: "Convex share of veCRV at the review block" },
    async run(context) {
      const { balance, supply } = await readVeCrvShare(context);
      return compare(percent(balance, supply), keyFigure(context, "Convex share of veCRV at the review block"));
    },
  },
  {
    kind: "figure",
    id: "figure-vote-period",
    label: "Ownership Voting voteTime in days",
    recordField: { collection: "keyFigures", label: "Vote period, no shortcut" },
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const voteTime = await client.readContract({ address: scenarioSourceAddress(context.record, "voting"), abi: ABI, functionName: "voteTime", blockNumber });
      const days = Number(voteTime) / 86_400;
      return compare(`${days} day${days === 1 ? "" : "s"}`, keyFigure(context, "Vote period, no shortcut"));
    },
  },
  {
    kind: "figure",
    id: "figure-pegkeeper-quotes",
    label: "Smallest whole-crvUSD get_dy inputs reaching 99% of each PegKeeper pair's counter reserve",
    recordField: { collection: "keyFigures", label: "Static quotes across five PegKeeper pairs" },
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const regulator = scenarioSourceAddress(context.record, "pegkeeper-regulator");
      const token = lower(target(context, "crvUSD"));
      let sum = 0n;
      const pools: ScenarioCheckValue[] = [];
      for (let index = 0n; index < PEGKEEPER_COUNT; index++) {
        const [keeper] = await client.readContract({ address: regulator, abi: ABI, functionName: "peg_keepers", args: [index], blockNumber });
        const pool = await client.readContract({ address: keeper, abi: ABI, functionName: "pool", blockNumber });
        const coin0 = await client.readContract({ address: pool, abi: ABI, functionName: "coins", args: [0n], blockNumber });
        const counter = lower(coin0) === token ? 1n : 0n;
        const reserve = await client.readContract({ address: pool, abi: ABI, functionName: "balances", args: [counter], blockNumber });
        const goal = reserve * 99n / 100n;
        const quote = (input: bigint) => client.readContract({ address: pool, abi: ABI, functionName: "get_dy", args: [1n - counter, counter, input * 10n ** 18n], blockNumber });
        let low = 0n;
        let high = 1n;
        while (await quote(high) < goal) { low = high; high *= 2n; }
        while (high - low > 1n) { const middle = (low + high) / 2n; if (await quote(middle) >= goal) high = middle; else low = middle; }
        sum += high;
        pools.push({ pool: lower(pool), counterReserve: reserve.toString(), crvusdInput: high.toString() });
      }
      const observed = `${millions(sum)} crvUSD`;
      const recorded = keyFigure(context, "Static quotes across five PegKeeper pairs");
      return { ...compare(observed, recorded), observed: { value: observed, pools } };
    },
  },
  {
    kind: "figure",
    id: "figure-scrvusd",
    label: "scrvUSD totalAssets in millions",
    recordField: { collection: "exposure", label: "scrvUSD depositors" },
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const vault = "0x0655977feb2f289a4ab78af67bab0d17aab84367"; // scrvUSD (exposure rows carry no source ids)
      const assets = await client.readContract({ address: vault, abi: ABI, functionName: "totalAssets", blockNumber });
      const detail = context.record.exposure.find((entry) => entry.label === "scrvUSD depositors")?.detail;
      const recorded = detail?.match(/held ([\d.]+M) crvUSD/)?.[1];
      if (!recorded) throw new Error("Recorded scrvUSD figure missing from exposure text");
      return compare(millions(assets / 10n ** 18n), recorded);
    },
  },
];

export default checks;
