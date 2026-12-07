import {
  encodeFunctionData,
  formatUnits,
  isHex,
  keccak256,
  parseAbi,
  sha256,
  stringToBytes,
  zeroAddress,
} from "viem";
import type { Address, Hex } from "viem";
import {
  memoizeRead,
  requireScenarioChain,
  scenarioDocumentWatch,
  scenarioSourceAddress,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckValue,
  type ScenarioCheckVerdict,
  type ScenarioDocument,
} from "./context";

const ERC1967_IMPLEMENTATION_SLOT: Hex =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ERC1967_ADMIN_SLOT: Hex =
  "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";

const EXPECTED_ROLES = {
  DEFAULT_ADMIN_ROLE: "0x0000000000000000000000000000000000000000000000000000000000000000",
  MINTER_ROLE: "0xf0887ba65ee2024ea881d91b74c2450ef19e1557f03bed3ea9f16b037cbe2dc9",
  PAUSER_ROLE: "0x539440820030c4994db4e31b6b800deafd503688728f932addfe7a410515c14c",
  CLAWBACKER_ROLE: "0x715bacafb7a853b9b91b59ae724920a9eb0c006c5b318ac393fa1bc8974edd98",
  UPGRADER_ROLE: "0xa615a8afb6fffcb8c6809ac0997b5c9c12b8cc97651150f14c8f6203168cff4c",
} as const;

const USDC: Address = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
// Fresh code-less address used exclusively in read-only eth_call simulations.
const PROBE_ACCOUNT: Address = "0x00000000000000000000000000000000000a77ac";

const tokenAbi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function paused() view returns (bool)",
  "function DEFAULT_ADMIN_ROLE() view returns (bytes32)",
  "function MINTER_ROLE() view returns (bytes32)",
  "function PAUSER_ROLE() view returns (bytes32)",
  "function CLAWBACKER_ROLE() view returns (bytes32)",
  "function UPGRADER_ROLE() view returns (bytes32)",
  "function getRoleAdmin(bytes32) view returns (bytes32)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function mint(address,uint256)",
  "function grantRole(bytes32,address)",
  "function upgradeToAndCall(address,bytes)",
  "function pause()",
  "function pauseAccounts(address[])",
  "function clawback(address,uint256)",
]);

const multiSignAbi = parseAbi([
  "function quorum() view returns (uint256)",
  "function signers() view returns (address[])",
  "function signerWeight(address) view returns (uint8)",
]);

const nttManagerAbi = parseAbi([
  "function token() view returns (address)",
  "function mode() view returns (uint8)",
  "function getThreshold() view returns (uint8)",
  "function isPaused() view returns (bool)",
  "function owner() view returns (address)",
  "function pauser() view returns (address)",
  "function rateLimitDuration() view returns (uint64)",
  "function getCurrentOutboundCapacity() view returns (uint256)",
]);

const ownableAbi = parseAbi(["function owner() view returns (address)"]);

const curveAbi = parseAbi([
  "function coins(uint256) view returns (address)",
  "function balances(uint256) view returns (uint256)",
  "function get_dy(int128,int128,uint256) view returns (uint256)",
]);

const TRANSPARENCY_SOURCE = "transparency-page";
// Ripple's transparency page updates a live circulating/reserve balance counter with an
// "As of MM/DD/YYYY" stamp; strip only that counter so routine balance refreshes stay holds
// while new monthly attestation links or prose revisions still read changed.
const LIVE_BALANCES_STAMP =
  /Balances Total Circulating RLUSD \$[\d.,]+[BMK]? RLUSD Reserve Funds \$[\d.,]+[BMK]? As of \d{1,2}\/\d{1,2}\/\d{4}/g;

function withoutLiveBalancesStamp(document: ScenarioDocument): ScenarioDocument {
  if (document.sourceId !== TRANSPARENCY_SOURCE || !document.fingerprint || document.normalizedText === undefined) {
    return document;
  }
  const normalizedText = document.normalizedText.replace(
    LIVE_BALANCES_STAMP,
    "Balances Total Circulating RLUSD <live> RLUSD Reserve Funds <live> As of <date>",
  );
  return {
    ...document,
    normalizedText,
    fingerprint: {
      ...document.fingerprint,
      contentHash: `live-balances-removed:${sha256(stringToBytes(normalizedText)).slice(2)}`,
    },
  };
}

