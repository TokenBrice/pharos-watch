import { formatUnits, hexToString, keccak256, parseAbi, zeroAddress } from "viem";
import {
  ERC20_BALANCE_SIGNATURES,
  compareEvidence,
  memoizeRead,
  readScenarioCodeHash,
  requireScenarioChain,
  scenarioDecimalPlaces,
  scenarioFalsifierBlock,
  scenarioFalsifierCondition,
  scenarioRecordedExposure,
  scenarioRecordedFigure,
  scenarioSourceAddress,
  scenarioSourceBlock,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckValue,
} from "./context";

interface SkyBookState {
  ilks: `0x${string}`[];
  positions: { key: string; vault: string; ilk: string; buffer: string; inkWad: string; debtRad: string; bufferUsdsWad: string }[];
  debts: { ilk: string; debtRad: bigint; lineRad: bigint }[];
}

interface SkyGovernanceConfig {
  memoPrefix: string;
  code: (context: ScenarioCheckContext, sourceId: string, blockNumber: bigint) => Promise<`0x${string}`>;
  haltAuthorityReason: string;
  governanceRuntimeLabel: string;
  governanceRuntimeReason: string;
  spellVetoReason: string;
  allocatorIdentitiesReason: string;
  hatApprovalWeightReason: string;
  cashAtParReason: string;
  lowercaseCashPocket: boolean;
  vowLabel: string;
  vowDebtField: "recognizedDebtRad" | "recognisedDebtRad";
  vowReason: string;
  bookDebtGroups: Readonly<Record<string, string>>;
  bookDebtGroupCountWord: string;
  bookReason: string;
  esmReasons: { unreachable: string; ready: string; review: string };
}

const abi = parseAbi([
  "function deposits(address account) view returns (uint256)",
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
  ...ERC20_BALANCE_SIGNATURES,
  "function dai(address account) view returns (uint256)",
  "function sin(address account) view returns (uint256)",
  "function pocket() view returns (address)",
  "function usds() view returns (address)",
  "function vat() view returns (address)",
  "function list() view returns (bytes32[])",
  "function getAddress(bytes32 key) view returns (address)",
  "function ilks(bytes32 ilk) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)",
  "function urns(bytes32 ilk, address urn) view returns (uint256 ink, uint256 art)",
  "function ilk() view returns (bytes32)",
  "function buffer() view returns (address)",
]);

export function readSkyCode(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint) {
  return readScenarioCodeHash(context, 1, scenarioSourceAddress(context.record, sourceId), blockNumber, keccak256);
}

