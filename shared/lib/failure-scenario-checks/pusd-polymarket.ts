import { keccak256, parseAbi, parseAbiItem, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

// Every check reads the current pin and compares it with values recorded in the
// record or reviewed here at Ethereum 26,521,560 / Polygon 98,172,400, so no
// archive read is needed on either chain.
const ETHEREUM = 1;
const POLYGON = 137;
const implementationSlot = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const guardSlot = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const singletonSlot = toHex(0n, { size: 32 });
const sentinel = "0x0000000000000000000000000000000000000001";
const managerRole = keccak256(toHex("MANAGER_ROLE"));
// Solady OwnableRoles bits: ADMIN_ROLE (_ROLE_0) on the ramps and adapters, WRAPPER_ROLE (_ROLE_1) on pUSD.
const exitAdminRole = 1n;
const wrapperRole = 2n;
// FiatTokenProxy (zeppelinos) slots on Ethereum USDC.
const usdcImplementationSlot = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
const usdcAdminSlot = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b";
const rolesUpdated = parseAbiItem("event RolesUpdated(address indexed user, uint256 indexed roles)");
// Every contract that can unwrap pUSD (all draw on the vault), and the wrap-only onramp. pUSD's full
// RolesUpdated history from deployment to the Polygon pin lists exactly these seven wrapper-role holders
// (agents/2026-11-29-scenario-review/final/evidence-pusd-polymarket/r2-wrapper-census.txt); the check scans
// only the suffix after the pin. Native-USDC pause state is recorded only where the exit can pay native USDC.
const exitContracts = [
  { sourceId: "offramp", nativeUsdcPaused: true },
  { sourceId: "ctf-adapter" },
  { sourceId: "negrisk-adapter" },
  { sourceId: "ctf-adapter-earlier" },
  { sourceId: "negrisk-adapter-earlier" },
  { sourceId: "permissioned-ramp", nativeUsdcPaused: false },
] as const;

// Reviewed runtime and signer baselines (lowercase). A difference requires review.
const reviewed = {
  predicateProxyCodeHash: "0x55d9f10f5037225dbfae32a0f2ee018602f066689f041d8fe0d53fdccefab928",
  predicateImplementationCodeHash: "0x88d0be9eea57494cc61eb0e976693312f1072301024d9e1e993eb26f02c2a0da",
  vaultImplementation: "0xd206ac7fef53d83ed4563e770b28dba90d0d9ec8",
  vaultImplementationCodeHash: "0x491c065559650e64988c11ac6fb90a72bec27afa3b112a4962fded431a603352",
  usdcImplementationCodeHash: "0xcdfb7d322961af3acae7a8f7ee8b69c205b36f576cc5b077f170c7eb8ecbe3ea",
  usdcProxyAdmin: "0x807a96288a1a408dbc13de2b1d087d10356395d2",
  bridgeSafe: {
    threshold: "5",
    singleton: "0x41675c099f32341bf84bfc5382af534df5c7461a",
    owners: [
      { address: "0x10cb290fc4a5473460572ecf67b4c0cf06da99a3", codeBytes: 0 },
      { address: "0x1ae033d45ce93bbb0ddbf71a0da9de01fefd8529", codeBytes: 0 },
      { address: "0x342ebaca3acc54d6f5ee78073fec4af07f42b94e", codeBytes: 0 },
      { address: "0x39415255619783a2e71fcf7d8f708a951d92e1b6", codeBytes: 0 },
      { address: "0x4e981bae8e3cd06ca911fffe5504b2653ac1c38a", codeBytes: 171, nested: { threshold: "2", ownerCount: 6 } },
      { address: "0x9d851f8b8751c5fbc09b9e74e6e68e9950949052", codeBytes: 171, nested: { threshold: "2", ownerCount: 8 } },
      { address: "0xab4045c93e4effa9b325f706c9a690ed00d08958", codeBytes: 0 },
      { address: "0xb771380f912e4b5f6beddf81314c383c13f16ab5", codeBytes: 0 },
      { address: "0xda66df3920091ef4b54782b9463587c314dadd41", codeBytes: 0 },
    ],
  },
  polymarketSafe: {
    threshold: "3",
    singleton: "0x3e5c63644e683549055b9be8653de26e0b4cd36e",
    owners: [
      { address: "0x00447a08bf275b7fb3d5d832387a54be1090d281", codeBytes: 0 },
      { address: "0x3b0dfce5306c98789533e22e61f8102ab00985cb", codeBytes: 0 },
      { address: "0x54417dfe4fdffb84170fc108e20bae5fbd01be8c", codeBytes: 0 },
      { address: "0x687c423646a4fae6561908cfc28265f73f95b32f", codeBytes: 0 },
      { address: "0x9c23eddf6f2a0fd7b738b1c4a1de35b84292f8f9", codeBytes: 0 },
      { address: "0x9d3979d4dd59d332c0294484327363c85205619d", codeBytes: 0 },
      { address: "0xb6844b24aebb393fa43b428b5d1f1fb8912683e6", codeBytes: 0 },
    ],
  },
} as const;

const abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function getRoleAdmin(bytes32) view returns (bytes32)",
  "function getRoleMemberCount(bytes32) view returns (uint256)",
  "function getRoleMember(bytes32,uint256) view returns (address)",
  "function implementation() view returns (address)",
  "function proxyOwner() view returns (address)",
  "function getMinDelay() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function paused(address) view returns (bool)",
  "function rolesOf(address) view returns (uint256)",
  "function owner() view returns (address)",
  "function VAULT() view returns (address)",
  "function getNativeOwner() view returns (address)",
  "function getInstalledPlugins() view returns (address[])",
  "function minDelay() view returns (uint256)",
  "function roleHolders(uint256) view returns (address[])",
]);

