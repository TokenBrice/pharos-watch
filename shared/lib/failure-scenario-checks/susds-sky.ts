import { formatUnits, hexToString, keccak256, pad, parseAbi, parseAbiItem, toHex } from "viem";
import {
  compareEvidence,
  createSkyGovernanceHelpers,
  memoizeRead,
  readScenarioCodeHash,
  readScenarioStoredAddress,
  requireScenarioChain,
  scenarioFalsifierBlock,
  scenarioRecordedFigure,
  scenarioSourceAddress,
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
  "function buds(address account) view returns (uint256)",
  "function can(address owner, address spender) view returns (uint256)",
  "function deposits(address account) view returns (uint256)",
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
  "function pocket() view returns (address)",
  "function psm() view returns (address)",
  "function tout() view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function paused() view returns (bool)",
  "function isBlacklisted(address account) view returns (bool)",
]);

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc" as const;
const SAFE_GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8" as const;
const ZERO = "0x0000000000000000000000000000000000000000";
const SENTINEL = "0x0000000000000000000000000000000000000001";
const RAY = 10n ** 27n;
const WAD = 10n ** 18n;
const SSR_CFG_KEY = pad(toHex("SSR"), { dir: "right", size: 32 });

const WARD_EVENTS = [
  parseAbiItem("event Rely(address indexed usr)"),
  parseAbiItem("event Deny(address indexed usr)"),
] as const;