function transparencyDocumentWatch(...args: Parameters<typeof scenarioDocumentWatch>): ScenarioCheck {
  const watch = scenarioDocumentWatch(...args);
  return {
    ...watch,
    run: (context) =>
      watch.run(
        context.documentWatch
          ? {
              ...context,
              documentWatch: {
                recorded: context.documentWatch.recorded.map(withoutLiveBalancesStamp),
                fetched: context.documentWatch.fetched.map(withoutLiveBalancesStamp),
              },
            }
          : context,
      ),
  };
}

function baselineBlock(context: ScenarioCheckContext): bigint {
  const block = context.record.sources.find((entry) => entry.id === "rlusd-token")?.block;
  if (block === undefined) throw new Error("RLUSD token baseline block is missing");
  return BigInt(block);
}

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string): ScenarioCheckVerdict {
  return {
    verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" : "changed",
    observed,
    recorded,
    reason,
  };
}

function recordedFigure(context: ScenarioCheckContext, label: string): string {
  const figure = context.record.keyFigures.find((entry) => entry.label === label)?.value;
  if (!figure) throw new Error(`Missing recorded key figure: ${label}`);
  return figure;
}

function recordedExposure(context: ScenarioCheckContext, label: string, expression: RegExp): string {
  const detail = context.record.exposure.find((entry) => entry.label === label)?.detail;
  const figure = detail?.match(expression)?.[1];
  if (!figure) throw new Error(`Cannot parse recorded exposure: ${label}`);
  return figure;
}

function comparePublished(amount: bigint, figure: string, decimals: number): ScenarioCheckVerdict {
  const match = figure.match(/^(\d+)\.(\d+)([BM])?\b/);
  if (!match) throw new Error(`Cannot parse recorded numeric figure: ${figure}`);
  const exponent = decimals + (match[3] === "B" ? 9 : match[3] === "M" ? 6 : 0) - match[2].length;
  if (exponent < 0) throw new Error(`Recorded figure exceeds available token precision: ${figure}`);
  const unit = 10n ** BigInt(exponent);
  const expected = BigInt(match[1] + match[2]);
  const rounded = (amount + unit / 2n) / unit;
  return {
    verdict: rounded === expected ? "holds" : "changed",
    observed: formatUnits(amount, decimals),
    recorded: figure,
    reason: "Compared at published rounding precision; routine supply and pool inventory movement is informational.",
  };
}

function isExecutionRevert(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const entry = current as { name?: string; code?: number; details?: string; cause?: unknown };
    if (entry.name === "ExecutionRevertedError" || entry.code === 3 || /execution reverted/i.test(entry.details ?? "")) {
      return true;
    }
    current = entry.cause;
  }
  return false;
}