function address(context: ScenarioCheckContext, sourceId: string): Address {
  return scenarioSourceAddress(context.record, sourceId).toLowerCase() as Address;
}

function keyFigure(context: ScenarioCheckContext, label: string): string {
  const value = context.record.keyFigures.find((entry) => entry.label === label)?.value;
  if (!value) throw new Error(`Recorded key figure "${label}" is missing`);
  return value;
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string) {
  return { verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" as const : "changed" as const, observed, recorded, reason };
}

async function codeSize(context: ScenarioCheckContext, chainId: number, target: Address): Promise<number> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  // viem represents an eth_getCode result of 0x as undefined; RPC errors throw.
  const code = await client.getBytecode({ address: target, blockNumber });
  return code ? (code.length - 2) / 2 : 0;
}

async function codeHash(context: ScenarioCheckContext, chainId: number, target: Address): Promise<string> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address: target, blockNumber });
  if (!code || code === "0x") throw new Error(`No contract code at ${target} on chain ${chainId}`);
  return keccak256(code);
}

async function storedAddress(context: ScenarioCheckContext, chainId: number, target: Address, slot: Hex): Promise<string> {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  const value = await client.getStorageAt({ address: target, slot, blockNumber });
  if (!value || value.length !== 66) throw new Error(`Unavailable storage word at ${target}, slot ${slot}`);
  return `0x${value.slice(-40)}`.toLowerCase();
}

