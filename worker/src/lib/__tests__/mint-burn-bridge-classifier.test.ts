import { afterEach, describe, expect, it } from "vitest";
import { encodeAbiParameters, keccak256, parseAbiParameters } from "viem/utils";
import { classifyBridgeAwareBurnRows as classifyRows } from "../mint-burn-bridge-classifier";
import {
  MINT_BURN_CONFIGS, validateMintBurnBridgeDetection as validateDet,
  type MintBurnCcipBridgeDetectionConfig, type MintBurnCircleGatewayBridgeDetectionConfig,
  type MintBurnLayerZeroOftBridgeDetectionConfig, type MintBurnPaxosPathBridgeDetectionConfig,
  type MintBurnSecuritizeWormholeBridgeDetectionConfig, type MintBurnWormholeNttBridgeDetectionConfig,
} from "../mint-burn-contracts";
import { normalizeMintBurnBridgeDetections } from "../mint-burn-contracts-types";
import {
  ccipBridgeDetection, cctpBridgeDetection, circleGatewayBridgeDetection, layerZeroOftBridgeDetection,
  paxosPathBridgeDetection, securitizeWormholeBridgeDetection, wormholeNttBridgeDetection,
} from "../mint-burn-contracts-helpers";
import { BRIDGE_TOPICS as T } from "../mint-burn-bridge-classifier-protocols";
import { BRIDGE_RECEIPTS, makeBridgeRow as mkRow, rebindReceipt, receiptConfig, receiptContext, receiptRows, type BridgeReceipt } from "./mint-burn-bridge-classifier.test-support";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";
import { collectAffectedHours, persistMintBurnRows, recalcAffectedHours } from "../mint-burn-pipeline/persistence";
import type { MintBurnRow } from "../mint-burn-pipeline/types";

const fixtures = createLatestSchemaFixtureTracker();
afterEach(() => fixtures.closeAll());
const zero = `0x${"0".repeat(64)}`, other = "0x1111111111111111111111111111111111111111";
const bridgeConfigs = MINT_BURN_CONFIGS.filter((c) => c.bridgeDetection);
const sample = (name: string) => structuredClone(BRIDGE_RECEIPTS.find((f) => f.name === name)!);
const logFor = (f: BridgeReceipt, key: string) => f.logs.find((l) => l.topics[0] === key || l.logIndex === key)!;
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const arrange = (name: string) => { const fixture = sample(name), config = receiptConfig(fixture, bridgeConfigs); return { fixture, config, rows: receiptRows(fixture, config) }; };
const classify = (f: BridgeReceipt, c: typeof bridgeConfigs[number], rows: Parameters<typeof classifyRows>[0]) => classifyRows(rows, c.bridgeDetection, new Map([[f.transactionHash, receiptContext(f)]]));

