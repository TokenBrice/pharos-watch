import { formatUnits, keccak256, parseAbi, toHex, zeroAddress, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import type { ScenarioCheck, ScenarioCheckContext, ScenarioCheckValue, ScenarioCheckVerdict } from "./context";
import { memoizeRead, requireScenarioChain, scenarioDocumentWatch, scenarioSourceAddress } from "./context";

const guardSlot = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const moduleGuardSlot = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947";
const singletonSlot = toHex(0n, { size: 32 });
const sentinel = "0x0000000000000000000000000000000000000001";
const fullWordHex = /^0x[0-9a-fA-F]{64}$/;

const abi = parseAbi([
  "function implementation() view returns (address)",
  "function proxyOwner() view returns (address)",
  "function pendingProxyOwner() view returns (address)",
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function proofOfReserveEnabled() view returns (bool)",
  "function chainReserveFeed() view returns (address)",
  "function chainReserveHeartbeat() view returns (uint256)",
  "function token() view returns (address)",
  "function mintKey() view returns (address)",
  "function mintPaused() view returns (bool)",
  "function instantMintPool() view returns (uint256)",
  "function instantMintThreshold() view returns (uint256)",
  "function instantMintLimit() view returns (uint256)",
  "function ratifiedMintPool() view returns (uint256)",
  "function multiSigMintPool() view returns (uint256)",
  "function registry() view returns (address)",
  "function proofOfReserveEnabler() view returns (address)",
  "function fastPause() view returns (address)",
  "function PAUSED_IMPLEMENTATION() view returns (address)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address,uint256) view returns (address[],address)",
  "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
]);

function compare(observed: ScenarioCheckValue, recorded: ScenarioCheckValue, reason?: string) {
  return {
    verdict: JSON.stringify(observed) === JSON.stringify(recorded) ? "holds" as const : "changed" as const,
    observed,
    recorded,
    reason,
  };
}

function baselineBlock(context: ScenarioCheckContext, sourceId: string): bigint {
  const source = context.record.sources.find((entry) => entry.id === sourceId);
  if (source?.block === undefined) throw new Error(`TUSD ${sourceId} evidence block is missing`);
  return BigInt(source.block);
}

async function readStorageWord(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const value = await client.getStorageAt({ address, slot, blockNumber });
  if (!value || !fullWordHex.test(value)) {
    throw new Error(`Storage word unavailable at ${address}, chain ${chainId}, slot ${slot}, block ${blockNumber}`);
  }
  return value.toLowerCase() as Hex;
}

async function readStoredAddress(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  slot: Hex,
  blockNumber: bigint,
): Promise<Address> {
  const word = await readStorageWord(context, chainId, address, slot, blockNumber);
  return `0x${word.slice(-40)}`;
}

async function readCodeHash(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  blockNumber: bigint,
): Promise<Hex> {
  const { client } = requireScenarioChain(context, chainId);
  const code = await client.getBytecode({ address, blockNumber });
  if (typeof code !== "string" || code === "0x" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
    throw new Error(`No valid contract code at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return keccak256(code as Hex);
}

async function readCodeBytes(
  context: ScenarioCheckContext,
  chainId: number,
  address: Address,
  blockNumber: bigint,
): Promise<number> {
  const { client } = requireScenarioChain(context, chainId);
  // viem maps valid eth_getCode "0x" to undefined; reject null and malformed results as unavailable.
  const code = await client.getBytecode({ address, blockNumber });
  if (code === undefined || code === "0x") return 0;
  if (typeof code !== "string" || code.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(code)) {
    throw new Error(`Malformed or missing bytecode at ${address}, chain ${chainId}, block ${blockNumber}`);
  }
  return (code.length - 2) / 2;
}

async function readSafeState(
  context: ScenarioCheckContext,
  chainId: number,
  safe: Address,
  blockNumber: bigint,
) {
  const { client } = requireScenarioChain(context, chainId);
  const threshold = await client.readContract({ address: safe, abi, functionName: "getThreshold", blockNumber });
  if (threshold < 1n) throw new Error(`Safe ${safe} on chain ${chainId} returned invalid threshold ${threshold}`);
  const owners = await client.readContract({ address: safe, abi, functionName: "getOwners", blockNumber });
  if (owners.length === 0) throw new Error(`Safe ${safe} on chain ${chainId} returned an empty owner list`);
  const guard = await readStorageWord(context, chainId, safe, guardSlot, blockNumber);
  const moduleGuard = await readStorageWord(context, chainId, safe, moduleGuardSlot, blockNumber);
  const modules: string[] = [];
  let cursor: Address = sentinel;
  const seen = new Set<string>();
  do {
    if (seen.has(cursor.toLowerCase())) throw new Error(`Safe module pagination cycles at ${safe} on chain ${chainId}`);
    seen.add(cursor.toLowerCase());
    const [page, next] = await client.readContract({
      address: safe, abi, functionName: "getModulesPaginated", args: [cursor, 100n], blockNumber,
    });
    modules.push(...page.map((entry) => entry.toLowerCase()));
    cursor = next;
  } while (cursor.toLowerCase() !== sentinel);
  const singleton = await readStoredAddress(context, chainId, safe, singletonSlot, blockNumber);
  const ownerStates: { address: string; codeBytes: number }[] = [];
  for (const owner of [...owners].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))) {
    ownerStates.push({
      address: owner.toLowerCase(),
      codeBytes: await readCodeBytes(context, chainId, owner, blockNumber),
    });
  }
  return {
    safe: safe.toLowerCase(),
    threshold: threshold.toString(),
    ownerCount: owners.length,
    owners: ownerStates,
    modules: modules.sort(),
    guard,
    moduleGuard,
    safeCodeHash: await readCodeHash(context, chainId, safe, blockNumber),
    singleton: singleton.toLowerCase(),
    singletonCodeHash: await readCodeHash(context, chainId, singleton, blockNumber),
  };
}

function readDeploymentState(context: ScenarioCheckContext, chainId: 1 | 56, blockNumber: bigint) {
  return memoizeRead(context, `tusd:deployment:${chainId}:${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context, chainId);
    const token = scenarioSourceAddress(context.record, chainId === 1 ? "eth-token" : "bsc-token");
    const recordedController = scenarioSourceAddress(context.record, chainId === 1 ? "eth-controller" : "bsc-controller");
    const recordedSafe = scenarioSourceAddress(context.record, chainId === 1 ? "eth-owner-safe" : "bsc-owner-safe");

    const [
      tokenImpl,
      tokenProxyOwner,
      tokenPendingProxyOwner,
      tokenOwner,
      tokenPendingOwner,
      porEnabled,
      porFeed,
      porHeartbeat,
      tokenCodeHash,
    ] = await Promise.all([
      client.readContract({ address: token, abi, functionName: "implementation", blockNumber }),
      client.readContract({ address: token, abi, functionName: "proxyOwner", blockNumber }),
      client.readContract({ address: token, abi, functionName: "pendingProxyOwner", blockNumber }),
      client.readContract({ address: token, abi, functionName: "owner", blockNumber }),
      client.readContract({ address: token, abi, functionName: "pendingOwner", blockNumber }),
      client.readContract({ address: token, abi, functionName: "proofOfReserveEnabled", blockNumber }),
      client.readContract({ address: token, abi, functionName: "chainReserveFeed", blockNumber }),
      client.readContract({ address: token, abi, functionName: "chainReserveHeartbeat", blockNumber }),
      readCodeHash(context, chainId, token, blockNumber),
    ]);
    const tokenImplCodeHash = await readCodeHash(context, chainId, tokenImpl, blockNumber);

    const controller = tokenOwner;
    const controllerMatchesRecorded = controller.toLowerCase() === recordedController.toLowerCase();
    const controllerCodeBytes = await readCodeBytes(context, chainId, controller, blockNumber);
    if (controllerCodeBytes === 0) {
      throw new Error(`Controller ${controller} on chain ${chainId} has no contract code at block ${blockNumber}`);
    }

    const [
      controllerImpl,
      controllerProxyOwner,
      controllerPendingProxyOwner,
      controllerOwner,
      controllerPendingOwner,
      controllerToken,
      mintKey,
      mintPaused,
      instantMintPool,
      instantMintThreshold,
      instantMintLimit,
      ratifiedMintPool,
      multiSigMintPool,
      registry,
      pausedImpl,
      porEnabler,
      controllerCodeHash,
    ] = await Promise.all([
      client.readContract({ address: controller, abi, functionName: "implementation", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "proxyOwner", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "pendingProxyOwner", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "owner", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "pendingOwner", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "token", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "mintKey", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "mintPaused", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "instantMintPool", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "instantMintThreshold", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "instantMintLimit", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "ratifiedMintPool", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "multiSigMintPool", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "registry", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "PAUSED_IMPLEMENTATION", blockNumber }),
      client.readContract({ address: controller, abi, functionName: "proofOfReserveEnabler", blockNumber }),
      readCodeHash(context, chainId, controller, blockNumber),
    ]);
    const [controllerImplCodeHash, mintKeyCodeBytes, registryOwner] = await Promise.all([
      readCodeHash(context, chainId, controllerImpl, blockNumber),
      readCodeBytes(context, chainId, mintKey, blockNumber),
      client.readContract({ address: registry, abi, functionName: "owner", blockNumber }),
    ]);

    const fastPause = chainId === 1
      ? await client.readContract({ address: controller, abi, functionName: "fastPause", blockNumber })
      : null;

    const ownerSafeState = controllerOwner.toLowerCase() === recordedSafe.toLowerCase()
      ? await readSafeState(context, chainId, controllerOwner, blockNumber)
      : null;

    const porEnablerState = chainId === 1 && porEnabler !== zeroAddress
      ? await readSafeState(context, chainId, porEnabler, blockNumber)
      : null;

    return {
      chainId,
      token: token.toLowerCase(),
      tokenCodeHash,
      tokenImpl: tokenImpl.toLowerCase(),
      tokenImplCodeHash,
      tokenProxyOwner: tokenProxyOwner.toLowerCase(),
      tokenPendingProxyOwner: tokenPendingProxyOwner.toLowerCase(),
      tokenOwner: tokenOwner.toLowerCase(),
      tokenPendingOwner: tokenPendingOwner.toLowerCase(),
      porEnabled,
      porFeed: porFeed.toLowerCase(),
      porHeartbeat: porHeartbeat.toString(),
      controller: controller.toLowerCase(),
      controllerMatchesRecorded,
      controllerCodeHash,
      controllerImpl: controllerImpl.toLowerCase(),
      controllerImplCodeHash,
      controllerProxyOwner: controllerProxyOwner.toLowerCase(),
      controllerPendingProxyOwner: controllerPendingProxyOwner.toLowerCase(),
      controllerOwner: controllerOwner.toLowerCase(),
      controllerPendingOwner: controllerPendingOwner.toLowerCase(),
      controllerToken: controllerToken.toLowerCase(),
      mintKey: mintKey.toLowerCase(),
      mintKeyCodeBytes,
      mintPaused,
      instantMintPool: instantMintPool.toString(),
      instantMintThreshold: instantMintThreshold.toString(),
      instantMintLimit: instantMintLimit.toString(),
      ratifiedMintPool: ratifiedMintPool.toString(),
      multiSigMintPool: multiSigMintPool.toString(),
      registry: registry.toLowerCase(),
      registryOwner: registryOwner.toLowerCase(),
      pausedImpl: pausedImpl.toLowerCase(),
      fastPause: fastPause ? fastPause.toLowerCase() : null,
      porEnabler: porEnabler.toLowerCase(),
      porEnablerState,
      ownerSafeState,
    };
  });
}

function readPorFeedSnapshot(context: ScenarioCheckContext, blockNumber: bigint) {
  return memoizeRead(context, `tusd:por-feed:1:${blockNumber}`, async () => {
    const { client } = requireScenarioChain(context, 1);
    const feed = scenarioSourceAddress(context.record, "eth-por-feed");
    const token = scenarioSourceAddress(context.record, "eth-token");
    const [roundData, feedDecimals, supply, tokenDecimals] = await Promise.all([
      client.readContract({ address: feed, abi, functionName: "latestRoundData", blockNumber }),
      client.readContract({ address: feed, abi, functionName: "decimals", blockNumber }),
      client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber }),
      client.readContract({ address: token, abi, functionName: "decimals", blockNumber }),
    ]);
    const answer = roundData[1];
    if (answer <= 0n) throw new Error(`Ethereum TUSD PoR feed ${feed} returned non-positive reserve ${answer}`);
    return {
      feed: feed.toLowerCase(),
      decimals: Number(feedDecimals),
      answerRaw: answer.toString(),
      answerFormatted: formatUnits(answer, Number(feedDecimals)),
      updatedAt: roundData[3].toString(),
      ethSupplyRaw: supply.toString(),
      ethSupplyFormatted: formatUnits(supply, Number(tokenDecimals)),
      headroomAboveEthSupply: answer > supply,
    };
  });
}