async function readStoredAddress(
  context: ScenarioCheckContext,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Address> {
  const { client } = requireScenarioChain(context, 1);
  const word = await client.getStorageAt({ address, slot, blockNumber });
  if (!word || !/^0x0{24}[\da-f]{40}$/i.test(word)) {
    throw new Error(`Storage word unavailable or non-address at ${address} slot ${slot} block ${blockNumber}`);
  }
  return `0x${word.slice(-40).toLowerCase()}` as Address;
}

async function readCodeHash(context: ScenarioCheckContext, address: Address, blockNumber: bigint): Promise<Hex> {
  const { client } = requireScenarioChain(context, 1);
  const code = await client.getBytecode({ address, blockNumber });
  if (!isHex(code, { even: true }) || code === "0x") {
    throw new Error(`Contract bytecode unavailable or empty at ${address} block ${blockNumber}`);
  }
  return keccak256(code);
}

/** eth_call probe: deterministic revert is an observation; RPC/network failures throw (unavailable). */
async function simulateCall(
  context: ScenarioCheckContext,
  account: Address,
  to: Address,
  data: Hex,
  blockNumber: bigint,
): Promise<"call succeeded" | "execution reverted"> {
  const { client } = requireScenarioChain(context, 1);
  try {
    await client.call({ account, to, data, blockNumber });
    return "call succeeded";
  } catch (error) {
    if (!isExecutionRevert(error)) throw error;
    return "execution reverted";
  }
}

type MultiSignSnapshot = {
  address: Address;
  codeHash: Hex;
  quorum: string;
  signerCount: number;
  minSignatures: number | null;
  roster: { signer: string; weight: number }[];
};

function minSignaturesForQuorum(weights: readonly number[], quorum: bigint): number | null {
  if (quorum <= 0n) return null;
  const sorted = [...weights].sort((a, b) => b - a);
  let total = 0n;
  for (let i = 0; i < sorted.length; i++) {
    total += BigInt(sorted[i]!);
    if (total >= quorum) return i + 1;
  }
  return null;
}

function canSharedSubsetReachBothQuorums(a: MultiSignSnapshot, b: MultiSignSnapshot, maxSigs: number): boolean {
  const quorumA = BigInt(a.quorum);
  const quorumB = BigInt(b.quorum);
  if (quorumA <= 0n || quorumB <= 0n) return false;
  const mapB = new Map(b.roster.map((entry) => [entry.signer, BigInt(entry.weight)]));
  const shared = a.roster
    .filter((entry) => mapB.has(entry.signer))
    .map((entry) => ({ wA: BigInt(entry.weight), wB: mapB.get(entry.signer)! }));
  function dfs(start: number, picked: number, sumA: bigint, sumB: bigint): boolean {
    if (sumA >= quorumA && sumB >= quorumB) return true;
    if (picked >= maxSigs) return false;
    for (let i = start; i < shared.length; i++) {
      if (dfs(i + 1, picked + 1, sumA + shared[i]!.wA, sumB + shared[i]!.wB)) return true;
    }
    return false;
  }
  return dfs(0, 0, 0n, 0n);
}

function readMultiSign(context: ScenarioCheckContext, address: Address, blockNumber: bigint): Promise<MultiSignSnapshot> {
  const normalized = address.toLowerCase() as Address;
  return memoizeRead(context, `rlusd:1:${blockNumber}:multisig:${normalized}`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const [codeHash, quorum, signers] = await Promise.all([
      readCodeHash(context, normalized, blockNumber),
      client.readContract({ address: normalized, abi: multiSignAbi, functionName: "quorum", blockNumber }),
      client.readContract({ address: normalized, abi: multiSignAbi, functionName: "signers", blockNumber }),
    ]);
    const roster: { signer: string; weight: number }[] = [];
    for (const signer of signers) {
      const weight = await client.readContract({
        address: normalized,
        abi: multiSignAbi,
        functionName: "signerWeight",
        args: [signer],
        blockNumber,
      });
      roster.push({ signer: signer.toLowerCase(), weight: Number(weight) });
    }
    roster.sort((left, right) => left.signer.localeCompare(right.signer));
    return {
      address: normalized,
      codeHash,
      quorum: quorum.toString(),
      signerCount: roster.length,
      minSignatures: minSignaturesForQuorum(roster.map((entry) => entry.weight), quorum),
      roster,
    };
  });
}