function safeState(context: ScenarioCheckContext, chainId: number, safe: Address) {
  const { blockNumber } = requireScenarioChain(context, chainId);
  return memoizeRead(context, `pusd-safe:${chainId}:${blockNumber}:${safe}`, async () => {
    const { client } = requireScenarioChain(context, chainId);
    const threshold = await client.readContract({ address: safe, abi, functionName: "getThreshold", blockNumber });
    const owners = await client.readContract({ address: safe, abi, functionName: "getOwners", blockNumber });
    const guard = await client.getStorageAt({ address: safe, slot: guardSlot, blockNumber });
    if (!guard || guard.length !== 66) throw new Error(`Safe guard storage unavailable at ${safe}`);
    const modules: string[] = [];
    let cursor: Address = sentinel;
    const seen = new Set<string>();
    do {
      if (seen.has(cursor.toLowerCase())) throw new Error(`Safe module pagination cycles at ${safe}`);
      seen.add(cursor.toLowerCase());
      const [page, next] = await client.readContract({ address: safe, abi, functionName: "getModulesPaginated", args: [cursor, 100n], blockNumber });
      modules.push(...page.map((module) => module.toLowerCase()));
      cursor = next;
    } while (cursor.toLowerCase() !== sentinel);
    return {
      threshold: threshold.toString(),
      owners: owners.map((owner) => owner.toLowerCase() as Address).sort(),
      modules: modules.sort(),
      guard: guard.toLowerCase(),
      singleton: await storedAddress(context, chainId, safe, singletonSlot),
    };
  });
}

async function safeChecks(context: ScenarioCheckContext, chainId: number, sourceId: string): Promise<ScenarioCheckValue> {
  const state = await safeState(context, chainId, address(context, sourceId));
  return { modules: state.modules, guard: state.guard };
}

async function safeSigners(context: ScenarioCheckContext, chainId: number, sourceId: string, baseline: typeof reviewed.bridgeSafe | typeof reviewed.polymarketSafe) {
  const { client, blockNumber } = requireScenarioChain(context, chainId);
  const state = await safeState(context, chainId, address(context, sourceId));
  const owners: ScenarioCheckValue[] = [];
  for (const owner of state.owners) {
    const codeBytes = await codeSize(context, chainId, owner);
    if (codeBytes === 0) {
      owners.push({ address: owner, codeBytes });
      continue;
    }
    // A contract owner is reviewed as a nested Safe; a read failure here is unavailable, not a match.
    const threshold = await client.readContract({ address: owner, abi, functionName: "getThreshold", blockNumber });
    const nestedOwners = await client.readContract({ address: owner, abi, functionName: "getOwners", blockNumber });
    owners.push({ address: owner, codeBytes, nested: { threshold: threshold.toString(), ownerCount: nestedOwners.length } });
  }
  const recordedOwners = baseline.owners.map((owner): ScenarioCheckValue => "nested" in owner
    ? { address: owner.address, codeBytes: owner.codeBytes, nested: { ...owner.nested } }
    : { address: owner.address, codeBytes: owner.codeBytes });
  return {
    observed: { threshold: state.threshold, owners, singleton: state.singleton },
    recorded: { threshold: baseline.threshold, owners: recordedOwners, singleton: baseline.singleton },
  };
}

async function roleMembers(context: ScenarioCheckContext, target: Address, role: Hex): Promise<string[]> {
  const { client, blockNumber } = requireScenarioChain(context, ETHEREUM);
  const count = await client.readContract({ address: target, abi, functionName: "getRoleMemberCount", args: [role], blockNumber });
  const members: string[] = [];
  for (let index = 0n; index < count; index++) {
    members.push((await client.readContract({ address: target, abi, functionName: "getRoleMember", args: [role, index], blockNumber })).toLowerCase());
  }
  return members.sort();
}

