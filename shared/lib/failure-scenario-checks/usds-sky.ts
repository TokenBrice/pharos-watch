import { formatUnits, hexToString, keccak256, parseAbi, parseAbiItem } from "viem";
import {
  compareEvidence,
  createSkyGovernanceHelpers,
  readScenarioCodeHash,
  readScenarioStoredAddress,
  requireScenarioChain,
  scenarioFalsifierBlock,
  scenarioSourceAddress,
  scenarioSourceBlock,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckValue,
  type ScenarioCheckVerdict,
} from "./context";

const ABI = parseAbi([
  "function owner() view returns (address)",
  "function authority() view returns (address)",
  "function proxy() view returns (address)",
  "function gem() view returns (address)",
  "function live() view returns (uint256)",
  "function wards(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function pocket() view returns (address)",
  "function psm() view returns (address)",
  "function vat() view returns (address)",
  "function tout() view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function paused() view returns (bool)",
  "function isBlacklisted(address account) view returns (bool)",
]);
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
const ZERO = "0x0000000000000000000000000000000000000000";

const code = (context: ScenarioCheckContext, sourceId: string, blockNumber: bigint) =>
  readScenarioCodeHash(context, 1, scenarioSourceAddress(context.record, sourceId), blockNumber, keccak256);

const sky = createSkyGovernanceHelpers(
  {
    memoPrefix: "usds",
    code,
    haltAuthorityReason: "The Mom must delegate authorization to the live Chief and retain its LitePSM ward. Routine hat rotations preserve this route.",
    governanceRuntimeLabel: "Chief, Pause and PauseProxy retain their reviewed runtimes",
    governanceRuntimeReason: "Code drift requires source review of the Chief election and the Pause scheduling, cancellation and execution gates.",
    spellVetoReason: "An owner could cancel a spell independently of the hat. Review that defence if an owner is named.",
    allocatorIdentitiesReason: "New, removed or replaced Chainlog vault/buffer entries require renewed look-through. Ilk roster movement is reported with the shared-book figure.",
    hatApprovalWeightReason: "Exact approval-weight movement is informational, even if the rounded published figure is unchanged. Chief.lift requires strictly more than this live weight, not a frozen snapshot or a majority of supply.",
    cashAtParReason: "Rounded to the precision of the record's key figure; availability restrictions are reported separately.",
    lowercaseCashPocket: false,
    vowLabel: "Vow credit against its recognised debt",
    vowDebtField: "recognisedDebtRad",
    vowReason: "Net DAI credit is informational. Vat.sin already includes queued debt.",
    bookDebtGroups: {
      "LitePSM USDC": "LITE-PSM-USDC-A",
      Spark: "ALLOCATOR-SPARK-A",
      Bloom: "ALLOCATOR-BLOOM-A",
      Grove: "ALLOCATOR-GROVE-A",
    },
    bookDebtGroupCountWord: "four",
    bookReason: "Vat Art * rate is rad (10^45 units/USD); weights divide by summed registered ilk debt, not USDS supply. Vault urn debt and buffer USDS are current allocator positions, not a valuation of deployed assets. Exact allocator-position drift and published rounding/count/total drift are informational, never a verdict of full economic look-through.",
    esmReasons: {
      unreachable: "Even staking every remaining MKR cannot reach min; the supply-based upper bound is deliberately generous",
      ready: "The live ESM already has enough staked MKR and is an End ward",
      review: "Threshold is no longer ruled out by supply alone; human review must establish accessible MKR and shutdown wiring, not assume all supply is liquid",
    },
  },
  { parseAbi: (s) => parseAbi(s), hexToString, keccak256, formatUnits },
);

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const SELL_GEM = parseAbiItem("event SellGem(address indexed owner, uint256 value, uint256 fee)");
const PSM_WARD_EVENTS = [
  parseAbiItem("event Rely(address indexed usr)"),
  parseAbiItem("event Deny(address indexed usr)"),
] as const;