function readTokenControlPlane(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `rlusd:1:${blockNumber}:control-plane`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const token = scenarioSourceAddress(context.record, "rlusd-token");
    const minter = scenarioSourceAddress(context.record, "minter-multisig");
    const roleAdmin = scenarioSourceAddress(context.record, "role-admin-multisig");
    const upgrader = scenarioSourceAddress(context.record, "upgrader-multisig");
    const pauser = scenarioSourceAddress(context.record, "pauser-multisig");
    const nttManager = scenarioSourceAddress(context.record, "ntt-manager");
    const nttGateway = scenarioSourceAddress(context.record, "ntt-gateway");

    const [proxyCodeHash, implementation, adminSlot] = await Promise.all([
      readCodeHash(context, token, blockNumber),
      readStoredAddress(context, token, ERC1967_IMPLEMENTATION_SLOT, blockNumber),
      readStoredAddress(context, token, ERC1967_ADMIN_SLOT, blockNumber),
    ]);
    const implementationCodeHash = await readCodeHash(context, implementation, blockNumber);

    const [defaultAdminRole, minterRole, pauserRole, clawbackerRole, upgraderRole] = await Promise.all([
      client.readContract({ address: token, abi: tokenAbi, functionName: "DEFAULT_ADMIN_ROLE", blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "MINTER_ROLE", blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "PAUSER_ROLE", blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "CLAWBACKER_ROLE", blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "UPGRADER_ROLE", blockNumber }),
    ]);

    const [
      minterAdmin,
      pauserAdmin,
      clawbackerAdmin,
      upgraderAdmin,
      minterHasRole,
      nttHasMinterRole,
      roleAdminHasRole,
      upgraderHasRole,
      pauserHasPauseRole,
      pauserHasClawbackRole,
      nttGatewayOwner,
      minterMs,
      roleAdminMs,
      upgraderMs,
      pauserMs,
    ] = await Promise.all([
      client.readContract({ address: token, abi: tokenAbi, functionName: "getRoleAdmin", args: [minterRole], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "getRoleAdmin", args: [pauserRole], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "getRoleAdmin", args: [clawbackerRole], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "getRoleAdmin", args: [upgraderRole], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "hasRole", args: [minterRole, minter], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "hasRole", args: [minterRole, nttManager], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "hasRole", args: [defaultAdminRole, roleAdmin], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "hasRole", args: [upgraderRole, upgrader], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "hasRole", args: [pauserRole, pauser], blockNumber }),
      client.readContract({ address: token, abi: tokenAbi, functionName: "hasRole", args: [clawbackerRole, pauser], blockNumber }),
      client.readContract({ address: nttGateway, abi: ownableAbi, functionName: "owner", blockNumber }),
      readMultiSign(context, minter, blockNumber),
      readMultiSign(context, roleAdmin, blockNumber),
      readMultiSign(context, upgrader, blockNumber),
      readMultiSign(context, pauser, blockNumber),
    ]);

    return {
      token: token.toLowerCase(),
      proxyCodeHash,
      implementation,
      implementationCodeHash,
      adminSlot,
      roles: {
        DEFAULT_ADMIN_ROLE: defaultAdminRole.toLowerCase(),
        MINTER_ROLE: minterRole.toLowerCase(),
        PAUSER_ROLE: pauserRole.toLowerCase(),
        CLAWBACKER_ROLE: clawbackerRole.toLowerCase(),
        UPGRADER_ROLE: upgraderRole.toLowerCase(),
      },
      roleAdmins: {
        MINTER_ROLE: minterAdmin.toLowerCase(),
        PAUSER_ROLE: pauserAdmin.toLowerCase(),
        CLAWBACKER_ROLE: clawbackerAdmin.toLowerCase(),
        UPGRADER_ROLE: upgraderAdmin.toLowerCase(),
      },
      hasRole: {
        minter: minterHasRole,
        nttMinter: nttHasMinterRole,
        roleAdmin: roleAdminHasRole,
        upgrader: upgraderHasRole,
        pauser: pauserHasPauseRole,
        clawbacker: pauserHasClawbackRole,
      },
      nttGatewayOwner: nttGatewayOwner.toLowerCase(),
      controllers: {
        minter: minterMs,
        roleAdmin: roleAdminMs,
        upgrader: upgraderMs,
        pauser: pauserMs,
      },
    };
  });
}

