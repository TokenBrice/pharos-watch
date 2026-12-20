import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { CHAIN_META } from "@shared/types/chain-identity";
import {
  DonationSchema,
  TransferDonationsFileSchema,
  assertDonationCreditContinuity,
  fundingTransferId,
  type Donation,
  type FundingChain,
} from "@shared/lib/funding/schema";
import { isUnpricedDonation } from "@shared/lib/funding/helpers";
import {
  DONOR_KEY_QUALIFYING_STABLECOINS,
  resolveDonorKeyQualifyingStablecoin,
} from "@shared/lib/funding/donor-eligibility";
import {
  assertCliUsage,
  parseCliInteger,
  parseStrictCliArgs,
  requireCliString,
  runDirectCli,
} from "../lib/cli-args.mjs";
import { renderMarkdownRows } from "../lib/markdown-report";

const SAFE = "0x5d698362edb8aea1c2b2483096bdee3265d860db";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const LEDGER = "shared/data/funding/donations.json";
const address = z
  .string()
  .toLowerCase()
  .regex(/^0x[a-f0-9]{40}$/);
const hash = z
  .string()
  .toLowerCase()
  .regex(/^0x[a-f0-9]{64}$/);
const hex = z.string().regex(/^0x[a-f0-9]+$/i);
const transferSchema = z
  .object({
    chain: DonationSchema.shape.chain,
    tx_hash: hash,
    block_timestamp: DonationSchema.shape.block_timestamp,
    from_address: address,
    to_address: address,
    token_address: address.nullable(),
    asset_symbol: z.string().trim().min(1).toUpperCase(),
    amount_decimal: z.number().nonnegative(),
    transfer_discriminator: DonationSchema.shape.transfer_discriminator.unwrap(),
    receiptVerified: z.boolean(),
    safeExecution: z.boolean(),
    outbound: z.boolean(),
    spam: z.boolean().default(false),
  })
  .strict()
  .refine((row) => row.transfer_discriminator.startsWith("log:") === Boolean(row.token_address), "Wrong transfer type");
type Transfer = z.output<typeof transferSchema>;

export function fundingWindows(ledger: Donation[], lookbackDays: number) {
  return DonationSchema.shape.chain.options.map((chain) => {
    const cursor = ledger
      .filter((row) => row.chain === chain)
      .reduce((last, row) => Math.max(last, row.block_timestamp), 0);
    return { chain, cursor: cursor || null, since: Math.max(0, cursor - lookbackDays * 86400) };
  });
}

const identity = (row: Transfer | Donation) => fundingTransferId(row.chain, row.tx_hash, row.transfer_discriminator);

export function reconcileFunding(ledger: Donation[], input: unknown, lookbackDays = 14) {
  const windows = fundingWindows(ledger, lookbackDays);
  const known = new Set(ledger.map(identity));
  const seen = new Map<string, Transfer>();
  const findings = [];
  for (const row of z.array(transferSchema).parse(input)) {
    const id = identity(row);
    if (row.block_timestamp < windows.find((w) => w.chain === row.chain)!.since) continue;
    const previous = seen.get(id);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(row)) throw new Error("Conflicting evidence for " + id);
      continue;
    }
    seen.set(id, row);
    const qualifying = resolveDonorKeyQualifyingStablecoin(row.chain, row.token_address);
    const spoof =
      !qualifying &&
      row.token_address &&
      DONOR_KEY_QUALIFYING_STABLECOINS.some((coin) => coin.symbol === row.asset_symbol);
    const symbol =
      qualifying?.symbol ?? (spoof ? row.asset_symbol + "-" + row.token_address?.slice(0, 6) : row.asset_symbol);
    const reason = known.has(id)
      ? "Already recorded"
      : known.has(fundingTransferId(row.chain, row.tx_hash))
        ? "Legacy transaction credit"
        : row.to_address !== SAFE
          ? "Not inbound"
          : row.from_address === SAFE || row.safeExecution || row.outbound
            ? "Self-activity"
            : row.spam || !row.amount_decimal || /^0x0+$/.test(row.from_address)
              ? "Spam or zero transfer"
              : !row.receiptVerified
                ? "Incomplete transaction evidence"
                : spoof
                  ? "Review ticker collision"
                  : "Review";
    findings.push({ id, reason, symbol, transfer: row });
  }
  return {
    windows,
    findings: findings.sort(
      (a, b) => a.transfer.block_timestamp - b.transfer.block_timestamp || a.id.localeCompare(b.id),
    ),
  };
}

