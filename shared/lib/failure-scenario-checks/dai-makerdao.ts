import { encodeFunctionData, formatUnits, hexToString, keccak256, parseAbi, parseAbiItem } from "viem";
import {
  compareEvidence,
  createSkyGovernanceHelpers,
  readScenarioCodeHash,
  requireScenarioChain,
  scenarioDecimalPlaces,
  scenarioFalsifierBlock,
  scenarioRecordedExposure,
  scenarioRecordedFigure,
  scenarioSourceAddress,
  simulateScenarioCall,
  type ScenarioCheck,
  type ScenarioCheckContext,
  type ScenarioCheckVerdict,
} from "./context";

const ABI = parseAbi([
  "function owner() view returns (address)",
  "function authority() view returns (address)",
  "function proxy() view returns (address)",
  "function gem() view returns (address)",
  "function live() view returns (uint256)",
  "function wards(address account) view returns (uint256)",
  "function deposits(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function pocket() view returns (address)",
  "function vat() view returns (address)",
  "function dai() view returns (address)",
  "function daiJoin() view returns (address)",
  "function tin() view returns (uint256)",
  "function tout() view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function paused() view returns (bool)",
  "function isBlacklisted(address account) view returns (bool)",
  "function suck(address u, address v, uint256 rad)",
  "function mint(address usr, uint256 wad)",
]);

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
const ZERO_WORD = "0x0000000000000000000000000000000000000000000000000000000000000000";

const PSM_WARD_EVENTS = [
  parseAbiItem("event Rely(address indexed usr)"),
  parseAbiItem("event Deny(address indexed usr)"),
] as const;

const code = (context: ScenarioCheckContext, sourceId: string, blockNumber: bigint) =>
  readScenarioCodeHash(context, 1, scenarioSourceAddress(context.record, sourceId), blockNumber, keccak256);

const sky = createSkyGovernanceHelpers(
  {
    memoPrefix: "dai",
    code,
    haltAuthorityReason: "The Mom must delegate authorization to the live Chief and retain its LitePSM ward. Routine hat rotations preserve this route.",
    governanceRuntimeLabel: "Chief, DSPause and PauseProxy retain their reviewed runtimes",
    governanceRuntimeReason: "Code drift requires source review of the Chief election and the DSPause scheduling, cancellation and execution gates.",
    spellVetoReason: "An owner could cancel a spell independently of the hat. Review that defence if an owner is named.",
    allocatorIdentitiesReason: "New, removed or replaced Chainlog vault/buffer entries require renewed look-through. Ilk roster movement is reported with the shared-book figure.",
    hatApprovalWeightReason: "Exact approval-weight movement is informational, even if the rounded published figure is unchanged. Chief.lift requires strictly more than this live weight, not a frozen snapshot or a majority of supply.",
    cashAtParReason: "Rounded to the precision of the record's key figure; availability restrictions are reported separately.",
    lowercaseCashPocket: true,
    vowLabel: "Vow credit against its recognized debt",
    vowDebtField: "recognizedDebtRad",
    vowReason: "Net DAI credit is informational. Vat.sin already includes queued Vow.Sin debt.",
    bookDebtGroups: {
      "LitePSM USDC": "LITE-PSM-USDC-A",
      Spark: "ALLOCATOR-SPARK-A",
      Bloom: "ALLOCATOR-BLOOM-A",
      Obex: "ALLOCATOR-OBEX-A",
      Grove: "ALLOCATOR-GROVE-A",
    },
    bookDebtGroupCountWord: "five",
    bookReason: "Vat Art * rate is rad (10^45 units/USD); weights divide by summed registered ilk debt, not DAI supply. Exact allocator-position and share drift is informational, never a verdict of full economic look-through.",
    esmReasons: {
      unreachable: "Even staking every remaining MKR cannot reach min; the supply-based upper bound is deliberately generous.",
      ready: "The live ESM already has enough staked MKR and is an End ward.",
      review: "Threshold is no longer ruled out by supply alone; human review must establish accessible MKR and shutdown wiring.",
    },
  },
  { parseAbi: (s) => parseAbi(s), hexToString, keccak256, formatUnits },
);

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
        vatSuckProbe: await simulateScenarioCall(context, 1, proxy, vat, suckData, blockNumber),
        daiMintFromJoinProbe: await simulateScenarioCall(context, 1, daiJoin, dai, mintData, blockNumber),
      };
      return compareEvidence(
        observed,
        recorded,
        "Tests whether the live Chief still authorizes DSPause and PauseProxy to call Vat.suck and mint DAI via live DaiJoin. Routine hat rotations preserve this route.",
      );
    },
  },
  sky.checks.litepsmHaltAuthority,
  sky.checks.pauseDelay,
  sky.checks.governanceRuntime,
  {
    id: "dai-immutability-and-controls",
    label: "DAI remains non-upgradeable without direct PauseProxy ward authority, and Vat/DaiJoin runtimes match the pin",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = scenarioFalsifierBlock(context, "dai-immutability-and-controls");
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
      return compareEvidence(
        observed,
        recorded,
        "Unchanged non-proxy DAI has no upgrade, pause, freeze, blacklist or allowance-free admin burn surface, and PauseProxy still lacks direct DAI ward status.",
      );
    },
  },
  sky.checks.spellVeto,
  {
    id: "litepsm-exit-wiring",
    label: "LitePSM exit wiring and emergency-halt code match the reviewed deployment",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const psm = scenarioSourceAddress(context.record, "lite-psm");
      const mom = scenarioSourceAddress(context.record, "lite-psm-mom");
      const proxy = scenarioSourceAddress(context.record, "pause-proxy");
      const pin = scenarioFalsifierBlock(context, "litepsm-exit-wiring");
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
      return compareEvidence(
        observed,
        recorded,
        "Drift requires reviewing the direct DAI-to-USDC exit route and which contract can reopen LitePSM.",
      );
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
      return compareEvidence(
        [...wards].sort(),
        recorded,
        "Replays Rely/Deny events since the reviewed roster and confirms both baseline wards remain active. An added ward could reopen the exit outside the reviewed governance route.",
      );
    },
  },
  sky.checks.allocatorIdentities,
  sky.checks.hatApprovalWeight,
  {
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
        client.readContract({ address: chief, abi: ABI, functionName: "deposits", args: [delegate], blockNumber }),
        client.readContract({ address: skyToken, abi: ABI, functionName: "balanceOf", args: [chief], blockNumber }),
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
  sky.checks.litepsmCashAtPar,
  sky.checks.vowSurplus,
  {
    id: "dai-supply",
    kind: "figure",
    recordField: { collection: "exposure", label: "DAI holders" },
    label: "Ethereum DAI and USDS contract supply against the published holder exposure",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const published = scenarioRecordedExposure(context, "DAI holders");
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
      const daiBn = formatBn(daiSupply, scenarioDecimalPlaces(daiMatch[1]!));
      const usdsBn = formatBn(usdsSupply, scenarioDecimalPlaces(usdsMatch[1]!));
      return {
        verdict: daiBn === daiMatch[1] && usdsBn === usdsMatch[1] ? "holds" : "changed",
        recorded: { published, daiBillion: daiMatch[1]!, usdsBillion: usdsMatch[1]! },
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
  sky.checks.sharedBookPositions,
  sky.checks.esmCanFire,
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