function checkControllerSafePath(
  observed: Awaited<ReturnType<typeof readDeploymentState>>,
  recorded: Awaited<ReturnType<typeof readDeploymentState>>,
  chainLabel: string,
): Extract<ScenarioCheckVerdict, { verdict: "holds" | "changed" }> {
  const safe = observed.ownerSafeState;
  const recordedSafe = recorded.ownerSafeState;
  if (!safe || !recordedSafe) {
    return {
      verdict: "changed",
      observed: { controllerOwner: observed.controllerOwner, controllerProxyOwner: observed.controllerProxyOwner },
      recorded: { controllerOwner: recorded.controllerOwner, controllerProxyOwner: recorded.controllerProxyOwner },
      reason: `${chainLabel} controller ownership left the reviewed 2-of-3 Safe; review the new authority for timelocks or threshold changes.`,
    };
  }
  const intact =
    observed.tokenOwner === observed.controller &&
    observed.tokenProxyOwner === observed.controller &&
    observed.controllerOwner === observed.controllerProxyOwner &&
    observed.controllerCodeHash === recorded.controllerCodeHash &&
    observed.controllerImplCodeHash === recorded.controllerImplCodeHash &&
    observed.tokenCodeHash === recorded.tokenCodeHash &&
    observed.tokenImplCodeHash === recorded.tokenImplCodeHash &&
    safe.safeCodeHash === recordedSafe.safeCodeHash &&
    safe.singletonCodeHash === recordedSafe.singletonCodeHash &&
    BigInt(safe.threshold) <= 2n &&
    safe.guard === zeroHash &&
    safe.moduleGuard === zeroHash;
  return {
    verdict: intact ? "holds" : "changed",
    observed: {
      threshold: safe.threshold,
      ownerCount: safe.ownerCount,
      guard: safe.guard,
      moduleGuard: safe.moduleGuard,
      tokenOwner: observed.tokenOwner,
      tokenProxyOwner: observed.tokenProxyOwner,
      controllerOwner: observed.controllerOwner,
      controllerProxyOwner: observed.controllerProxyOwner,
      registryOwner: observed.registryOwner,
    },
    recorded: {
      maximumThreshold: "2",
      guard: zeroHash,
      moduleGuard: zeroHash,
      tokenOwner: recorded.tokenOwner,
      tokenProxyOwner: recorded.tokenProxyOwner,
      controllerOwner: recorded.controllerOwner,
      controllerProxyOwner: recorded.controllerProxyOwner,
      registryOwner: recorded.registryOwner,
    },
    reason: intact
      ? undefined
      : `${chainLabel} controller or Safe authority changed; review threshold, guard, or timelock enforcement.`,
  };
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "eth-controller-safe-quorum-and-guard",
    label: "Ethereum 2-of-3 controller Safe quorum, guard, and proxy-upgrade route",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, "eth-token");
      const [observed, recorded] = await Promise.all([
        readDeploymentState(context, 1, blockNumber),
        readDeploymentState(context, 1, baseline),
      ]);
      return checkControllerSafePath(observed, recorded, "Ethereum");
    },
  },
  {
    id: "eth-por-enforced-immutable",
    label: "Ethereum Proof-of-Reserve disable/feed-override route and multi-chain reserve headroom",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, "eth-token");
      const [observed, recorded, porObserved] = await Promise.all([
        readDeploymentState(context, 1, blockNumber),
        readDeploymentState(context, 1, baseline),
        readPorFeedSnapshot(context, blockNumber),
      ]);
      const routeIntact =
        observed.tokenImplCodeHash === recorded.tokenImplCodeHash &&
        observed.controllerImplCodeHash === recorded.controllerImplCodeHash &&
        observed.tokenOwner === observed.controller &&
        observed.porFeed === recorded.porFeed &&
        porObserved.headroomAboveEthSupply;
      return {
        verdict: routeIntact ? "holds" : "changed",
        observed: {
          porEnabled: observed.porEnabled,
          porFeed: observed.porFeed,
          porEnabler: observed.porEnabler,
          porEnablerThreshold: observed.porEnablerState?.threshold ?? null,
          tokenImpl: observed.tokenImpl,
          controllerImpl: observed.controllerImpl,
          headroomAboveEthSupply: porObserved.headroomAboveEthSupply,
        },
        recorded: {
          porEnabled: recorded.porEnabled,
          porFeed: recorded.porFeed,
          porEnabler: recorded.porEnabler,
          porEnablerThreshold: recorded.porEnablerState?.threshold ?? null,
          tokenImpl: recorded.tokenImpl,
          controllerImpl: recorded.controllerImpl,
          headroomAboveEthSupply: true,
        },
        reason: routeIntact
          ? undefined
          : "Ethereum Proof-of-Reserve implementation, feed address, or reserve headroom changed; review whether PoR enforcement became immutable.",
      };
    },
  },
  {
    id: "bsc-safe-quorum-and-por",
    label: "BNB Chain 2-of-3 controller Safe quorum, guard, and disabled Proof-of-Reserve state",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 56);
      const baseline = baselineBlock(context, "bsc-token");
      const [observed, recorded] = await Promise.all([
        readDeploymentState(context, 56, blockNumber),
        readDeploymentState(context, 56, baseline),
      ]);
      const safeVerdict = checkControllerSafePath(observed, recorded, "BNB Chain");
      if (safeVerdict.verdict === "changed") return safeVerdict;
      const porStillDisabled = !observed.porEnabled && observed.porFeed === zeroAddress;
      const safeObserved = safeVerdict.observed as Record<string, ScenarioCheckValue>;
      const safeRecorded = safeVerdict.recorded as Record<string, ScenarioCheckValue>;
      return {
        verdict: porStillDisabled ? "holds" : "changed",
        observed: { ...safeObserved, porEnabled: observed.porEnabled, porFeed: observed.porFeed },
        recorded: { ...safeRecorded, porEnabled: false, porFeed: zeroAddress },
        reason: porStillDisabled
          ? undefined
          : "BNB Chain enabled a Proof-of-Reserve feed or flag; review whether it binds owner mints immutably.",
      };
    },
  },
  {
    id: "bsc-mintkey-instant-mint",
    label: "BNB Chain single-EOA mintKey active instant-mint pool without PoR",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 56);
      const observed = await readDeploymentState(context, 56, blockNumber);
      const activePool = BigInt(observed.instantMintPool) > 0n && BigInt(observed.instantMintThreshold) > 0n;
      const holds = observed.mintKeyCodeBytes === 0 && !observed.mintPaused && !observed.porEnabled && activePool;
      return {
        verdict: holds ? "holds" : "changed",
        observed: {
          mintKey: observed.mintKey,
          mintKeyCodeBytes: observed.mintKeyCodeBytes,
          mintPaused: observed.mintPaused,
          porEnabled: observed.porEnabled,
          instantMintPool: observed.instantMintPool,
          instantMintThreshold: observed.instantMintThreshold,
        },
        recorded: {
          mintKeyCodeBytes: 0,
          mintPaused: false,
          porEnabled: false,
          activeInstantMintPool: true,
        },
        reason: holds
          ? undefined
          : "BNB Chain single-EOA instant-mint path was paused, emptied, moved to a contract, or gated by Proof of Reserve.",
      };
    },
  },
  ...([1, 56] as const).map((chainId): ScenarioCheck => {
    const chainLabel = chainId === 1 ? "Ethereum" : "BNB Chain";
    const sourceId = chainId === 1 ? "eth-token" : "bsc-token";
    return {
      id: "evm-signer-and-code-pins",
      label: `${chainLabel} Safe signers, controller pools, registry, and bytecode pins`,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context, chainId);
        const baseline = baselineBlock(context, sourceId);
        const [observed, recorded] = await Promise.all([
          readDeploymentState(context, chainId, blockNumber),
          readDeploymentState(context, chainId, baseline),
        ]);
        return compare(observed, recorded);
      },
    };
  }),
  {
    id: "eth-contract-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "Ethereum contract supply" },
    label: "Ethereum TUSD totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 1);
      const token = scenarioSourceAddress(context.record, "eth-token");
      const baseline = baselineBlock(context, "eth-token");
      const read = async (at: bigint) => {
        const [supply, decimals] = await Promise.all([
          client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber: at }),
          client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at }),
        ]);
        return formatUnits(supply, Number(decimals));
      };
      return compare(await read(blockNumber), await read(baseline));
    },
  },
  {
    id: "bsc-contract-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "BNB Chain contract supply" },
    label: "BNB Chain TUSD totalSupply",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context, 56);
      const token = scenarioSourceAddress(context.record, "bsc-token");
      const baseline = baselineBlock(context, "bsc-token");
      const read = async (at: bigint) => {
        const [supply, decimals] = await Promise.all([
          client.readContract({ address: token, abi, functionName: "totalSupply", blockNumber: at }),
          client.readContract({ address: token, abi, functionName: "decimals", blockNumber: at }),
        ]);
        return formatUnits(supply, Number(decimals));
      };
      return compare(await read(blockNumber), await read(baseline));
    },
  },
  {
    id: "eth-por-feed-reserves",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "Chainlink PoR reported reserves" },
    label: "Ethereum Chainlink TUSD PoR reported reserve figure",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context, 1);
      const baseline = baselineBlock(context, "eth-por-feed");
      const [observed, recorded] = await Promise.all([
        readPorFeedSnapshot(context, blockNumber),
        readPorFeedSnapshot(context, baseline),
      ]);
      return compare(observed.answerFormatted, recorded.answerFormatted);
    },
  },
  scenarioDocumentWatch(
    "reserve-liquidity-and-litigation-resolved",
    "TrueUSD transparency portal and DIFC Courts freezing-order record",
    [
      { sourceId: "tusd-transparency", publisher: "TrueUSD / Techteryx" },
      { sourceId: "difc-order-2026", publisher: "DIFC Courts" },
    ],
    "Review the latest daily Moore CPA ISAE 3000 report linked from tusd.io/transparency and DIFC Courts docket DEC 001/2025 to verify whether FDT fund illiquidity, litigation, and freezing orders are resolved.",
  ),
  scenarioDocumentWatch(
    "universal-direct-redemption",
    "TrueUSD White Paper redemption and counterparty-risk disclosures",
    [{ sourceId: "tusd-whitepaper", publisher: "TrueUSD / Techteryx" }],
    "Review whether Techteryx amended its white paper and governing terms to establish unconditional direct redemption for all holders without eligibility gates or reserve liquidity constraints.",
  ),
];

export default checks;