function readCurvePool(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `rlusd:1:${blockNumber}:curve-pool`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const pool = scenarioSourceAddress(context.record, "curve-rlusd-usdc");
    const token = scenarioSourceAddress(context.record, "rlusd-token");
    const [coin0, coin1, balance0, balance1] = await Promise.all([
      client.readContract({ address: pool, abi: curveAbi, functionName: "coins", args: [0n], blockNumber }),
      client.readContract({ address: pool, abi: curveAbi, functionName: "coins", args: [1n], blockNumber }),
      client.readContract({ address: pool, abi: curveAbi, functionName: "balances", args: [0n], blockNumber }),
      client.readContract({ address: pool, abi: curveAbi, functionName: "balances", args: [1n], blockNumber }),
    ]);
    const usdcIsZero = coin0.toLowerCase() === USDC && coin1.toLowerCase() === token.toLowerCase();
    const rlusdIsZero = coin0.toLowerCase() === token.toLowerCase() && coin1.toLowerCase() === USDC;
    if (!usdcIsZero && !rlusdIsZero) {
      return { validPair: false as const, coins: [coin0, coin1] };
    }
    const rlusdIdx = rlusdIsZero ? 0n : 1n;
    const usdcIdx = usdcIsZero ? 0n : 1n;
    const usdcBalance = usdcIsZero ? balance0 : balance1;
    const quote10M = await client.readContract({
      address: pool,
      abi: curveAbi,
      functionName: "get_dy",
      args: [rlusdIdx, usdcIdx, 10_000_000n * 10n ** 18n],
      blockNumber,
    });
    return { validPair: true as const, coins: [coin0, coin1], usdcBalance, quote10M };
  });
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "minter-uncapped-zero-delay",
    label: "Ethereum MINTER_ROLE MultiSign retains <=2-signature uncapped immediate mint",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await readTokenControlPlane(context, blockNumber);
      const token = scenarioSourceAddress(context.record, "rlusd-token");
      const minter = scenarioSourceAddress(context.record, "minter-multisig");
      const mintData = encodeFunctionData({
        abi: tokenAbi,
        functionName: "mint",
        args: [PROBE_ACCOUNT, 10_000_000_000n * 10n ** 18n],
      });
      const mintSimulation = await simulateCall(context, minter, token, mintData, blockNumber);
      const minSigs = plane.controllers.minter.minSignatures;
      const holds =
        plane.roles.MINTER_ROLE === EXPECTED_ROLES.MINTER_ROLE &&
        plane.hasRole.minter &&
        minSigs !== null &&
        minSigs <= 2 &&
        mintSimulation === "call succeeded";
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          minterRoleHash: plane.roles.MINTER_ROLE,
          hasMinterRole: plane.hasRole.minter,
          minterQuorum: plane.controllers.minter.quorum,
          minterSignerCount: plane.controllers.minter.signerCount,
          minSignatures: minSigs,
          mint10BSimulation: mintSimulation,
        },
        recorded: {
          minterRoleHash: EXPECTED_ROLES.MINTER_ROLE,
          hasMinterRole: true,
          minSignaturesMax: 2,
          mint10BSimulation: "call succeeded",
        },
        reason:
          "Tests the path-breaking condition (<=2-signature uncapped immediate mint from the Ethereum MINTER_ROLE MultiSign) independently of routine signer rotation.",
      };
    },
  },
  {
    id: "shared-admin-upgrader-quorum",
    label: "Ethereum DEFAULT_ADMIN_ROLE and UPGRADER_ROLE share a <=3-signature zero-delay route",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const plane = await readTokenControlPlane(context, blockNumber);
      const token = scenarioSourceAddress(context.record, "rlusd-token");
      const roleAdmin = scenarioSourceAddress(context.record, "role-admin-multisig");
      const upgrader = scenarioSourceAddress(context.record, "upgrader-multisig");

      const grantData = encodeFunctionData({
        abi: tokenAbi,
        functionName: "grantRole",
        args: [EXPECTED_ROLES.MINTER_ROLE, PROBE_ACCOUNT],
      });
      const upgradeData = encodeFunctionData({
        abi: tokenAbi,
        functionName: "upgradeToAndCall",
        args: [plane.implementation, "0x"],
      });
      const [grantSimulation, upgradeSimulation] = await Promise.all([
        simulateCall(context, roleAdmin, token, grantData, blockNumber),
        simulateCall(context, upgrader, token, upgradeData, blockNumber),
      ]);

      const roleAdminsAllDefault = Object.values(plane.roleAdmins).every(
        (adminRole) => adminRole === EXPECTED_ROLES.DEFAULT_ADMIN_ROLE,
      );
      const sharedThreeSigReachable = canSharedSubsetReachBothQuorums(
        plane.controllers.roleAdmin,
        plane.controllers.upgrader,
        3,
      );
      const holds =
        plane.adminSlot === zeroAddress &&
        plane.hasRole.roleAdmin &&
        plane.hasRole.upgrader &&
        roleAdminsAllDefault &&
        sharedThreeSigReachable &&
        grantSimulation === "call succeeded" &&
        upgradeSimulation === "call succeeded";

      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          uupsAdminSlotZero: plane.adminSlot === zeroAddress,
          hasDefaultAdminRole: plane.hasRole.roleAdmin,
          hasUpgraderRole: plane.hasRole.upgrader,
          roleAdminsAllDefault,
          sharedThreeSigReachable,
          grantRoleSimulation: grantSimulation,
          upgradeToAndCallSimulation: upgradeSimulation,
        },
        recorded: {
          uupsAdminSlotZero: true,
          hasDefaultAdminRole: true,
          hasUpgraderRole: true,
          roleAdminsAllDefault: true,
          sharedThreeSigReachable: true,
          grantRoleSimulation: "call succeeded",
          upgradeToAndCallSimulation: "call succeeded",
        },
        reason:
          "Tests that <=3 shared weighted signatures still clear both DEFAULT_ADMIN_ROLE and UPGRADER_ROLE quorums with zero on-chain delay.",
      };
    },
  },
  {
    id: "token-implementation-pin",
    label: "Ethereum RLUSD proxy runtime, EIP-1967 implementation address and implementation runtime",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const [current, baseline] = await Promise.all([
        readTokenControlPlane(context, blockNumber),
        readTokenControlPlane(context, baselineBlock(context)),
      ]);
      const pick = (plane: Awaited<ReturnType<typeof readTokenControlPlane>>) => ({
        proxyCodeHash: plane.proxyCodeHash,
        implementation: plane.implementation,
        implementationCodeHash: plane.implementationCodeHash,
        adminSlot: plane.adminSlot,
      });
      return compare(
        pick(current),
        pick(baseline),
        "Any proxy or implementation runtime change requires fresh source review of mint, pause, clawback and upgrade paths.",
      );
    },
  },
  {
    id: "multisig-rosters",
    label: "Ethereum RLUSD MultiSign controller runtimes, quorums, signer rosters and NTT gateway owner",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const [current, baseline] = await Promise.all([
        readTokenControlPlane(context, blockNumber),
        readTokenControlPlane(context, baselineBlock(context)),
      ]);
      const pick = (plane: Awaited<ReturnType<typeof readTokenControlPlane>>) => ({
        roles: plane.roles,
        hasRole: plane.hasRole,
        nttGatewayOwner: plane.nttGatewayOwner,
        controllers: plane.controllers,
      });
      return compare(
        pick(current),
        pick(baseline),
        "Controller runtime, quorum, weight or signer rotation requires a re-pin even when the path-breaking thresholds still hold.",
      );
    },
  },
  transparencyDocumentWatch(
    "redemption-and-reserve-terms",
    "RLUSD User Terms, Deloitte reserve examination and Ripple transparency page",
    [
      { sourceId: "rlusd-terms", publisher: "Ripple Custody & Trust Co." },
      { sourceId: "reserve-examination", publisher: "Deloitte / Ripple" },
      { sourceId: TRANSPARENCY_SOURCE, publisher: "Ripple" },
    ],
    "Re-read Sections 2.1 (Customer-only redemption and RNTB collateral trustee), 2.2 (suspension), 11.5 (freezing and burning) and 11.7 (no deposit insurance) when rlusd-terms changes. The transparency page strips only its live circulating/reserve balance counter, so a newly linked monthly attestation report reads changed: open it and repoint reserve-examination.",
  ),
  {
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Ethereum token supply" },
    id: "rlusd-ethereum-supply",
    label: "Ethereum RLUSD totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const supply = await client.readContract({
        address: scenarioSourceAddress(context.record, "rlusd-token"),
        abi: tokenAbi,
        functionName: "totalSupply",
        blockNumber,
      });
      return comparePublished(supply, recordedFigure(context, "Ethereum token supply"), 18);
    },
  },
  {
    kind: "figure",
    recordField: { collection: "keyFigures", label: "USDC for 10M RLUSD on Curve" },
    id: "rlusd-curve-10m-quote",
    label: "Curve RLUSD/USDC static 10M RLUSD sale quote",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const pool = await readCurvePool(context, blockNumber);
      if (!pool.validPair) {
        return {
          verdict: "changed",
          observed: pool.coins,
          recorded: [USDC, scenarioSourceAddress(context.record, "rlusd-token")],
          reason: "Recorded Curve RLUSD/USDC pool token pair changed",
        };
      }
      return comparePublished(pool.quote10M, recordedFigure(context, "USDC for 10M RLUSD on Curve"), 6);
    },
  },
  {
    kind: "figure",
    recordField: { collection: "exposure", label: "Curve RLUSD/USDC pool" },
    id: "rlusd-curve-usdc-depth",
    label: "Curve RLUSD/USDC pool USDC balance",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const pool = await readCurvePool(context, blockNumber);
      if (!pool.validPair) {
        return {
          verdict: "changed",
          observed: pool.coins,
          recorded: [USDC, scenarioSourceAddress(context.record, "rlusd-token")],
          reason: "Recorded Curve RLUSD/USDC pool token pair changed",
        };
      }
      const figure = recordedExposure(context, "Curve RLUSD/USDC pool", /holds (\d+\.\d+M) USDC/);
      return comparePublished(pool.usdcBalance, figure, 6);
    },
  },
  {
    kind: "observation",
    id: "rlusd-pause-and-clawback",
    label: "Ethereum RLUSD pause state and PAUSER_ROLE/CLAWBACKER_ROLE containment probes",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const token = scenarioSourceAddress(context.record, "rlusd-token");
      const pauser = scenarioSourceAddress(context.record, "pauser-multisig");
      const curvePool = scenarioSourceAddress(context.record, "curve-rlusd-usdc");
      const [paused, pauseSim, pauseAccountsSim, clawbackSim] = await Promise.all([
        client.readContract({ address: token, abi: tokenAbi, functionName: "paused", blockNumber }),
        simulateCall(context, pauser, token, encodeFunctionData({ abi: tokenAbi, functionName: "pause" }), blockNumber),
        simulateCall(
          context,
          pauser,
          token,
          encodeFunctionData({ abi: tokenAbi, functionName: "pauseAccounts", args: [[PROBE_ACCOUNT]] }),
          blockNumber,
        ),
        simulateCall(
          context,
          pauser,
          token,
          encodeFunctionData({ abi: tokenAbi, functionName: "clawback", args: [curvePool, 10n ** 18n] }),
          blockNumber,
        ),
      ]);
      return compare(
        { paused, pauseSim, pauseAccountsSim, clawbackSim },
        { paused: false, pauseSim: "call succeeded", pauseAccountsSim: "call succeeded", clawbackSim: "call succeeded" },
        "Verifies the 2-of-22 pauser/clawbacker MultiSign can immediately pause transfers, freeze accounts or claw back tokens directly without pausing first.",
      );
    },
  },
  {
    kind: "observation",
    id: "rlusd-ntt-mint-path",
    label: "Ethereum Wormhole NTT Manager burning-mode configuration",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const ntt = scenarioSourceAddress(context.record, "ntt-manager");
      const token = scenarioSourceAddress(context.record, "rlusd-token");
      const gateway = scenarioSourceAddress(context.record, "ntt-gateway");
      const [nttToken, mode, threshold, isPaused, owner, pauser, rateLimitDuration, outboundCapacity] =
        await Promise.all([
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "token", blockNumber }),
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "mode", blockNumber }),
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "getThreshold", blockNumber }),
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "isPaused", blockNumber }),
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "owner", blockNumber }),
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "pauser", blockNumber }),
          client.readContract({ address: ntt, abi: nttManagerAbi, functionName: "rateLimitDuration", blockNumber }),
          client.readContract({
            address: ntt,
            abi: nttManagerAbi,
            functionName: "getCurrentOutboundCapacity",
            blockNumber,
          }),
        ]);
      const holds =
        nttToken.toLowerCase() === token.toLowerCase() &&
        Number(mode) === 1 &&
        Number(threshold) === 1 &&
        !isPaused &&
        owner.toLowerCase() === gateway.toLowerCase() &&
        pauser.toLowerCase() === gateway.toLowerCase() &&
        Number(rateLimitDuration) === 86400;
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          token: nttToken.toLowerCase(),
          mode: Number(mode),
          threshold: Number(threshold),
          isPaused,
          owner: owner.toLowerCase(),
          pauser: pauser.toLowerCase(),
          rateLimitDuration: Number(rateLimitDuration),
          outboundCapacityRlusd: formatUnits(outboundCapacity, 18),
        },
        recorded: {
          token: token.toLowerCase(),
          mode: 1,
          threshold: 1,
          isPaused: false,
          owner: gateway.toLowerCase(),
          pauser: gateway.toLowerCase(),
          rateLimitDuration: 86400,
        },
        reason:
          "Tracks the secondary Ethereum Wormhole NTT MINTER_ROLE path owned by NttProxyOwner (controlled by the RLUSD upgrader MultiSign).",
      };
    },
  },
];

export default checks;