describe("receipt-bound bridge classification", () => {
  it("classifies every real receipt by version, token, direction and movement identity", () => {
    for (const f of BRIDGE_RECEIPTS) {
      const { config, rows } = arrange(f.name);
      expect(rows.length, f.name).toBeGreaterThan(0);
      classify(f, config, rows);
      for (const r of rows) {
        const econ = f.name.startsWith("native-") || f.name === "economic-burn" || (f.name === "usdai-wrapped-mixed" && r.direction === "mint");
        expect([r.flow_type, r.burn_type, r.bridge_review_reason], `${f.name}:${r.id}`).toEqual([econ ? "standard" : "bridge_transfer", r.direction === "mint" ? null : econ ? "effective_burn" : "bridge_burn", null]);
      }
    }
  });

  it("requires receipt evidence for every configured bridge, including unresolved mints", () => {
    for (const cfg of bridgeConfigs) {
      for (const det of normalizeMintBurnBridgeDetections(cfg.bridgeDetection)) {
        expect(det.tokenAddress.toLowerCase()).toBe(cfg.contractAddress.toLowerCase());
        const pool = det.protocol === "layerzero-oft" ? det.knownBridgeContractAddresses[0] : det.knownBridgePoolAddresses[0];
        for (const direction of ["mint", "burn"] as const) {
          const r = mkRow({ direction, counterparty: pool });
          classifyRows([r], det, new Map([[r.tx_hash, { to: pool, inputSelector: "0xc7c7f5b3", logTopics: Object.values(T), logAddresses: [pool], receiptLogs: [] }]]));
          expect([r.flow_type, r.bridge_review_reason, r.burn_type], cfg.stablecoinId).toEqual(["standard", "known-bridge-pool-without-bridge-signal", "review_required"]);
          classifyRows([r], det, new Map([[r.tx_hash, null]]));
          expect(r.bridge_review_reason).toBe("tx-context-unavailable");
        }
      }
    }
  });

  it("covers every bridge config positively, using synthetic rebindings where needed", () => {
    for (const cfg of bridgeConfigs) {
      const originals = cfg.stablecoinId === "eurc-circle"
        ? BRIDGE_RECEIPTS.filter((f) => ["v1-send-direct", "v1-receive-direct", "v2-send-direct", "v2-receive"].includes(f.name))
        : BRIDGE_RECEIPTS.filter((f) => receiptConfig(f, bridgeConfigs) === cfg && !f.name.startsWith("native-") && f.name !== "economic-burn");
      expect(originals.length, cfg.stablecoinId).toBeGreaterThan(0);
      for (const orig of originals) {
        const src = receiptConfig(orig, bridgeConfigs), f = src === cfg ? orig : rebindReceipt(orig, src, cfg), rows = receiptRows(f, cfg);
        classify(f, cfg, rows);
        expect(rows.some((r) => r.flow_type === "bridge_transfer"), f.name).toBe(true);
      }
    }
  });

  it.each([true, false])("classifies a LayerZero OFT burn separately from an issuer burn (packet proof %s)", (withPacket) => {
    const { config, fixture } = arrange("usdai-send");
    const txLog = logFor(fixture, T.transfer);
    fixture.logs.unshift({ ...txLog, topics: [...txLog.topics], logIndex: "0x0", data: `0x${word(1n)}` });
    if (!withPacket) fixture.logs = fixture.logs.filter((l) => l.topics[0] !== T.packetSent);
    const rows = receiptRows(fixture, config);
    classify(fixture, config, rows);
    expect(rows.map((r) => [r.flow_type, r.burn_type])).toEqual([["standard", "effective_burn"], withPacket ? ["bridge_transfer", "bridge_burn"] : ["standard", "review_required"]]);
  });

  it.each(["wrong-emitter", "other-token", "other-amount", "other-account", "other-row-id", "duplicate-log-index", "no-receipt", "one-proof"] as const)(
    "rejects %s evidence without suppressing unrelated movements", (mut) => {
      for (const orig of BRIDGE_RECEIPTS.filter((f) => f.name !== "economic-burn")) {
        const { config, fixture } = arrange(orig.name);
        if (mut === "one-proof") { if (!fixture.name.startsWith("native-")) continue; fixture.logs.unshift({ ...fixture.logs[0], logIndex: "0x0" }); }
        const rows = receiptRows(fixture, config), c = receiptContext(fixture), tok = config.contractAddress.toLowerCase();
        if (mut === "wrong-emitter") for (const l of fixture.logs) { if (l.address.toLowerCase() !== tok) l.address = other; }
        if (mut === "other-token") for (const l of fixture.logs) { if (l.address.toLowerCase() === tok) l.address = other; }
        if (mut === "other-amount") {
          if (orig.name === "rlusd-receive") continue;
          for (const l of fixture.logs) { if (l.address.toLowerCase() === tok && l.topics[0] === T.transfer) l.data = `0x${word(BigInt(l.data) + 1n)}`; }
        }
        if (mut === "other-account") for (const r of rows) r.counterparty = other;
        if (mut === "other-row-id") for (const r of rows) r.id += "-99999";
        if (mut === "duplicate-log-index") fixture.logs.push({ ...fixture.logs[0] });
        if (mut === "no-receipt") delete c.receiptLogs;
        classifyRows(rows, config.bridgeDetection, new Map([[fixture.transactionHash, c]]));
        expect(rows.every((r) => r.flow_type === "standard"), `${orig.name}:${mut}`).toBe(true);
        if (fixture.name.startsWith("native-") && mut !== "other-account")
          expect(rows.map((r) => r.burn_type), mut).toEqual(mut === "one-proof" ? ["review_required", rows[1].direction === "burn" ? "effective_burn" : null] : ["review_required"]);
      }
    },
  );

  it("handles LZ route/zero-recipient checks, CCTP fee binding/non-reuse, USDO checked math, malformed evidence, and no-bridge burns", () => {
    for (const m of ["split-topic-emitter", "route", "guid", "wrong-direction"] as const) {
      const { fixture, config, rows } = arrange("usdai-executor-receive"), ep = logFor(fixture, T.packetDelivered);
      if (m === "split-topic-emitter") { const em = ep.address; ep.address = other; fixture.logs.push({ address: em, topics: [zero], data: "0x", logIndex: "0xffff" }); }
      if (m === "route") ep.data = ep.data.slice(0, -40) + other.slice(2);
      if (m === "guid") logFor(fixture, T.oftReceived).topics[1] = zero;
      if (m === "wrong-direction") logFor(fixture, T.transfer).topics[1] = other.padEnd(66, "0");
      classify(fixture, config, rows);
      expect(rows[0].flow_type, m).toBe("standard");
    }
    const fee = arrange("v2-receive-fee");
    fee.fixture.logs.unshift({ ...structuredClone(logFor(fee.fixture, "0x4")), logIndex: "0x0" });
    const feeRows = receiptRows(fee.fixture, fee.config);
    classify(fee.fixture, fee.config, feeRows);
    expect(feeRows.map((r) => r.flow_type)).toEqual(["standard", "bridge_transfer", "bridge_transfer"]);
    logFor(fee.fixture, "0x3").topics[1] = `0x${other.slice(2).padStart(64, "0")}`;
    classify(fee.fixture, fee.config, feeRows);
    expect([feeRows.map((r) => r.flow_type), feeRows[2].bridge_review_reason]).toEqual([["standard", "bridge_transfer", "standard"], null]);

    for (const name of ["v1-receive-direct", "native-burn", "native-mint"] as const) {
      const { fixture, config, rows } = arrange(name);
      if (name === "v1-receive-direct") fixture.logs = fixture.logs.filter((l) => l.topics[0] !== T.cctpV1Mint); else fixture.logs.pop();
      classify(fixture, config, rows);
      expect(rows[0]).toMatchObject({ flow_type: "standard", burn_type: "review_required", bridge_review_reason: "known-bridge-pool-without-bridge-signal" });
    }
    for (const overflow of [false, true]) {
      const { fixture, config } = arrange("usdo-receive-custom"), ev = logFor(fixture, T.ccipUsdoMinted);
      const rcpt = ev.data.slice(2, 66), srcAmt = overflow ? 2n ** 255n : 5n, sm = overflow ? 3n : 2n, dm = overflow ? 2n : 3n, amt = srcAmt * dm / sm;
      ev.data = `0x${rcpt}${word(srcAmt)}${word(amt - 1n)}${word(sm)}${word(dm)}`;
      fixture.logs.find((l) => l.address.toLowerCase() === config.contractAddress.toLowerCase() && l.topics[0] === T.transfer)!.data = `0x${word(amt)}`;
      const rows = receiptRows(fixture, config); classify(fixture, config, rows);
      expect(rows[0].flow_type).toBe(overflow ? "standard" : "bridge_transfer");
    }
    const v1 = arrange("v1-send-direct"), dup = (sig: string, idx: string) => ({ ...structuredClone(logFor(v1.fixture, sig)), logIndex: idx });
    const dep = v1.fixture.logs[v1.fixture.logs.length - 1];
    v1.fixture.logs.push(dup(T.burn, "0xfffd"), { ...structuredClone(v1.fixture.logs.find((l) => l.topics[2] === zero)!), logIndex: "0xfffe" }, dup(T.messageSent, "0xffff"), { ...structuredClone(dep), logIndex: "0x10000" });
    const v1Rows = receiptRows(v1.fixture, v1.config); classify(v1.fixture, v1.config, v1Rows);
    expect([v1Rows.map((r) => r.flow_type), v1Rows[1].burn_type]).toEqual([["bridge_transfer", "standard"], "review_required"]);

    for (const m of ["equal-fee", "invalid-data", "unaligned-unrelated-log", "invalid-message", "missing-packet"] as const) {
      const f = sample(m === "missing-packet" ? "usdai-executor-receive" : "v2-receive-fee"), cfg = receiptConfig(f, bridgeConfigs);
      if (m === "equal-fee") {
        const p = logFor(f, "0x2"), fe = logFor(f, "0x4"), fm = logFor(f, "0x3");
        fe.data = p.data; fe.topics[2] = p.topics[2]; fm.data = p.data; fm.topics[2] = p.topics[2]; logFor(f, "0x5").data = p.data + p.data.slice(2);
      }
      if (m === "invalid-data" || m === "unaligned-unrelated-log") f.logs.push({ address: other, topics: [], data: m === "invalid-data" ? "0xz" : "0x01", logIndex: "0xffff" });
      if (m === "invalid-message") logFor(f, T.cctpV2Received).data = "0x";
      if (m === "missing-packet") f.logs = f.logs.filter((l) => l.topics[0] !== T.packetDelivered);
      const rows = receiptRows(f, cfg); classify(f, cfg, rows);
      const unr = ["invalid-data", "invalid-message", "missing-packet"].includes(m);
      expect(rows.every((r) => r.flow_type === (unr ? "standard" : "bridge_transfer") && (unr ? r.bridge_review_reason != null : r.bridge_review_reason === null)), m).toBe(true);
    }
    const zr = arrange("usdai-executor-receive"), dead = `0x${"0".repeat(60)}dead`;
    const zDet: MintBurnLayerZeroOftBridgeDetectionConfig = { ...(zr.config.bridgeDetection as MintBurnLayerZeroOftBridgeDetectionConfig), zeroRecipientAddress: dead };
    logFor(zr.fixture, T.oftReceived).topics[2] = zero; logFor(zr.fixture, T.transfer).topics[2] = dead;
    const zRows = receiptRows(zr.fixture, zr.config);
    classifyRows(zRows, zDet, new Map([[zr.fixture.transactionHash, receiptContext(zr.fixture)]]));
    expect(zRows.map((r) => r.flow_type)).toEqual(["bridge_transfer"]);
    const noBr = mkRow(); classifyRows([noBr], undefined, new Map()); expect(noBr.burn_type).toBe("effective_burn");
  });

  it.each([["usdai-wrapped-mixed", 1, 0, 10000], ["native-burn", 0, 1, -10000], ["native-mint", 1, 0, 10000]] as const)("counts %s in hourly flows", async (name, mint_count, burn_count, net_flow_usd) => {
    const { fixture, config } = arrange(name);
    const rows: MintBurnRow[] = receiptRows(fixture, config).map((r) => ({ ...r,
      stablecoin_id: config.stablecoinId, symbol: config.symbol, chain_id: config.chain.chainId,
      amount: 10000, amount_raw: "10000000000", below_display_threshold: 0, amount_usd: 10000, price_used: 1, price_timestamp: 3601, price_source: "supply-history",
      block_number: fixture.blockNumber, timestamp: 3601, explorer_tx_url: `https://arbiscan.io/tx/${fixture.transactionHash}` }));
    classify(fixture, config, rows);
    const { sqlite, db } = fixtures.open(), affected = collectAffectedHours(rows);
    for (const r of rows) await persistMintBurnRows(db, [r], affected);
    await recalcAffectedHours(db, affected);
    expect(sqlite.prepare("SELECT mint_count, burn_count, net_flow_usd FROM mint_burn_hourly").get()).toEqual({ mint_count, burn_count, net_flow_usd });
  });
});