function code(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<`0x${string}`> {
  return memoizeRead(context, `susds-code:1:${sourceId}:${blockNumber}`, () =>
    readScenarioCodeHash(context, 1, scenarioSourceAddress(context.record, sourceId), blockNumber, keccak256),
  );
}

async function readImplSlot(context: ScenarioCheckContext, sourceId: string, blockNumber: bigint): Promise<string> {
  const address = await readScenarioStoredAddress(context, 1, scenarioSourceAddress(context.record, sourceId), IMPL_SLOT, blockNumber);
  if (address === ZERO) throw new Error(`${sourceId} implementation slot is empty`);
  return address;
}

const sky = createSkyGovernanceHelpers(
  {
    memoPrefix: "susds",
    code,
    haltAuthorityReason: "DssLitePsmMom must delegate authorization to the live Chief and retain its LitePSM ward. Routine hat rotations preserve this immediate halt route.",
    governanceRuntimeLabel: "Chief, Pause and PauseProxy retain their reviewed runtimes",
    governanceRuntimeReason: "Code drift requires source review of the Chief election and the Pause scheduling, cancellation and execution gates.",
    spellVetoReason: "An owner could cancel a spell independently of the hat. Review that defense if an owner is named.",
    allocatorIdentitiesReason: "New, removed or replaced Chainlog vault/buffer entries require renewed look-through of the shared collateral book behind USDS.",
    hatApprovalWeightReason: "Exact approval-weight movement is informational, even if the rounded published figure is unchanged. Chief.lift requires strictly more than this live weight.",
    cashAtParReason: "Rounded to the precision of the record's key figure; this shared USDC pocket serves sUSDS redeemers only after withdrawing to USDS and competes with USDS and DAI exits.",
    lowercaseCashPocket: false,
    vowLabel: "Vow credit against its recognized debt",
    vowDebtField: "recognizedDebtRad",
    vowReason: "Net DAI credit is informational. sUSDS drip accrual adds directly to Vat.sin(vow), which already includes queued debt.",
    bookDebtGroups: {
      "LitePSM USDC": "LITE-PSM-USDC-A",
      Spark: "ALLOCATOR-SPARK-A",
      Bloom: "ALLOCATOR-BLOOM-A",
      Obex: "ALLOCATOR-OBEX-A",
      Grove: "ALLOCATOR-GROVE-A",
    },
    bookDebtGroupCountWord: "five",
    bookReason: "Vat Art * rate is rad (10^45 units/USD); weights divide by summed registered ilk debt backing USDS and DAI. Exact allocator-position drift is informational and never proves full economic look-through.",
    esmReasons: {
      unreachable: "Even staking every remaining MKR cannot reach min; the supply-based upper bound is deliberately generous.",
      ready: "The live ESM already has enough staked MKR and is an End ward.",
      review: "Threshold is no longer ruled out by supply alone; human review must establish accessible MKR and shutdown wiring.",
    },
  },
  { parseAbi: (s) => parseAbi(s), hexToString, keccak256, formatUnits },
);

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
      return compareEvidence(
        observed,
        recorded,
        "Tests whether the live Chief still authorizes DSPause and PauseProxy, whether PauseProxy retains ward authority on both sUSDS and USDS, and whether sUSDS still wraps USDS.",
      );
    },
  },
  sky.checks.litepsmHaltAuthority,
  sky.checks.pauseDelay,
  sky.checks.governanceRuntime,
  sky.checks.spellVeto,
  {
    id: "susds-vault-controls",
    label: "sUSDS proxy, implementation and SSR accrual wiring match the reviewed deployment",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = scenarioFalsifierBlock(context, "susds-vault-controls");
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
      return compareEvidence(
        observed,
        recorded,
        "Unchanged reviewed sUSDS implementation mints shares only against transferred USDS, has no holder freeze or withdrawal lock, and funds SSR accrual through Vat.suck(vow) and UsdsJoin.exit.",
      );
    },
  },
  {
    id: "susds-wards-and-spbeam",
    label: "sUSDS ward roster and SPBEAM delegated SSR controller match the reviewed pin",
    async run(context) {
      const { client, blockNumber } = requireScenarioChain(context);
      const pin = scenarioFalsifierBlock(context, "susds-wards-and-spbeam");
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
      return compareEvidence(
        observed,
        recorded,
        "Replays sUSDS ward events since the reviewed pin and checks SPBEAM's immutable rate-setter runtime, bounds and halt wiring. Any new sUSDS ward could invoke UUPS upgrades outside PauseProxy.",
      );
    },
  },
  {
    id: "usds-holder-controls",
    label: "Underlying USDS proxy and implementation retain the reviewed holder controls",
    async run(context): Promise<ScenarioCheckVerdict> {
      const { blockNumber } = requireScenarioChain(context);
      const pin = scenarioFalsifierBlock(context, "usds-holder-controls");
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
      const pin = scenarioFalsifierBlock(context, "litepsm-exit-wiring");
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
      const pin = scenarioFalsifierBlock(context, "litepsm-wards");
      const recorded = ["lite-psm-mom", "pause-proxy"].map((id) => scenarioSourceAddress(context.record, id).toLowerCase()).sort();
      const observed = await replayWards(context, "lite-psm", pin, recorded);
      return compareEvidence(
        observed,
        recorded,
        "Replays ward events since the reviewed roster. An added ward could reopen the USDC exit outside the reviewed governance route.",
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
  {
    id: "susds-nav-rate",
    kind: "figure",
    recordField: { collection: "keyFigures", label: "sUSDS NAV share rate (chi)" },
    label: "ERC-4626 USDS-per-share NAV exchange rate and live SSR",
    async run(context) {
      const { blockNumber } = requireScenarioChain(context);
      const published = scenarioRecordedFigure(context, "sUSDS NAV share rate (chi)");
      const match = published.match(/^([\d.]+) USDS$/);
      if (!match) throw new Error(`Cannot parse recorded sUSDS NAV rate: ${published}`);
      const snap = await susdsVaultSnapshot(context, blockNumber);
      const precision = match[1]!.split(".")[1]?.length ?? 0;
      const denominator = 10n ** BigInt(18 - precision);
      const rounded = (snap.convertOneShare + denominator / 2n) / denominator;
      const recordedInt = BigInt(match[1]!.replace(".", ""));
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
      const published = scenarioRecordedFigure(context, "sUSDS vault assets");
      const match = published.match(/^([\d.]+)bn USDS$/);
      if (!match) throw new Error(`Cannot parse recorded sUSDS vault assets figure: ${published}`);
      const snap = await susdsVaultSnapshot(context, blockNumber);
      const precision = match[1]!.split(".")[1]?.length ?? 0;
      const denominator = 10n ** BigInt(27 - precision);
      const rounded = (snap.totalAssets + denominator / 2n) / denominator;
      const recordedInt = BigInt(match[1]!.replace(".", ""));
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
  sky.checks.litepsmCashAtPar,
  sky.checks.vowSurplus,
  sky.checks.sharedBookPositions,
  sky.checks.esmCanFire,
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
      const [snap, threshold, owners, modulesPage, guard] = await Promise.all([
        susdsVaultSnapshot(context, blockNumber),
        client.readContract({ address: safe, abi: ABI, functionName: "getThreshold", blockNumber }),
        client.readContract({ address: safe, abi: ABI, functionName: "getOwners", blockNumber }),
        client.readContract({ address: safe, abi: ABI, functionName: "getModulesPaginated", args: [SENTINEL, 10n], blockNumber }),
        readScenarioStoredAddress(context, 1, safe, SAFE_GUARD_SLOT, blockNumber),
      ]);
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