export function createSkyGovernanceHelpers(config: SkyGovernanceConfig) {
  const name = (key: `0x${string}`) => hexToString(key, { size: 32 }).replace(/\u0000+$/, "");

  const allocatorAddresses = (context: ScenarioCheckContext, blockNumber: bigint): Promise<Record<string, `0x${string}`>> => {
    const { client } = requireScenarioChain(context);
    return memoizeRead(context, `${config.memoPrefix}-allocator-addresses:1:${blockNumber}`, async () => {
      const chainlog = scenarioSourceAddress(context.record, "chainlog");
      const keys = (await client.readContract({ address: chainlog, abi, functionName: "list", blockNumber }))
        .filter((key) => /^ALLOCATOR_.*_(VAULT|BUFFER)$/.test(name(key)))
        .sort();
      if (keys.length === 0) throw new Error("Chainlog contains no allocator vaults or buffers");
      const allocators: Record<string, `0x${string}`> = {};
      for (const key of keys) {
        allocators[name(key)] = (await client.readContract({ address: chainlog, abi, functionName: "getAddress", blockNumber, args: [key] })).toLowerCase() as `0x${string}`;
      }
      return allocators;
    });
  };

  const book = async (context: ScenarioCheckContext, blockNumber: bigint): Promise<SkyBookState> => {
    const { client } = requireScenarioChain(context);
    const registry = scenarioSourceAddress(context.record, "ils");
    const ilks = [...await client.readContract({ address: registry, abi, functionName: "list", blockNumber })].sort();
    if (new Set(ilks).size !== ilks.length || ilks.length === 0) throw new Error("Ilk registry enumeration is empty or contains duplicates");
    const allocators = await allocatorAddresses(context, blockNumber);
    const vat = scenarioSourceAddress(context.record, "vat");
    const debts: SkyBookState["debts"] = [];
    for (const ilk of ilks) {
      try {
        const [art, rate, , line] = await client.readContract({ address: vat, abi, functionName: "ilks", blockNumber, args: [ilk] });
        debts.push({ ilk: name(ilk), debtRad: art * rate, lineRad: line });
      } catch (error) {
        throw new Error(`Cannot measure registered ilk ${name(ilk)}: Vat.ilks at block ${blockNumber} needs a working historical eth_call provider. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const positions: SkyBookState["positions"] = [];
    for (const [key, address] of Object.entries(allocators)) {
      if (!key.endsWith("_VAULT")) continue;
      try {
        const allocatorVat = await client.readContract({ address, abi, functionName: "vat", blockNumber });
        if (allocatorVat.toLowerCase() !== vat.toLowerCase()) throw new Error(`Allocator Vat ${allocatorVat} differs from the recorded shared-book Vat ${vat}`);
        const ilk = await client.readContract({ address, abi, functionName: "ilk", blockNumber });
        const buffer = await client.readContract({ address, abi, functionName: "buffer", blockNumber });
        const [ink, art] = await client.readContract({ address: vat, abi, functionName: "urns", blockNumber, args: [ilk, address] });
        const [, rate] = await client.readContract({ address: vat, abi, functionName: "ilks", blockNumber, args: [ilk] });
        const usds = await client.readContract({ address, abi, functionName: "usds", blockNumber });
        if (usds.toLowerCase() !== scenarioSourceAddress(context.record, "usds").toLowerCase()) throw new Error(`Allocator buffer token ${usds} differs from the recorded USDS`);
        const bufferUsds = await client.readContract({ address: usds, abi, functionName: "balanceOf", blockNumber, args: [buffer] });
        positions.push({ key, vault: address, ilk: name(ilk), buffer: buffer.toLowerCase(), inkWad: ink.toString(), debtRad: (art * rate).toString(), bufferUsdsWad: bufferUsds.toString() });
      } catch (error) {
        throw new Error(`Cannot measure ${key} (${address}) at block ${blockNumber}: need vault ilk/buffer/usds getters, Vat urn debt and buffer balance before reporting allocator figures. ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { ilks, positions, debts };
  };

  const groupLabels = Object.keys(config.bookDebtGroups);
  const parsePublishedGroupShares = (published: string): Map<string, number> => {
    const shares = new Map<string, number>();
    for (const label of groupLabels) {
      let offset = 0;
      while (offset < published.length) {
        const idx = published.indexOf(label, offset);
        if (idx === -1) break;
        const afterChar = published[idx + label.length];
        if (afterChar && /[A-Za-z0-9_-]/.test(afterChar)) {
          offset = idx + label.length;
          continue;
        }
        const prefixMatch = published.slice(0, idx).match(/(?:^|[^0-9.])([\d.]+)% $/);
        if (prefixMatch) {
          if (shares.has(label)) {
            throw new Error(`Shared collateral book contains duplicate recorded debt share for ${label}`);
          }
          shares.set(label, Number(prefixMatch[1]));
        }
        offset = idx + label.length;
      }
    }
    return shares;
  };

  const sharedChecks: Record<
    | "litepsmHaltAuthority"
    | "pauseDelay"
    | "governanceRuntime"
    | "spellVeto"
    | "allocatorIdentities"
    | "hatApprovalWeight"
    | "chiefTopDelegateShare"
    | "litepsmCashAtPar"
    | "vowSurplus"
    | "sharedBookPositions"
    | "esmCanFire",
    ScenarioCheck
  > = {
    litepsmHaltAuthority: {
      id: "litepsm-halt-authority",
      label: "The live Chief hat can still halt the LitePSM immediately",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const chief = scenarioSourceAddress(context.record, "chief");
        const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
        const psm = scenarioSourceAddress(context.record, "lite-psm");
        const recorded = { chiefLive: "1", authority: chief.toLowerCase(), momWard: "1" };
        const [chiefLive, authority, momWard] = await Promise.all([
          client.readContract({ address: chief, abi, functionName: "live", blockNumber }),
          client.readContract({ address: mom, abi, functionName: "authority", blockNumber }),
          client.readContract({ address: psm, abi, functionName: "wards", blockNumber, args: [mom] }),
        ]);
        const observed = { chiefLive: chiefLive.toString(), authority: authority.toLowerCase(), momWard: momWard.toString() };
        return compareEvidence(observed, recorded, config.haltAuthorityReason);
      },
    },
    pauseDelay: {
      id: "pause-delay",
      label: "DSPause retains the reviewed 48-hour delay",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const seconds = scenarioFalsifierCondition(context, "pause-delay").match(/differs from ([\d,]+) seconds/)?.[1];
        if (!seconds) throw new Error("No exact recorded pause delay");
        const reviewed = BigInt(seconds.replaceAll(",", ""));
        const actual = await client.readContract({ address: scenarioSourceAddress(context.record, "pause"), abi, functionName: "delay", blockNumber });
        return {
          verdict: actual === reviewed ? "holds" : "changed",
          recorded: { delaySeconds: reviewed.toString() },
          observed: { delaySeconds: actual.toString() },
          reason: "Any delay change outdates the stated notice and reopening window without closing either path. The timing code has a separate runtime check.",
        };
      },
    },
    governanceRuntime: {
      id: "governance-runtime",
      label: config.governanceRuntimeLabel,
      async run(context) {
        const { blockNumber } = requireScenarioChain(context);
        const readCodes = (block: bigint) => Promise.all(["chief", "pause", "pause-proxy"].map(async (id) => ({
          id, codeHash: await config.code(context, id, block),
        })));
        const recorded = await readCodes(scenarioFalsifierBlock(context, "governance-runtime"));
        const observed = await readCodes(blockNumber);
        return compareEvidence(observed, recorded, config.governanceRuntimeReason);
      },
    },
    spellVeto: {
      id: "spell-veto",
      label: "DSPause has no separate owner with cancellation authority",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const observed = (await client.readContract({ address: scenarioSourceAddress(context.record, "pause"), abi, functionName: "owner", blockNumber })).toLowerCase();
        return {
          verdict: observed === zeroAddress ? "holds" : "changed",
          recorded: zeroAddress,
          observed,
          reason: config.spellVetoReason,
        };
      },
    },
    allocatorIdentities: {
      id: "allocator-identities",
      label: "Allocator vault and buffer identities against the reviewed pin",
      async run(context) {
        const { blockNumber } = requireScenarioChain(context);
        const recorded = await allocatorAddresses(context, scenarioFalsifierBlock(context, "allocator-identities"));
        const observed = await allocatorAddresses(context, blockNumber);
        return compareEvidence(observed, recorded, config.allocatorIdentitiesReason);
      },
    },
    hatApprovalWeight: {
      id: "hat-approval-weight",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "Approvals to beat" },
      label: "Live SKY approvals needed to outvote the sitting hat",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const chief = scenarioSourceAddress(context.record, "chief");
        const pin = scenarioSourceBlock(context, "chief");
        const readWeight = async (block: bigint) => {
          const hat = await client.readContract({ address: chief, abi, functionName: "hat", blockNumber: block });
          const approvals = await client.readContract({ address: chief, abi, functionName: "approvals", blockNumber: block, args: [hat] });
          return { hat: hat.toLowerCase(), approvalsWad: approvals.toString(), approvalsSky: formatUnits(approvals, 18) };
        };
        const previous = await readWeight(pin);
        const current = await readWeight(blockNumber);
        return {
          verdict: current.hat === previous.hat && current.approvalsWad === previous.approvalsWad ? "holds" : "changed",
          recorded: { published: scenarioRecordedFigure(context, "Approvals to beat"), sourceBlock: pin.toString(), ...previous },
          observed: current,
          reason: config.hatApprovalWeightReason,
        };
      },
    },
    chiefTopDelegateShare: {
      id: "chief-top-delegate-share",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "Largest Chief VoteDelegate share" },
      label: "Top VoteDelegate deposit share of SKY locked in Chief",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const published = scenarioRecordedFigure(context, "Largest Chief VoteDelegate share");
        const chief = scenarioSourceAddress(context.record, "chief");
        const skyToken = scenarioSourceAddress(context.record, "sky");
        const delegate = scenarioSourceAddress(context.record, "chief-top-delegate");
        const [deposit, locked] = await Promise.all([
          client.readContract({ address: chief, abi, functionName: "deposits", args: [delegate], blockNumber }),
          client.readContract({ address: skyToken, abi, functionName: "balanceOf", args: [chief], blockNumber }),
        ]);
        if (locked === 0n) return { verdict: "unavailable", reason: "Chief SKY balance returned zero" };
        const pctStr = `${(Number((deposit * 1_000n + locked / 2n) / locked) / 10).toFixed(1)}%`;
        return {
          verdict: pctStr === published ? "holds" : "changed",
          recorded: published,
          observed: {
            delegate: delegate.toLowerCase(),
            sharePct: pctStr,
            depositSky: formatUnits(deposit, 18),
            chiefLockedSky: formatUnits(locked, 18),
          },
          reason: "Tracks the recorded top VoteDelegate share of Chief deposits; underlying owners can redelegate.",
        };
      },
    },
    litepsmCashAtPar: {
      id: "litepsm-cash-at-par",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "USDC in the LitePSM pocket" },
      label: "LitePSM pocket balance against the published cash figure",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const published = scenarioRecordedFigure(context, "USDC in the LitePSM pocket");
        const match = published.match(/^([\d.]+)bn USDC$/);
        if (!match) throw new Error(`Cannot parse recorded cash figure: ${published}`);
        const psm = scenarioSourceAddress(context.record, "lite-psm");
        const pocket = await client.readContract({ address: psm, abi, functionName: "pocket", blockNumber });
        const balance = await client.readContract({ address: scenarioSourceAddress(context.record, "usdc"), abi, functionName: "balanceOf", blockNumber, args: [pocket] });
        const precision = scenarioDecimalPlaces(match[1]!);
        const denominator = 10n ** BigInt(15 - precision);
        const rounded = (balance + denominator / 2n) / denominator;
        const recorded = BigInt(match[1]!.replace(".", ""));
        return {
          verdict: rounded === recorded ? "holds" : "changed",
          recorded: published,
          observed: {
            pocket: config.lowercaseCashPocket ? pocket.toLowerCase() : pocket,
            balanceUsdcBaseUnits: balance.toString(),
            billionUsdc: (Number(balance) / 1e15).toFixed(precision),
          },
          reason: config.cashAtParReason,
        };
      },
    },
    vowSurplus: {
      id: "vow-surplus",
      kind: "figure",
      recordField: { collection: "keyFigures", label: "Vow cushion at the pin" },
      label: config.vowLabel,
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const vat = scenarioSourceAddress(context.record, "vat");
        const vow = scenarioSourceAddress(context.record, "vow");
        const readBalances = async (block: bigint) => {
          const credit = await client.readContract({ address: vat, abi, functionName: "dai", blockNumber: block, args: [vow] });
          const debt = await client.readContract({ address: vat, abi, functionName: "sin", blockNumber: block, args: [vow] });
          return { credit, debt, net: credit - debt };
        };
        const previous = await readBalances(scenarioSourceBlock(context, "vow"));
        const current = await readBalances(blockNumber);
        const values = (state: { credit: bigint; debt: bigint; net: bigint }): ScenarioCheckValue => ({
          creditRad: state.credit.toString(),
          [config.vowDebtField]: state.debt.toString(),
          netRad: state.net.toString(),
        });
        return {
          verdict: current.net === previous.net ? "holds" : "changed",
          recorded: values(previous),
          observed: values(current),
          reason: config.vowReason,
        };
      },
    },
    sharedBookPositions: {
      id: "shared-book-positions",
      kind: "figure",
      recordField: { collection: "exposure", label: "Shared collateral book" },
      label: "Shared ilk debt weights and allocator positions",
      async run(context) {
        const { blockNumber } = requireScenarioChain(context);
        const published = scenarioRecordedExposure(context, "Shared collateral book");
        const current = await book(context, blockNumber);
        const previous = await book(context, scenarioSourceBlock(context, "ils"));
        const total = current.debts.reduce((sum, entry) => sum + entry.debtRad, 0n);
        if (total === 0n) throw new Error("Registered ilk book has zero debt; no debt-share denominator");
        const weights = current.debts.map((entry) => ({
          ilk: entry.ilk,
          debtRad: entry.debtRad.toString(),
          debtCeilingRad: entry.lineRad.toString(),
          sharePercent: Number((entry.debtRad * 1_000n + total / 2n) / total) / 10,
        }));
        const publishedShares = parsePublishedGroupShares(published);
        if (publishedShares.size !== groupLabels.length) {
          throw new Error(`Shared collateral book does not contain ${config.bookDebtGroupCountWord} parseable recorded debt shares`);
        }
        const sharesMatch = [...publishedShares.entries()].every(
          ([label, sharePercent]) => weights.find((entry) => entry.ilk === config.bookDebtGroups[label])?.sharePercent === sharePercent,
        );
        const count = published.match(/([\d,]+) ilks/);
        const publishedTotal = published.match(/carried \$([\d,.]+)bn of Vat debt/);
        if (!count || !publishedTotal) throw new Error("Shared collateral book lacks a parseable ilk count or total debt figure");
        const currentBn = (Number(total) / 1e54).toFixed(scenarioDecimalPlaces(publishedTotal[1]!));
        const positionsMatch = JSON.stringify(previous.positions) === JSON.stringify(current.positions);
        return {
          verdict: sharesMatch && Number(count[1]!.replaceAll(",", "")) === current.ilks.length
            && currentBn === publishedTotal[1]!.replaceAll(",", "") && positionsMatch ? "holds" : "changed",
          recorded: { published, sourceBlock: scenarioSourceBlock(context, "ils").toString(), allocatorPositions: previous.positions },
          observed: { block: blockNumber.toString(), ilkCount: current.ilks.length, totalIlkDebtRad: total.toString(), totalIlkDebtBillionUsd: currentBn, ilkWeights: weights, allocatorPositions: current.positions },
          reason: config.bookReason,
        };
      },
    },
    esmCanFire: {
      id: "esm-can-fire",
      kind: "observation",
      label: "ESM activation threshold against staked and potentially stakeable MKR",
      async run(context) {
        const { client, blockNumber } = requireScenarioChain(context);
        const address = scenarioSourceAddress(context.record, "esm");
        const pin = scenarioSourceBlock(context, "esm");
        const readState = async (block: bigint) => {
          const min = await client.readContract({ address, abi, functionName: "min", blockNumber: block });
          const staked = await client.readContract({ address, abi, functionName: "Sum", blockNumber: block });
          const gem = await client.readContract({ address, abi, functionName: "gem", blockNumber: block });
          const supply = await client.readContract({ address: gem, abi, functionName: "totalSupply", blockNumber: block });
          const held = await client.readContract({ address: gem, abi, functionName: "balanceOf", blockNumber: block, args: [address] });
          if (held > supply) throw new Error("ESM MKR balance exceeds token supply");
          const end = await client.readContract({ address, abi, functionName: "end", blockNumber: block });
          const live = await client.readContract({ address, abi, functionName: "live", blockNumber: block });
          const endLive = await client.readContract({ address: end, abi, functionName: "live", blockNumber: block });
          const endWard = await client.readContract({ address: end, abi, functionName: "wards", blockNumber: block, args: [address] });
          return { min, staked, upperBound: staked + supply - held, gem, end, live, endLive, endWard };
        };
        const previous = await readState(pin);
        const current = await readState(blockNumber);
        const values = (state: Awaited<ReturnType<typeof readState>>) => ({
          min: state.min.toString(),
          stakedMkrWad: state.staked.toString(),
          reachableMkrUpperBoundWad: state.upperBound.toString(),
          gem: state.gem,
          end: state.end,
          live: state.live.toString(),
          endLive: state.endLive.toString(),
          endWard: state.endWard.toString(),
        });
        const recorded = { ...values(previous), code: await config.code(context, "esm", pin) };
        const observed = { ...values(current), code: await config.code(context, "esm", blockNumber) };
        const wiringChanged = current.gem.toLowerCase() !== previous.gem.toLowerCase() || current.end.toLowerCase() !== previous.end.toLowerCase();
        const reachable = current.live === 1n && current.endLive === 1n && current.endWard === 1n && current.min <= current.upperBound;
        return {
          verdict: observed.code !== recorded.code || wiringChanged || reachable ? "changed" : "holds",
          recorded,
          observed,
          reason: current.min > current.upperBound
            ? config.esmReasons.unreachable
            : current.staked >= current.min && current.live === 1n && current.endLive === 1n && current.endWard === 1n
              ? config.esmReasons.ready
              : config.esmReasons.review,
        };
      },
    },
  };

  return { allocatorAddresses, book, checks: sharedChecks };
}