describe("multi-chain helpers, Wormhole NTT and composite detection", () => {
  const [tok, mgr, xcvr, pool, rcpt] = [2, 3, 4, 5, 6].map((n) => `0x${String(n).repeat(40)}`);
  const pad = (a: string) => `0x${a.slice(2).padStart(64, "0")}` as `0x${string}`;
  const sendData = encodeAbiParameters(parseAbiParameters("uint16,(bytes32,bytes32,bytes,bytes)"), [30, [pad(mgr), pad(rcpt), "0x1234", "0x"]]);
  const ntt: MintBurnWormholeNttBridgeDetectionConfig = { protocol: "wormhole-ntt", tokenAddress: tok, nttManagerAddress: mgr, transceiverAddresses: [xcvr], knownBridgePoolAddresses: [mgr] };
  const lg = (address: string, topics: string[], data: string, logIndex: string) => ({ address, topics, data, logIndex });
  const ctx = (receiptLogs: ReturnType<typeof lg>[]) => ({ to: mgr, inputSelector: "0x", logTopics: [], logAddresses: [], receiptLogs });

  it("parameterizes helpers, classifies Wormhole NTT, and handles composite bridgeDetection[]", () => {
    for (const c of ["ethereum", "arbitrum", "base", "optimism", "polygon", "avalanche", "unichain"]) { const cfg = cctpBridgeDetection([], "usdc-circle", c); expect(cfg.deployments.map((d) => d.version)).toEqual([1, 2]); validateDet(cfg); }
    for (const c of ["linea", "sonic", "worldchain", "ink", "xlayer", "arc", "plasma"]) { const cfg = cctpBridgeDetection([], "usdc-circle", c); expect(cfg.deployments.map((d) => d.version)).toEqual([2]); validateDet(cfg); }
    expect(() => cctpBridgeDetection([], "usdc-circle", "fantom")).toThrow(/Unreviewed/);
    const baseCcip = ccipBridgeDetection([pool], "usdc-circle", undefined, undefined, undefined, "base"); validateDet(baseCcip);
    expect([layerZeroOftBridgeDetection([pool], "usdc-circle", "base").endpointId, layerZeroOftBridgeDetection([pool], "usdc-circle", "sonic").endpointAddress, layerZeroOftBridgeDetection([pool], "usdc-circle", "ink").endpointAddress])
      .toEqual([30184, "0x6f475642a6e85809b1c36fa62763669b1b48dd5b", "0xca29f3a6f966cb2fc0de625f8f325c0c46dbe958"]);
    expect(() => layerZeroOftBridgeDetection([pool], "usdc-circle", "fantom")).toThrow(/Unreviewed/);
    const nttCfg = wormholeNttBridgeDetection(mgr, [xcvr], "usdc-circle", "ethereum"); validateDet(nttCfg);
    for (const bad of [{ ...nttCfg, transceiverAddresses: [] }, [], [nttCfg, baseCcip]]) expect(() => validateDet(bad)).toThrow();
    const tx = "0xntt", amt = `0x${word(500n)}`, run = (rows: ReturnType<typeof mkRow>[], det: Parameters<typeof classifyRows>[1], logs: ReturnType<typeof lg>[]) => classifyRows(rows, det, new Map([[tx, ctx(logs)]]));
    const out = [lg(tok, [T.transfer, pad(mgr), zero], amt, "0x1"), lg(xcvr, [T.nttSendTransceiverMessage], sendData, "0x2"), lg(mgr, [T.nttTransferSent, pad(rcpt), pad(rcpt)], `0x${word(500n)}${word(0n)}${word(30n)}${word(1n)}`, "0x3")];
    const row = mkRow({ id: `ethereum-${tx}-1`, tx_hash: tx, direction: "burn", counterparty: mgr });
    run([row], ntt, out);
    expect(row).toMatchObject({ flow_type: "bridge_transfer", burn_type: "bridge_burn", bridge_review_reason: null });
    for (const mut of ["no-xcvr", "bad-xcvr", "bad-chain", "bad-amt"] as const) {
      const logs = structuredClone(out), r = mkRow({ id: `ethereum-${tx}-1`, tx_hash: tx, direction: "burn", counterparty: mgr });
      if (mut === "no-xcvr") logs.splice(1, 1); else if (mut === "bad-xcvr") logs[1]!.address = other;
      else logs[2]!.data = `0x${word(mut === "bad-amt" ? 501n : 500n)}${word(0n)}${word(mut === "bad-chain" ? 99n : 30n)}${word(1n)}`;
      run([r], ntt, logs); expect(r, mut).toMatchObject({ flow_type: "standard", burn_type: "review_required" });
    }
    const d1 = `0x${word(77n)}`, d2 = `0x${word(78n)}`, xcvr2 = `0x${"8".repeat(40)}`, ntt2: MintBurnWormholeNttBridgeDetectionConfig = { ...ntt, transceiverAddresses: [xcvr, xcvr2] };
    const mkRecv = (a: string, i: string) => lg(a, [T.nttReceivedMessage], `0x${word(88n)}${word(30n)}${pad(mgr).slice(2)}${word(1n)}`, i);
    const mkAtt = (d: string, x: string, i: string) => lg(mgr, [T.nttMessageAttestedTo], `${d}${pad(x).slice(2)}${word(0n)}`, i);
    const mkRed = (d: string, i: string) => lg(mgr, [T.nttTransferRedeemed, d], "0x", i);
    const mkMint = (i: string) => lg(tok, [T.transfer, zero, pad(rcpt)], amt, i);
    const aux = lg(tok, [T.mint, pad(mgr), pad(rcpt)], amt, "0x4");
    for (const [logs, ef, eb] of [
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), mkMint("0x4")], "bridge_transfer", null],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), aux, mkMint("0x5")], "bridge_transfer", null],
      [[mkRed(d1, "0x3"), mkMint("0x4")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d2, xcvr, "0x2"), mkRed(d1, "0x3"), mkMint("0x4")], "standard", "review_required"],
      [[mkRecv(xcvr2, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), mkMint("0x4")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRecv(xcvr, "0x3"), mkAtt(d2, xcvr, "0x4"), mkRed(d1, "0x5"), mkMint("0x6")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x3"), mkRed(d1, "0x4"), mkMint("0x5")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), mkMint("0x5")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), lg(tok, [T.mint, pad(mgr), pad(rcpt)], `0x${word(501n)}`, "0x4"), mkMint("0x5")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), lg(tok, [T.mint, pad(mgr), pad(other)], amt, "0x4"), mkMint("0x5")], "standard", "review_required"],
      [[mkRecv(xcvr, "0x1"), mkAtt(d1, xcvr, "0x2"), mkRed(d1, "0x3"), lg(other, [zero], "0x", "0x4"), mkMint("0x5")], "standard", null],
    ] as const) {
      const r = mkRow({ id: `ethereum-${tx}-${Number(logs[logs.length - 1]!.logIndex)}`, tx_hash: tx, direction: "mint", counterparty: rcpt });
      run([r], ntt2, [...logs]); expect([r.flow_type, r.burn_type]).toEqual([ef, eb]);
    }
    const ccip: MintBurnCcipBridgeDetectionConfig = { protocol: "ccip", tokenAddress: tok, knownBridgePoolAddresses: [pool] };
    const cRows = [[1, pool], [3, mgr], [6, pool], [7, other]].map(([i, cp]) => mkRow({ id: `ethereum-${tx}-${i}`, tx_hash: tx, direction: "burn", counterparty: cp as string }));
    run(cRows, [ccip, ntt], [lg(tok, [T.transfer, pad(pool), zero], amt, "0x1"), lg(pool, [T.ccipBurned, pad(rcpt)], amt, "0x2"),
      { ...out[0]!, logIndex: "0x3" }, { ...out[1]!, logIndex: "0x4" }, { ...out[2]!, logIndex: "0x5" }, lg(tok, [T.transfer, pad(pool), zero], `0x${word(2n)}`, "0x6"), lg(tok, [T.transfer, pad(other), zero], `0x${word(3n)}`, "0x7")]);
    expect(cRows.map((r) => [r.flow_type, r.burn_type])).toEqual([["bridge_transfer", "bridge_burn"], ["bridge_transfer", "bridge_burn"], ["standard", "review_required"], ["standard", "effective_burn"]]);
  });

  it.each([
    ["pull-then-burn", "pull-then-burn", ["fund", "burn", "pkt", "oft"], [["bridge_transfer", "bridge_burn"]]],
    ["no-funding", "pull-then-burn", ["burn", "pkt", "oft"], [["standard", "review_required"]]],
    ["no-packet", "pull-then-burn", ["fund", "burn", "oft"], [["standard", "review_required"]]],
    ["packet-before-burn", "pull-then-burn", ["fund", "pkt", "burn", "oft"], [["standard", "review_required"]]],
    ["extra-native-burn", "pull-then-burn", ["fund", "burn", "pkt", "oft", "native"], [["bridge_transfer", "bridge_burn"], ["standard", "effective_burn"]]],
    ["missing-adapter-burn", "pull-then-burn", ["fund", "native", "pkt", "oft"], [["standard", "effective_burn"]]],
    ["unfunded-plus-native", "pull-then-burn", ["burn", "native", "pkt", "oft"], [["standard", "review_required"], ["standard", "effective_burn"]]],
    ["direct-mixed", "direct", ["burn", "native", "pkt", "oft"], [["standard", "review_required"], ["bridge_transfer", "bridge_burn"]]],
  ] as const)("enforces explicit OFT debit mode (%s)", (_name, debitMode, seq, expected) => {
    const adapter = pool, ep: `0x${string}` = `0x${"7".repeat(40)}`, user = other, tx = "0xoft", amt = `0x${word(500n)}`;
    const hdr = `${word(1n).slice(-16)}${(30101).toString(16).padStart(8, "0")}${pad(adapter).slice(2)}${(30110).toString(16).padStart(8, "0")}${pad(rcpt).slice(2)}`;
    const guid = keccak256(`0x${hdr}`), pktData = encodeAbiParameters(parseAbiParameters("bytes,bytes,address"), [`0x01${hdr}${guid.slice(2)}`, "0x", ep]);
    const oftDet: MintBurnLayerZeroOftBridgeDetectionConfig = { protocol: "layerzero-oft", tokenAddress: tok, endpointAddress: ep, endpointId: 30101, oappAddress: adapter, knownBridgeContractAddresses: [adapter], debitMode };
    const logs = seq.map((k, i) => {
      const idx = `0x${(i + 1).toString(16)}`;
      if (k === "fund") return lg(tok, [T.transfer, pad(user), pad(adapter)], amt, idx);
      if (k === "burn") return lg(tok, [T.transfer, pad(adapter), zero], amt, idx);
      if (k === "native") return lg(tok, [T.transfer, pad(user), zero], amt, idx);
      if (k === "pkt") return lg(ep, [T.packetSent], pktData, idx);
      return lg(adapter, [T.oftSent, guid, pad(user)], `0x${word(30110n)}${word(500n)}${word(500n)}`, idx);
    });
    const rows = logs.filter((l) => l.topics[0] === T.transfer && l.topics[2] === zero).map((l) => mkRow({ id: `ethereum-${tx}-${Number(l.logIndex)}`, tx_hash: tx, direction: "burn", counterparty: `0x${l.topics[1]!.slice(-40)}` }));
    classifyRows(rows, oftDet, new Map([[tx, ctx(logs)]]));
    expect(rows.map((r) => [r.flow_type, r.burn_type])).toEqual(expected);
  });

  it("classifies Paxos PATH and Securitize Wormhole proofs and fails closed on partial/forged receipts", () => {
    const run = (chain: string, token: string, det: Parameters<typeof classifyRows>[1], logs: ReturnType<typeof lg>[], to = other) => {
      const tx = "0xbr";
      const rows = logs.filter((l) => l.address === token && l.topics[0] === T.transfer && (l.topics[1] === zero || l.topics[2] === zero)).map((l) => {
        const direction = l.topics[1] === zero ? "mint" as const : "burn" as const;
        return mkRow({ id: `${chain}-${tx}-${Number(l.logIndex)}`, tx_hash: tx, direction, counterparty: `0x${l.topics[direction === "mint" ? 2 : 1]!.slice(-40)}` });
      });
      classifyRows(rows, det, new Map([[tx, { ...ctx(logs), to }]]));
      return rows.map((r) => [r.flow_type, r.burn_type]);
    };
    const [usdg, msgr, user, dest, router] = ["0x004b506865409877c9fa29bfb1eba929984b9bbc", "0x9db353112a0b78cc12aead618f792c826d5c679a",
      "0x616871843984c0e3f78ff5f6df1101de5838e247", "0x1f3106276a4bb554378617641d2749aff9fa1e02", "0x666156ab52bb9984f5c3985726f048dd4a73887a"];
    const pDet = paxosPathBridgeDetection(msgr, 3, "usdg-paxos", "arbitrum"); validateDet(pDet);
    for (const bad of [{ ...pDet, assetDomainId: 0 }, { ...pDet, maxFeeRaw: "-1" }] as MintBurnPaxosPathBridgeDetectionConfig[]) expect(() => validateDet(bad)).toThrow();
    const id = `0x${word(9n)}`, sAmt = 2_000_000_025n, gross = 10_000_000n, net = 9_980_000n;
    const pInit = (d: bigint, i: string) => lg(msgr, [T.paxosPathSendInitiated, pad(user), id], `0x${word(2n)}${word(254n)}${word(4n)}${pad(user).slice(2)}${word(d)}${word(sAmt)}${word(0n)}${word(0n)}${word(1n)}`, i);
    const pComp = (i: string) => lg(msgr, [T.paxosPathSendCompleted, id, pad(dest)], `0x${word(1n)}${pad(usdg).slice(2)}${word(net)}`, i);
    const pT = (f: string, t: string, v: bigint, i: string) => lg(usdg, [T.transfer, f === zero ? zero : pad(f), t === zero ? zero : pad(t)], `0x${word(v)}`, i);
    const pBurn = (i: string) => pT(user, zero, sAmt, i), pFee = [pT(zero, msgr, gross, "0x2"), pT(msgr, dest, net, "0x3"), pComp("0x4")];
    for (const [det, logs, exp, to] of [
      [pDet, [pBurn("0x13"), pInit(3n, "0x14")], [["bridge_transfer", "bridge_burn"]], router],
      [pDet, [pBurn("0x13"), pInit(2n, "0x14")], [["standard", "review_required"]]],
      [pDet, [pT(user, zero, 1n, "0x13"), pInit(2n, "0x14")], [["standard", "effective_burn"]]],
      [pDet, [pT(zero, dest, net, "0x1e"), pComp("0x1f")], [["bridge_transfer", null]]],
      [pDet, pFee, [["bridge_transfer", null]]],
      [{ ...pDet, maxFeeRaw: "19999" }, pFee, [["standard", "review_required"]]],
      [pDet, [pBurn("0x10"), pInit(3n, "0x12")], [["standard", "review_required"]]],
      [pDet, [pBurn("0x10"), pInit(3n, "0x11"), pInit(3n, "0x12")], [["bridge_transfer", "bridge_burn"]]],
      [pDet, [pT(zero, dest, net, "0x1"), pBurn("0x2")], [["standard", null], ["standard", "effective_burn"]]],
    ] as const) expect(run("arbitrum", usdg, det, [...logs], to)).toEqual(exp);

    const [buidl, br, core, src, ts, dst] = ["0x2d5bdc96d9c8aabbdb38c9a27398513e7e5ef84f", "0x5ca7e5e00c16f8a1ad05da9651312a6f354ede0e",
      "0x98f3c9e6e3face36baad05fe09d375ef1464288b", "0x8e2dbe8cfc821e36be5d95b7eb5a08f4d909ef45", "0xa4e91bcbb048d83543b379b8ff101d2e3ec6975b", "0x4838273660118842441261996093c9507d3390a4"] as const;
    const sDet = securitizeWormholeBridgeDetection([br], "buidl-blackrock", "bsc"); validateDet(sDet);
    expect(() => securitizeWormholeBridgeDetection([br], "buidl-blackrock", "fantom")).toThrow(/Unreviewed/);
    expect(() => validateDet({ ...sDet, bridgeAddresses: [] } as MintBurnSecuritizeWormholeBridgeDetectionConfig)).toThrow();
    const wh = lg(core, [T.wormholeLogMessagePublished, pad(br)], encodeAbiParameters(parseAbiParameters("uint64,uint32,bytes,uint8"), [1n, 0, "0x1234", 201]), "0x79");
    const sEvt = lg(br, [T.securitizeBridgeSend, pad(buidl), pad(src)], encodeAbiParameters(parseAbiParameters("uint16,bytes32,string,uint256"), [2, pad(src), "inv1", 1_000_000n]), "0x7f");
    const rEvt = lg(br, [T.securitizeBridgeReceive], encodeAbiParameters(parseAbiParameters("uint16,address,bytes32,bytes32,string,uint256"), [2, buidl, pad(dst), pad(dst), "inv1", 9_995_000n]), "0x125");
    const dsB = (w: string, r: string, i: string) => lg(buidl, [T.dsTokenBurn, pad(w)], encodeAbiParameters(parseAbiParameters("uint256,string"), [1_000_000n, r]), i);
    const dsI = (w: string, i: string) => lg(buidl, [T.dsTokenIssue, pad(w)], `0x${word(9_995_000n)}${word(0n)}`, i);
    const sT = (f: string, t: string, v: bigint, i: string) => lg(buidl, [T.transfer, f === zero ? zero : pad(f), t === zero ? zero : pad(t)], `0x${word(v)}`, i);
    const burn = sT(src, zero, 1_000_000n, "0x7c");
    for (const [logs, exp] of [
      [[wh, sT(src, ts, 1_000_000n, "0x7a"), dsB(ts, "bridge", "0x7b"), sT(ts, zero, 1_000_000n, "0x7c"), sEvt], [["bridge_transfer", "bridge_burn"]]],
      [[wh, dsB(src, "bridge", "0x7b"), burn, sEvt], [["bridge_transfer", "bridge_burn"]]],
      [[wh, dsB(other, "bridge", "0x7b"), sT(other, zero, 1_000_000n, "0x7c"), sEvt], [["standard", "review_required"]]],
      [[dsB(src, "bridge", "0x7b"), burn, sEvt], [["standard", "review_required"]]],
      [[dsI(dst, "0x123"), sT(zero, dst, 9_995_000n, "0x124"), rEvt], [["bridge_transfer", null]]],
      [[dsI(ts, "0x122"), sT(zero, ts, 9_995_000n, "0x123"), sT(ts, dst, 9_995_000n, "0x124"), rEvt], [["bridge_transfer", null]]],
      // Bridge evidence that proves nothing must never settle as an ordinary flow.
      [[dsB(src, "bridge", "0x7b"), burn], [["standard", "review_required"]]],
      [[wh, dsB(src, "bridge", "0x7b"), burn, { ...sEvt, address: other }], [["standard", "review_required"]]],
      [[wh, dsB(src, "", "0x7b"), burn, { ...sEvt, data: "0x" }], [["standard", "review_required"]]],
      [[dsI(dst, "0x123"), sT(zero, dst, 9_995_000n, "0x124"), { ...rEvt, data: "0x" }], [["standard", "review_required"]]],
      [[burn, dsI(dst, "0x123"), sT(zero, dst, 9_995_000n, "0x124"), { ...rEvt, data: "0x" }], [["standard", "effective_burn"], ["standard", "review_required"]]],
      [[dsI(dst, "0x1"), sT(zero, dst, 9_995_000n, "0x2"), dsB(src, "", "0x3"), sT(src, zero, 1_000_000n, "0x4")], [["standard", null], ["standard", "effective_burn"]]],
    ] as const) expect(run("bsc", buidl, sDet, [...logs])).toEqual(exp);

    const usdc = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", gDet = circleGatewayBridgeDetection("usdc-circle", "ethereum");
    validateDet(gDet);
    for (const c of ["fantom", "avalanche", "optimism", "polygon"]) expect(() => circleGatewayBridgeDetection("usdc-circle", c)).toThrow(/Unreviewed/);
    expect(() => validateDet({ ...gDet, gatewayWalletAddress: gDet.gatewayMinterAddress } as MintBurnCircleGatewayBridgeDetectionConfig)).toThrow();
    const [gM, gW, gFee] = [gDet.gatewayMinterAddress, gDet.gatewayWalletAddress, "0xfbaf3a19b1c02b8bef52a7e9fa855c86c69ab95c"] as const;
    const gT = (f: string, t: string, v: bigint, i: string) => lg(usdc, [T.transfer, f === zero ? zero : pad(f), t === zero ? zero : pad(t)], `0x${word(v)}`, i);
    const gMint = (m: string, to: string, v: bigint, i: string) => lg(usdc, [T.mint, pad(m), pad(to)], `0x${word(v)}`, i);
    const gBurn = (b: string, v: bigint, i: string) => lg(usdc, [T.burn, pad(b)], `0x${word(v)}`, i);
    const gAtt = (to: string, v: bigint, i: string, spec = 1n, tok = usdc) =>
      lg(gM, [T.gatewayAttestationUsed, pad(tok), pad(to), `0x${word(spec)}`], `0x${word(0n)}${pad(user).slice(2)}${pad(user).slice(2)}${word(v)}`, i);
    const gEv = (v: bigint, fee: bigint, i: string, spec = 2n, avail = v + fee, withdr = 0n, tok = usdc, dep = user) =>
      lg(gW, [T.gatewayBurned, pad(tok), pad(dep), `0x${word(spec)}`], `0x${word(0n)}${pad(dest).slice(2)}${pad(user).slice(2)}${word(v)}${word(fee)}${word(avail)}${word(withdr)}`, i);
    const gInsuff = (i: string, req = 215n, avail = 200n, withdr = 10n, tok = usdc, dep = user) =>
      lg(gW, [T.gatewayInsufficientBalance, pad(tok), pad(dep)], `0x${word(req)}${word(avail)}${word(withdr)}`, i);
    for (const [logs, exp] of [
      // Multi-event forward-summing Gateway burn with bound InsufficientBalance + distinct hashes + EOA burn negative control
      [[gEv(100n, 5n, "0x1", 1n), gInsuff("0x2", 215n, 200n, 10n), gEv(200n, 10n, "0x3", 2n, 200n, 10n), gT(gW, gFee, 15n, "0x4"), gBurn(gW, 300n, "0x5"), gT(gW, zero, 300n, "0x6"), gBurn(other, 50n, "0x7"), gT(other, zero, 50n, "0x8")],
        [["bridge_transfer", "bridge_burn"], ["standard", "effective_burn"]]],
      // Valid leading InsufficientBalance + two independently settled batches with distinct specHashes
      [[gInsuff("0x1", 110n, 100n, 5n), gEv(100n, 5n, "0x2", 1n, 100n, 5n), gT(gW, gFee, 5n, "0x3"), gBurn(gW, 100n, "0x4"), gT(gW, zero, 100n, "0x5"), gEv(200n, 10n, "0x6", 2n), gT(gW, gFee, 10n, "0x7"), gBurn(gW, 200n, "0x8"), gT(gW, zero, 200n, "0x9")],
        [["bridge_transfer", "bridge_burn"], ["bridge_transfer", "bridge_burn"]]],
      // Zero-fee Gateway burn requires the 0-valued fee Transfer log; omitting it fails closed
      [[gEv(100n, 0n, "0x1", 1n), gT(gW, gFee, 0n, "0x2"), gBurn(gW, 100n, "0x3"), gT(gW, zero, 100n, "0x4")], [["bridge_transfer", "bridge_burn"]]],
      [[gEv(100n, 0n, "0x1", 1n), gBurn(gW, 100n, "0x2"), gT(gW, zero, 100n, "0x3")], [["standard", "review_required"]]],
      // Suffix-match rejections: contiguous partial sum, index gap before B, and malformed marker before B
      [[gEv(100n, 5n, "0x1", 1n), gEv(200n, 10n, "0x2", 2n), gT(gW, gFee, 10n, "0x3"), gBurn(gW, 200n, "0x4"), gT(gW, zero, 200n, "0x5")], [["standard", "review_required"]]],
      [[gEv(100n, 5n, "0x1", 1n), gEv(200n, 10n, "0x3", 2n), gT(gW, gFee, 10n, "0x4"), gBurn(gW, 200n, "0x5"), gT(gW, zero, 200n, "0x6")], [["standard", "review_required"]]],
      [[gEv(100n, 5n, "0x1", 1n), { ...gInsuff("0x2"), data: "0x" }, gEv(200n, 10n, "0x3", 2n), gT(gW, gFee, 10n, "0x4"), gBurn(gW, 200n, "0x5"), gT(gW, zero, 200n, "0x6")], [["standard", "review_required"]]],
      // Malformed leading InsufficientBalance and contradictory requested/balance/depositor/token markers
      [[{ ...gInsuff("0x1"), data: "0x" }, gEv(200n, 10n, "0x2", 1n), gT(gW, gFee, 10n, "0x3"), gBurn(gW, 200n, "0x4"), gT(gW, zero, 200n, "0x5")], [["standard", "review_required"]]],
      [[gInsuff("0x1", 210n, 200n, 10n), gEv(200n, 10n, "0x2", 1n, 200n, 10n), gT(gW, gFee, 10n, "0x3"), gBurn(gW, 200n, "0x4"), gT(gW, zero, 200n, "0x5")], [["standard", "review_required"]]],
      [[gInsuff("0x1", 215n, 210n, 0n), gEv(200n, 10n, "0x2", 1n, 200n, 10n), gT(gW, gFee, 10n, "0x3"), gBurn(gW, 200n, "0x4"), gT(gW, zero, 200n, "0x5")], [["standard", "review_required"]]],
      [[gInsuff("0x1", 215n, 200n, 10n, usdc, other), gEv(200n, 10n, "0x2", 1n, 200n, 10n), gT(gW, gFee, 10n, "0x3"), gBurn(gW, 200n, "0x4"), gT(gW, zero, 200n, "0x5")], [["standard", "review_required"]]],
      [[gInsuff("0x1", 215n, 200n, 10n, other, user), gEv(200n, 10n, "0x2", 1n, 200n, 10n), gT(gW, gFee, 10n, "0x3"), gBurn(gW, 200n, "0x4"), gT(gW, zero, 200n, "0x5")], [["standard", "review_required"]]],
      // Duplicate transferSpecHash rejected on GatewayWallet (within a batch and across batches) and GatewayMinter
      [[gEv(100n, 5n, "0x1", 2n), gEv(200n, 10n, "0x2", 2n), gT(gW, gFee, 15n, "0x3"), gBurn(gW, 300n, "0x4"), gT(gW, zero, 300n, "0x5")], [["standard", "review_required"]]],
      [[gEv(100n, 5n, "0x1", 2n), gT(gW, gFee, 5n, "0x2"), gBurn(gW, 100n, "0x3"), gT(gW, zero, 100n, "0x4"), gEv(200n, 10n, "0x5", 2n), gT(gW, gFee, 10n, "0x6"), gBurn(gW, 200n, "0x7"), gT(gW, zero, 200n, "0x8")], [["standard", "review_required"], ["standard", "review_required"]]],
      // Fail-closed burn controls: wrong fee, balance mismatch (val+fee != avail+withdr), missing Burn
      [[gEv(100n, 5n, "0x1", 1n), gT(gW, gFee, 4n, "0x2"), gBurn(gW, 100n, "0x3"), gT(gW, zero, 100n, "0x4")], [["standard", "review_required"]]],
      [[gEv(100n, 5n, "0x1", 1n, 99n, 0n), gT(gW, gFee, 5n, "0x2"), gBurn(gW, 100n, "0x3"), gT(gW, zero, 100n, "0x4")], [["standard", "review_required"]]],
      [[gEv(100n, 5n, "0x1", 1n), gT(gW, gFee, 5n, "0x2"), gT(gW, zero, 100n, "0x3")], [["standard", "review_required"]]],
      // Multi-mint with distinct hashes + EOA mint negative control, duplicate-hash mint rejection, plus fail-closed mint controls
      [[gMint(gM, dest, 500n, "0x1"), gT(zero, dest, 500n, "0x2"), gAtt(dest, 500n, "0x3", 1n), gMint(gM, dest, 600n, "0x4"), gT(zero, dest, 600n, "0x5"), gAtt(dest, 600n, "0x6", 2n), gMint(other, dest, 99n, "0x7"), gT(zero, dest, 99n, "0x8")],
        [["bridge_transfer", null], ["bridge_transfer", null], ["standard", null]]],
      [[gMint(gM, dest, 500n, "0x1"), gT(zero, dest, 500n, "0x2"), gAtt(dest, 500n, "0x3", 1n), gMint(gM, dest, 600n, "0x4"), gT(zero, dest, 600n, "0x5"), gAtt(dest, 600n, "0x6", 1n)],
        [["standard", "review_required"], ["standard", "review_required"]]],
      [[gMint(gM, dest, 500n, "0x1"), gT(zero, dest, 500n, "0x2")], [["standard", "review_required"]]],
      [[gMint(other, dest, 500n, "0x1"), gT(zero, dest, 500n, "0x2"), gAtt(dest, 500n, "0x3", 1n)], [["standard", "review_required"]]],
      [[gMint(gM, dest, 500n, "0x1"), gT(zero, dest, 500n, "0x2"), { ...gAtt(dest, 500n, "0x3", 1n), data: "0x" }], [["standard", "review_required"]]],
    ] as const) expect(run("ethereum", usdc, gDet, [...logs])).toEqual(exp);
  });
});