function vaultBalances(context: ScenarioCheckContext) {
  const { blockNumber } = requireScenarioChain(context, POLYGON);
  return memoizeRead(context, `pusd-vault-balances:${POLYGON}:${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context, POLYGON);
    const vault = address(context, "vault");
    const usdce = await client.readContract({ address: address(context, "usdce"), abi, functionName: "balanceOf", args: [vault], blockNumber });
    const native = await client.readContract({ address: address(context, "usdc-polygon"), abi, functionName: "balanceOf", args: [vault], blockNumber });
    if (usdce + native === 0n) throw new Error("Vault holds neither USDC.e nor native USDC; the composition share is undefined");
    return { usdce, native };
  });
}

async function exitState(context: ScenarioCheckContext) {
  const { client, blockNumber } = requireScenarioChain(context, POLYGON);
  const token = address(context, "pusd");
  const safe = address(context, "pm-safe");
  const timelock = address(context, "pm-timelock");
  const paused = (target: Address, asset: string) => client.readContract({ address: target, abi, functionName: "paused", args: [address(context, asset)], blockNumber });
  const observed: Record<string, ScenarioCheckValue> = {};
  const recorded: Record<string, ScenarioCheckValue> = {};
  for (const exit of exitContracts) {
    const target = address(context, exit.sourceId);
    const state: Record<string, ScenarioCheckValue> = {
      wrapper: ((await client.readContract({ address: token, abi, functionName: "rolesOf", args: [target], blockNumber })) & wrapperRole) === wrapperRole,
      usdcePaused: await paused(target, "usdce"),
      safeHoldsAdmin: ((await client.readContract({ address: target, abi, functionName: "rolesOf", args: [safe], blockNumber })) & exitAdminRole) === exitAdminRole,
      owner: (await client.readContract({ address: target, abi, functionName: "owner", blockNumber })).toLowerCase(),
    };
    const baseline: Record<string, ScenarioCheckValue> = { wrapper: true, usdcePaused: false, safeHoldsAdmin: true, owner: timelock };
    if ("nativeUsdcPaused" in exit) {
      state.nativeUsdcPaused = await paused(target, "usdc-polygon");
      baseline.nativeUsdcPaused = exit.nativeUsdcPaused;
    }
    observed[exit.sourceId] = state;
    recorded[exit.sourceId] = baseline;
  }
  const onramp = address(context, "onramp");
  observed.onramp = { nativeUsdcPaused: await paused(onramp, "usdc-polygon"), usdcePaused: await paused(onramp, "usdce") };
  recorded.onramp = { nativeUsdcPaused: true, usdcePaused: false };
  return { observed, recorded };
}

/** RolesUpdated grants of pUSD's wrapper role to any address outside the reviewed seven, after the Polygon pin. */
async function newWrapperGrants(context: ScenarioCheckContext): Promise<{ scannedFrom: bigint; scannedTo: bigint; grants: string[] }> {
  const { client, blockNumber } = requireScenarioChain(context, POLYGON);
  const pin = context.record.sources.find((source) => source.id === "pusd")?.block;
  if (pin === undefined) throw new Error("Recorded pUSD source has no Polygon pin block; the wrapper census suffix is undefined");
  const reviewedHolders = new Set([...exitContracts.map((exit) => address(context, exit.sourceId)), address(context, "onramp")]);
  const grants = new Set<string>();
  // One bounded query per million blocks; a provider that refuses the range makes the check unavailable, never holds.
  for (let fromBlock = BigInt(pin) + 1n; fromBlock <= blockNumber; fromBlock += 1_000_000n) {
    const toBlock = fromBlock + 999_999n < blockNumber ? fromBlock + 999_999n : blockNumber;
    const logs = await client.getLogs({ address: address(context, "pusd"), event: rolesUpdated, fromBlock, toBlock, strict: true });
    for (const log of logs) {
      const user = log.args.user.toLowerCase() as Address;
      if ((log.args.roles & wrapperRole) === wrapperRole && !reviewedHolders.has(user)) grants.add(user);
    }
  }
  return { scannedFrom: BigInt(pin) + 1n, scannedTo: blockNumber, grants: [...grants].sort() };
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "escrow-admin-direct",
    label: "Bridge Safe holds the escrow's DEFAULT_ADMIN_ROLE directly, and that role administers MANAGER_ROLE",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, ETHEREUM);
      const escrow = address(context, "escrow");
      const safeIsAdmin = await client.readContract({ address: escrow, abi, functionName: "hasRole", args: [zeroHash, address(context, "bridge-safe")], blockNumber });
      const managerRoleAdmin = await client.readContract({ address: escrow, abi, functionName: "getRoleAdmin", args: [managerRole], blockNumber });
      return compare({ safeIsAdmin, managerRoleAdmin: managerRoleAdmin.toLowerCase() }, { safeIsAdmin: true, managerRoleAdmin: zeroHash },
        "If the Safe no longer holds the admin role directly, or MANAGER_ROLE gets a different admin, the immediate grant-and-migrate route no longer exists as recorded.");
    },
  },
  {
    id: "escrow-migrate-logic",
    label: "Escrow proxy implementation and runtime code with uncapped migrateTokens",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, ETHEREUM);
      const escrow = address(context, "escrow");
      const implementation = (await client.readContract({ address: escrow, abi, functionName: "implementation", blockNumber })).toLowerCase() as Address;
      return compare(
        { implementation, proxyCodeHash: await codeHash(context, ETHEREUM, escrow), implementationCodeHash: await codeHash(context, ETHEREUM, implementation) },
        { implementation: address(context, "predicate-impl"), proxyCodeHash: reviewed.predicateProxyCodeHash, implementationCodeHash: reviewed.predicateImplementationCodeHash },
        "The reviewed implementation exposes a manager-only migrateTokens arbitrary call with no cap. Changed code is drift requiring source review, not proof that a cap now exists.",
      );
    },
  },
  {
    id: "safe-modules-guards",
    label: "No module or guard on the bridge Safe or the Polymarket Safe",
    async run(context) {
      const none = { modules: [], guard: zeroHash };
      return compare(
        { bridgeSafe: await safeChecks(context, ETHEREUM, "bridge-safe"), polymarketSafe: await safeChecks(context, POLYGON, "pm-safe") },
        { bridgeSafe: none, polymarketSafe: none },
        "A module or guard can add a check the recorded routes do not meet; review whether it closes either route before keeping the record.",
      );
    },
  },
  {
    id: "pusd-usdce-backing",
    label: "pUSD pays out of the recorded vault, and the vault has not migrated to native USDC",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, POLYGON);
      const vault = (await client.readContract({ address: address(context, "pusd"), abi, functionName: "VAULT", blockNumber })).toLowerCase();
      const nativePaused = await client.readContract({ address: address(context, "offramp"), abi, functionName: "paused", args: [address(context, "usdc-polygon")], blockNumber });
      const { usdce, native } = await vaultBalances(context);
      const migrated = !nativePaused && native >= usdce;
      return {
        verdict: vault !== address(context, "vault") || migrated ? "changed" : "holds",
        observed: { vault, offrampNativeUsdcPaused: nativePaused, vaultNativeUsdc: native.toString(), vaultUsdce: usdce.toString() },
        recorded: { vault: address(context, "vault"), migrated: false },
        reason: "A different VAULT(), or a completed native-USDC migration (native exit open and native USDC at least half the vault), detaches pUSD from the bridge escrow route.",
      };
    },
  },
  {
    id: "vault-admin-route",
    label: "Vault native owner, plugins and implementation; Polymarket Timelock role holders",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, POLYGON);
      const vault = address(context, "vault");
      const timelock = address(context, "pm-timelock");
      const implementation = await storedAddress(context, POLYGON, vault, implementationSlot);
      const holders: Record<string, ScenarioCheckValue> = {};
      for (const [name, role] of [["admin", 0n], ["proposer", 1n], ["executor", 2n], ["canceller", 3n]] as const) {
        holders[name] = (await client.readContract({ address: timelock, abi, functionName: "roleHolders", args: [role], blockNumber })).map((holder) => holder.toLowerCase()).sort();
      }
      const safe = [address(context, "pm-safe")];
      return compare({
        nativeOwner: (await client.readContract({ address: vault, abi, functionName: "getNativeOwner", blockNumber })).toLowerCase(),
        plugins: (await client.readContract({ address: vault, abi, functionName: "getInstalledPlugins", blockNumber })).map((plugin) => plugin.toLowerCase()).sort(),
        implementation,
        implementationCodeHash: await codeHash(context, POLYGON, implementation as Address),
        timelockRoles: holders,
      }, {
        nativeOwner: timelock, plugins: [], implementation: reviewed.vaultImplementation, implementationCodeHash: reviewed.vaultImplementationCodeHash,
        timelockRoles: { admin: safe, proposer: safe, executor: safe, canceller: safe },
      },
      "The reviewed SingleOwnerMSCA lets its native owner, the Timelock, call execute; an independent canceller or another role holder, a new owner, a plugin or a new implementation requires review. The delay is tracked by figure-polymarket-policy.");
    },
  },
  {
    id: "safe-signers",
    label: "Bridge Safe and Polymarket Safe threshold, owner census, owner code and singleton",
    async run(context) {
      const bridge = await safeSigners(context, ETHEREUM, "bridge-safe", reviewed.bridgeSafe);
      const polymarket = await safeSigners(context, POLYGON, "pm-safe", reviewed.polymarketSafe);
      return compare({ bridgeSafe: bridge.observed, polymarketSafe: polymarket.observed }, { bridgeSafe: bridge.recorded, polymarketSafe: polymarket.recorded },
        "A new threshold or owner count (for example PIP-93's planned 8 of 11), signer rotation or a singleton change leaves the route standing with a different key count; re-pin the record.");
    },
  },
  {
    id: "escrow-context",
    label: "Escrow role members, escrow proxy owner, the bridge Timelock's delay and Safe roles, and USDC's implementation and proxy admin",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, ETHEREUM);
      const escrow = address(context, "escrow");
      const timelock = address(context, "bridge-timelock");
      const safe = address(context, "bridge-safe");
      const role = (name: string) => keccak256(toHex(name));
      const usdc = address(context, "usdc");
      const usdcImplementation = await storedAddress(context, ETHEREUM, usdc, usdcImplementationSlot);
      return compare({
        defaultAdmins: await roleMembers(context, escrow, zeroHash),
        managers: await roleMembers(context, escrow, managerRole),
        escrowProxyOwner: (await client.readContract({ address: escrow, abi, functionName: "proxyOwner", blockNumber })).toLowerCase(),
        minDelay: (await client.readContract({ address: timelock, abi, functionName: "getMinDelay", blockNumber })).toString(),
        safeProposer: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [role("PROPOSER_ROLE"), safe], blockNumber }),
        safeExecutor: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [role("EXECUTOR_ROLE"), safe], blockNumber }),
        openExecutor: await client.readContract({ address: timelock, abi, functionName: "hasRole", args: [role("EXECUTOR_ROLE"), zeroAddress], blockNumber }),
        usdcImplementation,
        usdcImplementationCodeHash: await codeHash(context, ETHEREUM, usdcImplementation as Address),
        usdcProxyAdmin: await storedAddress(context, ETHEREUM, usdc, usdcAdminSlot),
      }, {
        defaultAdmins: [safe], managers: [address(context, "root-chain-manager")], escrowProxyOwner: timelock,
        minDelay: "0", safeProposer: true, safeExecutor: true, openExecutor: false,
        usdcImplementation: address(context, "usdc-impl"), usdcImplementationCodeHash: reviewed.usdcImplementationCodeHash, usdcProxyAdmin: reviewed.usdcProxyAdmin,
      },
      "The recorded route uses the Safe's direct admin role and bypasses the Timelock; extra role members or Timelock drift outdate the record without closing the route. A new USDC implementation or proxy admin outdates the Circle freeze and recovery statements.");
    },
  },
  {
    id: "pusd-ramps-token",
    label: "Every pUSD exit's wrapper role, pause state, Safe admin role and owner; onramp pauses; new wrapper grants; pUSD owner and implementation",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, POLYGON);
      const token = address(context, "pusd");
      const exits = await exitState(context);
      const census = await newWrapperGrants(context);
      return compare({
        exits: exits.observed,
        newWrapperGrants: census.grants,
        pusdOwner: (await client.readContract({ address: token, abi, functionName: "owner", blockNumber })).toLowerCase(),
        pusdImplementation: await storedAddress(context, POLYGON, token, implementationSlot),
      }, {
        exits: exits.recorded, newWrapperGrants: [],
        pusdOwner: address(context, "pm-timelock"), pusdImplementation: address(context, "pusd-impl"),
      },
      `pUSD RolesUpdated logs scanned for new wrapper grants over Polygon blocks ${census.scannedFrom}-${census.scannedTo}. A new or removed exit, pause-state or pause-admin drift changes which asset an exit pays or what one batched pause must cover, and a new implementation needs its unwrap path re-read; the vault route stands.`);
    },
  },
  {
    kind: "figure",
    id: "figure-bridge-safe-policy",
    recordField: { collection: "keyFigures", label: "Bridge Safe keys that empty the escrow" },
    label: "Bridge Safe threshold of owners",
    async run(context) {
      const state = await safeState(context, ETHEREUM, address(context, "bridge-safe"));
      return compare(`${state.threshold} of ${state.owners.length}`, keyFigure(context, "Bridge Safe keys that empty the escrow"));
    },
  },
  {
    kind: "figure",
    id: "figure-escrow-usdc",
    recordField: { collection: "keyFigures", label: "USDC in the escrow behind USDC.e" },
    label: "Escrow USDC balance, millions to one decimal",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, ETHEREUM);
      const balance = await client.readContract({ address: address(context, "usdc"), abi, functionName: "balanceOf", args: [address(context, "escrow")], blockNumber });
      return compare(`${(Number(balance) / 1e12).toFixed(1)}M USDC`, keyFigure(context, "USDC in the escrow behind USDC.e"), `Raw balance ${balance.toString()} (6 decimals).`);
    },
  },
  {
    kind: "figure",
    id: "figure-vault-usdce-share",
    recordField: { collection: "keyFigures", label: "pUSD vault held as bridged USDC.e" },
    label: "USDC.e share of the vault's USDC.e plus native USDC",
    async run(context) {
      const { usdce, native } = await vaultBalances(context);
      const share = Number((usdce * 10n ** 10n) / (usdce + native)) / 1e8;
      return compare(`${share.toFixed(4)}%`, keyFigure(context, "pUSD vault held as bridged USDC.e"), `USDC.e ${usdce.toString()}, native USDC ${native.toString()} (6 decimals).`);
    },
  },
  {
    kind: "figure",
    id: "figure-polymarket-policy",
    recordField: { collection: "keyFigures", label: "Polymarket keys and wait to empty the vault" },
    label: "Polymarket Safe threshold of owners and Timelock delay",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, POLYGON);
      const state = await safeState(context, POLYGON, address(context, "pm-safe"));
      const delay = await client.readContract({ address: address(context, "pm-timelock"), abi, functionName: "minDelay", blockNumber });
      return compare(`${state.threshold} of ${state.owners.length}, ${Number(delay) / 3600} hours`, keyFigure(context, "Polymarket keys and wait to empty the vault"));
    },
  },
];

export default [
  ...checks,
  scenarioDocumentWatch("restoration-commitment", "Published commitment to restore USDC.e or pUSD after an escrow or vault loss",
    [{ sourceId: "polymarket-docs", publisher: "Polymarket" }, { sourceId: "polygon-multisigs", publisher: "Polygon" }],
    "Decide whether either page now commits an outside party to recapitalise the escrow or cover pUSD holders; a fingerprint match only shows the reviewed text is unchanged, and other publishers are outside this watch."),
  scenarioDocumentWatch("cited-documents", "PIP-93 text and status; Polymarket pUSD backing and unwrap documentation",
    [{ sourceId: "pip-93", publisher: "Polygon" }, { sourceId: "polymarket-docs", publisher: "Polymarket" }],
    "Re-read PIP-93's status, threshold, timelock scope and treatment of the escrow's directly held admin role, and Polymarket's backing wording and which asset its documented unwrap pays. On-chain execution of PIP-93 is caught by safe-signers (re-pin) and, if it moves the escrow admin behind a delay, escrow-admin-direct."),
] satisfies readonly ScenarioCheck[];