async function pocketInflows(context: ScenarioCheckContext): Promise<ScenarioCheckValue> {
  const { client, blockNumber } = requireScenarioChain(context);
  const psm = scenarioSourceAddress(context.record, "lite-psm");
  const usdc = scenarioSourceAddress(context.record, "usdc");
  const pocket = await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber });
  const pin = await client.getBlock({ blockNumber });
  const target = pin.timestamp > 30n * 86_400n ? pin.timestamp - 30n * 86_400n : 0n;
  // Bracket the exact timestamp boundary using recent blocks before searching.
  // Starting at genesis would needlessly query remote archive history.
  let high = blockNumber;
  let low = blockNumber;
  let stride = 8_192n;
  while (low > 0n) {
    low = high > stride ? high - stride : 0n;
    if ((await client.getBlock({ blockNumber: low })).timestamp < target) break;
    high = low;
    stride *= 2n;
  }
  while (low < high) {
    const middle = (low + high) / 2n;
    if ((await client.getBlock({ blockNumber: middle })).timestamp < target) low = middle + 1n;
    else high = middle;
  }
  const fromBlock = low;
  const senders = new Map<string, { transfers: number; amount: bigint; swapped: bigint; minted: bigint; unmatched: bigint }>();
  let total = 0n;
  let count = 0;
  const unmatchedExamples: ScenarioCheckValue[] = [];
  for (let start = fromBlock; start <= blockNumber; start += 5_000n) {
    const end = start + 4_999n < blockNumber ? start + 4_999n : blockNumber;
    const transfers = await client.getLogs({ address: usdc, event: TRANSFER, args: { to: pocket }, fromBlock: start, toBlock: end, strict: true })
      .catch((error: unknown) => { throw new Error(`Thirty-day pocket census incomplete: USDC Transfer(to=${pocket}) failed for blocks ${start}-${end}. Supply a historical log provider serving this 5,000-block window; no partial census is accepted. ${error instanceof Error ? error.message : String(error)}`); });
    const sells = await client.getLogs({ address: psm, event: SELL_GEM, fromBlock: start, toBlock: end, strict: true })
      .catch((error: unknown) => { throw new Error(`Thirty-day pocket census incomplete: LitePSM SellGem failed for blocks ${start}-${end}. Supply a historical log provider serving this 5,000-block window; unmatched-transfer classification is unavailable without the complete swap events. ${error instanceof Error ? error.message : String(error)}`); });
    const used = new Set<string>();
    for (const transfer of transfers) {
      if (transfer.removed || transfer.logIndex === null || transfer.transactionHash === null) throw new Error("Pocket inflow log is removed or lacks mined identity");
      const sender = transfer.args.from.toLowerCase();
      const amount = transfer.args.value;
      const entry = senders.get(sender) ?? { transfers: 0, amount: 0n, swapped: 0n, minted: 0n, unmatched: 0n };
      // The reviewed LitePSM emits SellGem after transferFrom into the pocket.
      // Pair ordered equal-amount events one-to-one; never count a whole receipt
      // as a swap merely because it also contains a SellGem.
      const sell = sells.find((log) => !log.removed && log.transactionHash === transfer.transactionHash
        && log.logIndex !== null && log.logIndex > transfer.logIndex!
        && log.args.value === amount && !used.has(`${log.transactionHash}:${log.logIndex}`));
      // A donation before a real swap must not steal that swap's event.
      const paired = sell && !transfers.some((other) => other.transactionHash === transfer.transactionHash
        && other.logIndex !== null && other.logIndex > transfer.logIndex! && other.logIndex < sell.logIndex!);
      if (sender === ZERO) entry.minted += amount;
      else if (paired) {
        used.add(`${sell.transactionHash}:${sell.logIndex}`);
        entry.swapped += amount;
      } else {
        entry.unmatched += amount;
        if (unmatchedExamples.length < 10) unmatchedExamples.push({ sender, amountUsdcBaseUnits: amount.toString(), transactionHash: transfer.transactionHash, logIndex: transfer.logIndex });
      }
      entry.transfers++;
      entry.amount += amount;
      senders.set(sender, entry);
      count++;
      total += amount;
    }
  }
  return {
    fromBlock: fromBlock.toString(), throughBlock: blockNumber.toString(),
    fromTimestamp: (await client.getBlock({ blockNumber: fromBlock })).timestamp.toString(), throughTimestamp: pin.timestamp.toString(),
    token: usdc, pocket, transferCount: count, totalInflowUsdcBaseUnits: total.toString(),
    counterparties: [...senders].sort(([a], [b]) => a.localeCompare(b)).map(([sender, entry]) => ({
      sender, transferCount: entry.transfers, inflowUsdcBaseUnits: entry.amount.toString(),
      directMintUsdcBaseUnits: entry.minted.toString(), matchedSellGemUsdcBaseUnits: entry.swapped.toString(),
      unmatchedUsdcBaseUnits: entry.unmatched.toString(),
    })),
    unmatchedExamples, unmatchedExampleLimit: 10,
  };
}