const providerTransfer = z.object({
  hash,
  from: address,
  to: address,
  value: z.number().nonnegative(),
  asset: z.string().min(1),
  uniqueId: z.string(),
  metadata: z.object({ blockTimestamp: z.iso.datetime() }),
  rawContract: z.object({ address: address.nullable(), value: hex.nullish() }),
});
const pageSchema = z.object({ transfers: z.array(providerTransfer), pageKey: z.string().min(1).optional() });
const logSchema = z.object({ address, topics: z.array(hash), logIndex: hex, data: z.string() });
const blockSchema = z.object({ timestamp: hex, number: hex, hash });
const encoded = (value: number) => "0x" + value.toString(16);
const topicAddress = (value?: string) => (value ? "0x" + value.slice(-40) : null);

async function scanChain(chain: FundingChain, since: number, key: string) {
  const network = CHAIN_META[chain].providers?.alchemy ?? (chain === "gnosis" ? "gnosis-mainnet" : null);
  if (!network) throw new Error("No provider network");
  async function rpc(method: string, ...params: unknown[]) {
    const response = await fetch(`https://${network}.g.alchemy.com/v2/`, {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(30000),
    });
    const body = await response.text();
    if (!response.ok) throw new Error(method + " HTTP " + response.status);
    const envelope = z
      .object({ result: z.unknown(), error: z.object({ code: z.number() }).optional() })
      .parse(JSON.parse(body));
    if (envelope.error) throw new Error(method + " RPC " + envelope.error.code);
    return envelope.result;
  }
  if (Number(hex.parse(await rpc("eth_chainId"))) !== CHAIN_META[chain].evmChainId)
    throw new Error("Wrong provider chain");
  const block = async (id: string) => blockSchema.parse(await rpc("eth_getBlockByNumber", id, false));
  const pin = await block("finalized");
  if (Number(pin.timestamp) < since) throw new Error("Finalized head predates scan");
  // First block at or after the inclusive lower bound, even across equal timestamps.
  let low = 0,
    high = Number(pin.number);
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (Number((await block(encoded(mid))).timestamp) < since) low = mid + 1;
    else high = mid;
  }
  const transfers: Transfer[] = [];
  const gaps: string[] = [];
  const outgoing = new Set<string>();
  const range = { fromBlock: encoded(low), toBlock: pin.number };
  for (const direction of ["fromAddress", "toAddress"]) {
    for (const category of ["external", "internal", "erc20"]) {
      try {
        let pageKey: string | undefined;
        const pages = new Set<string>();
        do {
          const page = pageSchema.parse(
            await rpc("alchemy_getAssetTransfers", {
              ...range,
              [direction]: SAFE,
              category: [category],
              withMetadata: true,
              excludeZeroValue: true,
              pageKey,
            }),
          );
          pageKey = page.pageKey;
          if (pageKey && pages.has(pageKey)) throw new Error("Repeated pagination cursor");
          if (pageKey) pages.add(pageKey);
          for (const item of page.transfers) {
            if (direction === "fromAddress") {
              outgoing.add(item.hash);
              continue;
            }
            try {
              const tx = z
                .object({ hash, from: address, to: address.nullable(), input: z.string(), value: hex })
                .parse(await rpc("eth_getTransactionByHash", item.hash));
              const receipt = z
                .object({
                  transactionHash: hash,
                  blockNumber: hex,
                  blockHash: hash,
                  status: hex,
                  logs: z.array(logSchema),
                })
                .parse(await rpc("eth_getTransactionReceipt", item.hash));
              if (tx.hash !== item.hash || receipt.transactionHash !== item.hash || receipt.status !== "0x1")
                throw new Error("Receipt mismatch " + item.hash);
              const mined = await block(receipt.blockNumber);
              if (
                mined.hash !== receipt.blockHash ||
                Number(mined.number) < low ||
                Number(mined.number) > Number(pin.number) ||
                Number(mined.timestamp) !== Date.parse(item.metadata.blockTimestamp) / 1000
              )
                throw new Error("Block evidence mismatch " + item.hash);
              const token = item.rawContract.address;
              const logs = receipt.logs.filter((log) => log.topics[0] === TRANSFER);
              let discriminator = "native";
              if (category === "erc20") {
                const index = /:log:(0x[\da-f]+|\d+)$/i.exec(item.uniqueId)?.[1];
                const log = logs.find((entry) => Number(entry.logIndex) === Number(index));
                if (
                  !token ||
                  !log ||
                  log.address !== token ||
                  topicAddress(log.topics[1]) !== item.from ||
                  topicAddress(log.topics[2]) !== SAFE ||
                  !item.rawContract.value ||
                  BigInt(log.data) !== BigInt(item.rawContract.value)
                )
                  throw new Error("Transfer log mismatch " + item.hash);
                discriminator = "log:" + Number(log.logIndex);
              } else if (category === "internal") {
                const trace = /:(?:trace|internal):([\d.]+)$/.exec(item.uniqueId)?.[1];
                if (!trace) throw new Error("Verify trace identity " + item.hash);
                discriminator = "trace:" + trace;
              } else if (
                tx.from !== item.from ||
                tx.to !== SAFE ||
                !item.rawContract.value ||
                BigInt(tx.value) !== BigInt(item.rawContract.value)
              ) {
                throw new Error("Native transfer mismatch " + item.hash);
              }
              transfers.push(
                transferSchema.parse({
                  chain,
                  tx_hash: item.hash,
                  transfer_discriminator: discriminator,
                  from_address: item.from,
                  to_address: item.to,
                  token_address: token,
                  block_timestamp: Date.parse(item.metadata.blockTimestamp) / 1000,
                  asset_symbol: item.asset,
                  amount_decimal: item.value,
                  receiptVerified: true,
                  safeExecution: tx.to === SAFE && tx.input.startsWith("0x6a761202"),
                  outbound:
                    tx.from === SAFE ||
                    outgoing.has(item.hash) ||
                    logs.some((log) => topicAddress(log.topics[1]) === SAFE),
                }),
              );
            } catch (error) {
              gaps.push(chain + " " + item.hash + " — " + String(error));
            }
          }
        } while (pageKey);
      } catch (error) {
        gaps.push(`${chain} ${direction} ${category} — ${String(error)}`);
      }
    }
  }
  if ((await block(pin.number)).hash !== pin.hash) throw new Error("Finalized block changed");
  return { pin: { chain, ...range, hash: pin.hash, timestamp: Number(pin.timestamp) }, transfers, gaps };
}