const checks: readonly ScenarioCheck[] = [
  {
    id: "hat-approvals-bar",
    label: "Chief-to-PauseProxy route retains USDS token authority",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const chief = scenarioSourceAddress(context.record, "chief");
      const pause = scenarioSourceAddress(context.record, "pause");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const recorded = {
        chiefLive: "1", pauseAuthority: chief.toLowerCase(), pauseProxy: proxy.toLowerCase(),
        proxyOwner: pause.toLowerCase(), usdsWard: "1",
      };
      const observed = {
        chiefLive: (await client.readContract({ address: chief, abi: ABI, functionName: "live", blockNumber })).toString(),
        pauseAuthority: (await client.readContract({ address: pause, abi: ABI, functionName: "authority", blockNumber })).toLowerCase(),
        pauseProxy: (await client.readContract({ address: pause, abi: ABI, functionName: "proxy", blockNumber })).toLowerCase(),
        proxyOwner: (await client.readContract({ address: proxy, abi: ABI, functionName: "owner", blockNumber })).toLowerCase(),
        usdsWard: (await client.readContract({ address: scenarioSourceAddress(context.record, "usds"), abi: ABI, functionName: "wards", args: [proxy], blockNumber })).toString(),
      };
      return compareEvidence(
        observed,
        recorded,
        "Tests whether the live Chief still authorizes the recorded Pause, whose proxy must be owned by Pause and retain its USDS ward.",
      );
    },
  },
  sky.checks.governanceRuntime,
  sky.checks.hatApprovalWeight,
  sky.checks.pauseDelay,
  {
    id: "usds-holder-controls",
    label: "USDS proxy and implementation retain the reviewed holder controls",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context);
      const pin = scenarioFalsifierBlock(context, "usds-holder-controls");
      const implementation = scenarioSourceAddress(context.record, "usds-impl").toLowerCase();
      const observedImplementation = await readScenarioStoredAddress(context, 1, scenarioSourceAddress(context.record, "usds"), IMPL_SLOT, blockNumber);
      if (observedImplementation === ZERO) throw new Error("USDS implementation slot is empty");
      if (observedImplementation !== implementation) return { verdict: "changed", recorded: implementation, observed: observedImplementation, reason: "USDS implementation changed; a human must inspect pause/freeze/blacklist/seizure and burn-allowance semantics before re-approval" };
      const recorded = { implementation, proxyCode: await code(context, "usds", pin), implementationCode: await code(context, "usds-impl", pin) };
      const observed = { implementation: observedImplementation, proxyCode: await code(context, "usds", blockNumber), implementationCode: await code(context, "usds-impl", blockNumber) };
      return { verdict: observed.proxyCode === recorded.proxyCode && observed.implementationCode === recorded.implementationCode ? "holds" : "changed", recorded, observed, reason: "Unchanged reviewed implementation has no holder pause/freeze/blacklist/admin seizure, and burning another holder's tokens requires allowance" };
    },
  },
  sky.checks.esmCanFire,
  sky.checks.spellVeto,
  sky.checks.vowSurplus,
  sky.checks.litepsmHaltAuthority,
  {
    id: "litepsm-non-circle-usdc",
    label: "LitePSM exit wiring and emergency-halt code match the reviewed deployment",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const wrapper = scenarioSourceAddress(context.record, "psm-wrapper");
      const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const pin = scenarioFalsifierBlock(context, "litepsm-non-circle-usdc");
      const recorded = {
        gem: scenarioSourceAddress(context.record, "usdc").toLowerCase(), psm: psm.toLowerCase(),
        pocket: (await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber: pin })).toLowerCase(),
        momOwner: proxy.toLowerCase(), proxyWard: "1",
        psmCode: await code(context, "lite-psm", pin), wrapperCode: await code(context, "psm-wrapper", pin), momCode: await code(context, "lite-psm-mom", pin),
      };
      const observed = {
        gem: (await client.readContract({ address: psm, abi: ABI, functionName: "gem", blockNumber })).toLowerCase(),
        wrapperGem: (await client.readContract({ address: wrapper, abi: ABI, functionName: "gem", blockNumber })).toLowerCase(),
        psm: (await client.readContract({ address: wrapper, abi: ABI, functionName: "psm", blockNumber })).toLowerCase(),
        pocket: (await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber })).toLowerCase(),
        momOwner: (await client.readContract({ address: mom, abi: ABI, functionName: "owner", blockNumber })).toLowerCase(),
        proxyWard: (await client.readContract({ address: psm, abi: ABI, functionName: "wards", args: [proxy], blockNumber })).toString(),
        psmCode: await code(context, "lite-psm", blockNumber), wrapperCode: await code(context, "psm-wrapper", blockNumber), momCode: await code(context, "lite-psm-mom", blockNumber),
      };
      return {
        verdict: observed.gem === recorded.gem && observed.wrapperGem === recorded.gem && observed.psm === recorded.psm
          && observed.pocket === recorded.pocket && observed.momOwner === recorded.momOwner && observed.proxyWard === recorded.proxyWard
          && observed.psmCode === recorded.psmCode && observed.wrapperCode === recorded.wrapperCode && observed.momCode === recorded.momCode ? "holds" : "changed",
        recorded, observed,
        reason: "Drift requires reviewing the USDC exit route and which contract can reopen it.",
      };
    },
  },
  {
    id: "litepsm-availability",
    kind: "observation",
    label: "Pocket inventory remains the zero-fee cash-exit ceiling",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const usdc = scenarioSourceAddress(context.record, "usdc");
      const pocket = await client.readContract({ address: psm, abi: ABI, functionName: "pocket", blockNumber });
      const balance = await client.readContract({ address: usdc, abi: ABI, functionName: "balanceOf", args: [pocket], blockNumber });
      const usdsSupply = await client.readContract({ address: scenarioSourceAddress(context.record, "usds"), abi: ABI, functionName: "totalSupply", blockNumber });
      const allowance = await client.readContract({ address: usdc, abi: ABI, functionName: "allowance", args: [pocket, psm], blockNumber });
      const tout = await client.readContract({ address: psm, abi: ABI, functionName: "tout", blockNumber });
      const paused = await client.readContract({ address: usdc, abi: ABI, functionName: "paused", blockNumber });
      const blacklisted = await client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [pocket], blockNumber });
      const psmBlacklisted = await client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [psm], blockNumber });
      const wrapperBlacklisted = await client.readContract({ address: usdc, abi: ABI, functionName: "isBlacklisted", args: [scenarioSourceAddress(context.record, "psm-wrapper")], blockNumber });
      const vat = await client.readContract({ address: psm, abi: ABI, functionName: "vat", blockNumber });
      const live = await client.readContract({ address: vat, abi: ABI, functionName: "live", blockNumber });
      const recorded = { toutWad: "0", paused: false, pocketBlacklisted: false, psmBlacklisted: false, wrapperBlacklisted: false, vatLive: "1" };
      const observed = {
        pocket: pocket.toLowerCase(), pocketUsdcBaseUnits: balance.toString(), allowanceUsdcBaseUnits: allowance.toString(),
        usdsSupplyWad: usdsSupply.toString(),
        toutWad: tout.toString(), paused, pocketBlacklisted: blacklisted, psmBlacklisted, wrapperBlacklisted, vatLive: live.toString(),
      };
      return {
        verdict: tout === 0n && allowance >= balance && !paused && !blacklisted && !psmBlacklisted
          && !wrapperBlacklisted && live === 1n && balance * 10n ** 12n < usdsSupply ? "holds" : "changed",
        recorded, observed,
        reason: "Reports zero-fee exit availability, pocket allowance and USDC inventory relative to USDS supply. Restrictions can make actual exit capacity lower than the balance.",
      };
    },
  },
  {
    id: "litepsm-wards",
    label: "LitePSM ward roster retains the reviewed halt and reopen roles",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = scenarioFalsifierBlock(context, "litepsm-wards");
      if (blockNumber < pin) throw new Error("LitePSM ward roster cannot be verified before its reviewed pin");
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const recorded = ["lite-psm-mom", "pause-proxy"].map((id) => scenarioSourceAddress(context.record, id).toLowerCase()).sort();
      const wards = new Set(recorded);
      for (let fromBlock = pin + 1n; fromBlock <= blockNumber; fromBlock += 5_000n) {
        const toBlock = fromBlock + 4_999n < blockNumber ? fromBlock + 4_999n : blockNumber;
        const logs = await client.getLogs({ address: psm, events: PSM_WARD_EVENTS, fromBlock, toBlock, strict: true });
        for (const log of logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)) {
          if (log.removed) throw new Error("Removed log in pinned LitePSM ward history");
          const ward = log.args.usr.toLowerCase();
          if (log.eventName === "Rely") wards.add(ward);
          else wards.delete(ward);
        }
      }
      return compareEvidence(
        [...wards].sort(),
        recorded,
        "Replays ward events since the reviewed roster. An added ward could reopen the exit outside the reviewed governance route.",
      );
    },
  },
  sky.checks.litepsmCashAtPar,
  {
    id: "litepsm-recent-inflows",
    kind: "observation",
    label: "Thirty-day USDC pocket inflows and immediate counterparties",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      if (await code(context, "lite-psm", blockNumber) !== await code(context, "lite-psm", scenarioSourceBlock(context, "lite-psm"))) {
        return { verdict: "unavailable", reason: "LitePSM runtime changed: review SellGem transfer/event semantics before classifying the 30-day inflows." };
      }
      return {
        verdict: "holds", recorded: { sourceBlock: scenarioSourceBlock(context, "lite-psm").toString(), windowDays: 30 },
        observed: await pocketInflows(context),
        reason: "Complete bounded-window immediate inflows, classified as direct zero-address mints, paired LitePSM SellGem transfers, or unmatched transfers. SellGem owner is the DAI recipient, not necessarily the USDC sender. Unmatched is not evidence of an independent source, and swap senders can themselves be funded by Circle or intermediaries. No lifetime token provenance is inferred.",
      };
    },
  },
  {
    id: "litepsm-funding-independence",
    kind: "observation",
    label: "Documentary independence of LitePSM replenishment",
    async run() {
      return {
        verdict: "unavailable",
        reason: "Obtain a dated Sky LitePSM replenishment disclosure and any counterparty financing/custody agreement mapping the reported unmatched-transfer transaction hashes and swap senders to the beneficial funding party, reserve asset and enforceable replenishment obligation. The unknown is whether any economically independent reserve/backstop funds exits despite Circle impairment; the 30-day Transfer/SellGem census proves immediate token movements only. A third-party sender of Circle USDC does not remove Circle issuance, redemption or blacklist dependence.",
      };
    },
  },
  sky.checks.allocatorIdentities,
  sky.checks.sharedBookPositions,
  {
    id: "book-look-through",
    kind: "observation",
    label: "Documentary reconciliation of Spark, Bloom and Grove deployments",
    async run() {
      return {
        verdict: "unavailable",
        reason: "Reconcile each reported Spark, Bloom and Grove vault urn debt and buffer balance with dated Prime Agent deployment schedules in Sky Ecosystem Financial Insights (https://financial.skyeco.com/) and the agents' asset-level disclosures. For every deployed dollar, require the named token/fund/security or borrower, allocation amount, custodian and legal obligor/holder claim, including off-chain and cross-chain positions and any leverage. The unknown is the reconciliation of these underlying assets and claims to allocator debt; Chainlog names, Vat urns and shared-book debt weights do not enumerate those assets or prove coverage.",
      };
    },
  },
];

export default checks;