function read(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export async function runFunding(argv: string[]) {
  const { values } = parseStrictCliArgs(argv, {
    options: {
      "transfers-json": { type: "string" },
      "approved-json": { type: "string" },
      "lookback-days": { type: "string" },
      apply: { type: "boolean" },
      execute: { type: "boolean" },
      "dry-run": { type: "boolean" },
      json: { type: "boolean" },
    },
    conflicts: [["apply", "execute", "dry-run"]],
  });
  if (values.help)
    return console.log(
      "funding:reconcile [--transfers-json <verified transfers.json>] [--lookback-days 14] [--approved-json <reviewed donations.json>] [--dry-run | --apply | --execute] [--json]\nDefaults to a read-only Alchemy scan. Supply a reviewed Donation[] with transfer_discriminator, receipt-time prices, sources, labels and classifications to approve specific transfers.",
    );
  const apply = Boolean(values.apply || values.execute);
  assertCliUsage(!apply || values["approved-json"], "Applying requires explicit --approved-json");
  const days = parseCliInteger(values["lookback-days"] ?? "14", { name: "--lookback-days", min: 1, max: 3650 });
  const original = readFileSync(LEDGER, "utf8");
  const ledger = TransferDonationsFileSchema.parse(JSON.parse(original));
  const approved = values["approved-json"]
    ? z.array(DonationSchema).parse(read(requireCliString(values["approved-json"], "--approved-json")))
    : [];
  const gaps: string[] = [];
  const pins = [];
  const transfers = [];
  if (typeof values["transfers-json"] === "string") {
    transfers.push(...z.array(transferSchema).parse(read(values["transfers-json"])));
  } else {
    for (const file of [".env.local", "worker/.dev.vars"]) if (existsSync(file)) process.loadEnvFile(file);
    const key = process.env.ALCHEMY_API_KEY;
    if (!key) gaps.push("ALCHEMY_API_KEY unavailable for all chains");
    else
      for (const { chain, since } of fundingWindows(ledger.donations, days)) {
        try {
          const scan = await scanChain(chain, since, key);
          pins.push(scan.pin);
          transfers.push(...scan.transfers);
          gaps.push(...scan.gaps);
        } catch (error) {
          gaps.push(chain + " — " + String(error));
        }
      }
  }
  const report = reconcileFunding(ledger.donations, transfers, days);
  for (const row of approved) {
    const asset = resolveDonorKeyQualifyingStablecoin(row.chain, row.token_address);
    const dollar =
      asset &&
      z
        .object({ flags: z.object({ pegCurrency: z.string().default("USD") }) })
        .parse(read("shared/data/stablecoins/coins/" + asset.stablecoinId + ".json")).flags.pegCurrency === "USD";
    if (
      dollar
        ? row.price_note !== "stablecoin-1-to-1" || row.amount_decimal !== row.usd_at_receipt
        : row.price_note === "stablecoin-1-to-1"
    )
      throw new Error("Invalid receipt pricing for " + identity(row));
    const match = report.findings.find((item) => item.id === identity(row));
    if (
      !match ||
      !match.reason.startsWith("Review") ||
      row.legacy_credit ||
      row.asset_symbol !== match.symbol ||
      row.from_address !== match.transfer.from_address ||
      row.token_address !== match.transfer.token_address ||
      row.block_timestamp !== match.transfer.block_timestamp ||
      row.amount_decimal !== match.transfer.amount_decimal ||
      (row.kind === "revenue" && row.display !== "API partner") ||
      (row.usd_at_receipt === 0) !== isUnpricedDonation(row.price_note)
    )
      throw new Error("Unverified approval " + identity(row));
    row.tx_hash = row.tx_hash.toLowerCase();
  }
  approved.sort((a, b) => a.block_timestamp - b.block_timestamp || identity(a).localeCompare(identity(b)));
  const next = TransferDonationsFileSchema.parse({
    last_updated_at: Math.floor(Date.now() / 1000),
    donations: [...ledger.donations, ...approved],
  });
  assertDonationCreditContinuity(ledger, next);
  const written = apply && !gaps.length && approved.length > 0;
  if (written) {
    if (readFileSync(LEDGER, "utf8") !== original) throw new Error("Ledger changed during scan. Reconcile again.");
    const temp = LEDGER + "." + process.pid + ".tmp";
    writeFileSync(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
    renameSync(temp, LEDGER);
  }
  if (values.json) console.log(JSON.stringify({ ...report, pins, gaps, approved, written }));
  else
    console.log(
      [
        ...renderMarkdownRows({
          headings: ["Transfer", "Sender", "Asset", "Amount", "Disposition"],
          rows: report.findings,
          cells: (row) => [row.id, row.transfer.from_address, row.symbol, row.transfer.amount_decimal, row.reason],
        }),
        ...renderMarkdownRows({
          headings: ["Approved transfer", "Display", "Kind", "Receipt USD", "Source"],
          rows: approved,
          cells: (row) => [
            identity(row),
            row.display,
            row.kind,
            isUnpricedDonation(row.price_note) ? "Unpriced" : row.usd_at_receipt,
            row.price_note,
          ],
          empty: "No approved transfers.",
        }),
        ...gaps,
        written ? "Appended " + approved.length + " approved receipts" : "No ledger changes",
      ].join("\n"),
    );
  if (gaps.length) process.exitCode = 1;
}

runDirectCli(import.meta.url, () => runFunding(process.argv.slice(2)));
