/** Receipt-bound bridge proofs. No selector or transaction-wide topic authorizes an exclusion. */
import { decodeAbiParameters, decodeEventLog, encodePacked, keccak256, parseAbiItem, parseAbiParameters, toEventSelector } from "viem/utils";
import {
  USYC_ETHEREUM_RECEIPT_PROOF,
  type MintBurnBridgeDetectionConfig,
  type MintBurnCcipBridgeDetectionConfig,
  type MintBurnCctpBridgeDetectionConfig,
  type MintBurnCircleGatewayBridgeDetectionConfig,
  type MintBurnLayerZeroOftBridgeDetectionConfig,
  type MintBurnPaxosPathBridgeDetectionConfig,
  type MintBurnSecuritizeWormholeBridgeDetectionConfig,
  type MintBurnWormholeNttBridgeDetectionConfig,
} from "./mint-burn-contracts";
import type { MintBurnBridgeClassifiableRow, MintBurnTxContext } from "./mint-burn-bridge-classifier-types";
import type { MintBurnRow } from "./mint-burn-pipeline/types";

type Log = NonNullable<MintBurnTxContext["receiptLogs"]>[number];
const ZERO = `0x${"0".repeat(64)}`;
const ADDRESS_WORD = /^0x0{24}[0-9a-f]{40}$/;
const topic = toEventSelector;
// Canonical Circle, Chainlink TokenPool and LayerZero IOFT/EndpointV2 signatures.
export const BRIDGE_TOPICS = {
  transfer: topic("Transfer(address,address,uint256)"),
  mint: topic("Mint(address,address,uint256)"),
  burn: topic("Burn(address,uint256)"),
  messageSent: topic("MessageSent(bytes)"),
  cctpV1Received: topic("MessageReceived(address,uint32,uint64,bytes32,bytes)"),
  cctpV2Received: topic("MessageReceived(address,uint32,bytes32,bytes32,uint32,bytes)"),
  cctpV1Mint: topic("MintAndWithdraw(address,uint256,address)"),
  cctpV2Mint: topic("MintAndWithdraw(address,uint256,address,uint256)"),
  ccipBurned: topic("Burned(address,uint256)"),
  ccipMinted: topic("Minted(address,address,uint256)"),
  ccipLocked: topic("LockedOrBurned(uint64,address,address,uint256)"),
  ccipReleased: topic("ReleasedOrMinted(uint64,address,address,address,uint256)"),
  ccipUsdoMinted: topic("Minted(address,uint256,uint256,uint256,uint256)"),
  oftSent: topic("OFTSent(bytes32,uint32,address,uint256,uint256)"),
  oftReceived: topic("OFTReceived(bytes32,uint32,address,uint256)"),
  packetSent: topic("PacketSent(bytes,bytes,address)"),
  packetDelivered: topic("PacketDelivered((uint32,bytes32,uint64),address)"),
  nttTransferSent: topic("TransferSent(bytes32,bytes32,uint256,uint256,uint16,uint64)"),
  nttTransferRedeemed: topic("TransferRedeemed(bytes32)"),
  nttSendTransceiverMessage: topic("SendTransceiverMessage(uint16,(bytes32,bytes32,bytes,bytes))"),
  nttReceivedMessage: topic("ReceivedMessage(bytes32,uint16,bytes32,uint64)"),
  nttReceivedRelayedMessage: topic("ReceivedRelayedMessage(bytes32,uint16,bytes32)"),
  nttMessageAttestedTo: topic("MessageAttestedTo(bytes32,address,uint8)"),
  paxosPathSendInitiated: "0xc5b205e91c5ec0e67b0cdd959111c331a1b0f8c46fb8bb169fe878f7145636dc",
  paxosPathSendCompleted: "0xd388d13a0c4c6ff028ce3650645fddb0665aef5c5cb1eda604b720ebae236e28",
  wormholeLogMessagePublished: topic("LogMessagePublished(address,uint64,uint32,bytes,uint8)"),
  dsTokenBurn: topic("Burn(address,uint256,string)"),
  dsTokenIssue: topic("Issue(address,uint256,uint256)"),
  securitizeBridgeSend: topic("DSTokenBridgeSend(uint16,address,bytes32,bytes32,string,uint256)"),
  securitizeBridgeReceive: topic("DSTokenBridgeReceive(uint16,address,bytes32,bytes32,string,uint256)"),
  gatewayAttestationUsed: topic("AttestationUsed(address,address,bytes32,uint32,bytes32,bytes32,uint256)"),
  gatewayBurned: topic("GatewayBurned(address,address,bytes32,uint32,bytes32,address,uint256,uint256,uint256,uint256)"),
  gatewayInsufficientBalance: topic("InsufficientBalance(address,address,uint256,uint256,uint256)"),
};
const NTT_SEND_TRANSCEIVER_MESSAGE_DATA = parseAbiParameters(
  "uint16 recipientChain, (bytes32 sourceNttManagerAddress, bytes32 recipientNttManagerAddress, bytes nttManagerPayload, bytes transceiverPayload) message",
);
const DS_TOKEN_BURN_EVENT = parseAbiItem("event Burn(address indexed burner, uint256 value, string reason)");
const WORMHOLE_LOG_MESSAGE_PUBLISHED_DATA = parseAbiParameters("uint64 sequence, uint32 nonce, bytes payload, uint8 consistencyLevel");
const SECURITIZE_BRIDGE_SEND_EVENT = parseAbiItem(
  "event DSTokenBridgeSend(uint16 targetChainId, address indexed dsToken, bytes32 indexed sourceWallet, bytes32 destinationAddress, string investorId, uint256 value)",
);
const SECURITIZE_BRIDGE_RECEIVE_EVENT = parseAbiItem(
  "event DSTokenBridgeReceive(uint16 sourceChainId, address dsToken, bytes32 sourceWallet, bytes32 destinationAddress, string investorId, uint256 value)",
);
const CCTP_DEPOSITS = {
  1: parseAbiItem("event DepositForBurn(uint64 indexed nonce, address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller)"),
  2: parseAbiItem("event DepositForBurn(address indexed burnToken, uint256 amount, address indexed depositor, bytes32 mintRecipient, uint32 destinationDomain, bytes32 destinationTokenMessenger, bytes32 destinationCaller, uint256 maxFee, uint32 indexed minFinalityThreshold, bytes hookData)"),
};
const CCTP_RECEIVED = {
  1: parseAbiItem("event MessageReceived(address indexed caller, uint32 sourceDomain, uint64 indexed nonce, bytes32 sender, bytes messageBody)"),
  2: parseAbiItem("event MessageReceived(address indexed caller, uint32 sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody)"),
};
const MESSAGE_SENT_DATA = parseAbiParameters("bytes message");
const PACKET_SENT_DATA = parseAbiParameters("bytes payload, bytes options, address sendLibrary");
const PACKET_DELIVERED_DATA = parseAbiParameters("(uint32 srcEid, bytes32 sender, uint64 nonce) origin, address receiver");
const YIELD_DISTRIBUTION = topic("YieldDistribution(address,uint256,uint256)");
const REBASE_CHECKPOINT = topic("TotalSupplyUpdatedHighres(uint256,uint256,uint256)");
const REBASE_OPT_OUT = topic("AccountRebasingDisabled(address)");
const address = (word: string | undefined): string | null => word && ADDRESS_WORD.test(word) ? `0x${word.slice(-40)}` : null;
const addressWord = (value: string): `0x${string}` => `0x${value.slice(2).toLowerCase().padStart(64, "0")}`;
function words(log: Log): string[] { return log.data.slice(2).match(/.{64}/g)?.map((word) => `0x${word}`) ?? []; }
function isEvent(log: Log, emitter: string, signature: string, topics: number, dataWords?: number): boolean {
  return log.address === emitter && log.topics[0] === signature && log.topics.length === topics
    && (dataWords == null || log.data.length === 2 + dataWords * 64);
}

function receiptLogs(ctx: MintBurnTxContext | null): Log[] | null {
  const logs = ctx?.receiptLogs;
  if (!logs) return null;
  const normalized = logs.map((log) => ({ address: log.address.toLowerCase(), topics: log.topics.map((value) => value.toLowerCase()),
    data: log.data.toLowerCase(), logIndex: log.logIndex }));
  if (normalized.some((log) => !/^0x[0-9a-f]{40}$/.test(log.address)
    || !log.topics.every((value) => /^0x[0-9a-f]{64}$/.test(value))
    || (!/^0x[0-9a-f]*$/.test(log.data) || log.data.length % 2 !== 0) || !/^0x[0-9a-f]+$/i.test(log.logIndex ?? "")
    || !Number.isSafeInteger(Number(log.logIndex)))
    || new Set(normalized.map((log) => Number(log.logIndex))).size !== normalized.length) return null;
  return normalized.sort((a, b) => Number(a.logIndex) - Number(b.logIndex));
}
// An unresolved mint is stored like an unresolved burn (standard flow, burn_type
// 'review_required'): the hourly writer counts it as classification debt, not issuance.
function markContextUnavailable(rows: MintBurnBridgeClassifiableRow[]): void {
  for (const row of rows) {
    row.bridge_review_reason = "tx-context-unavailable";
    row.burn_type = "review_required"; row.burn_review_reason = "tx-context-unavailable";
  }
}

export function setDefaultClassification(row: MintBurnBridgeClassifiableRow): void {
  row.burn_type = row.direction === "burn" ? "effective_burn" : null;
  row.burn_review_reason = null;
  row.bridge_review_reason = null;
  if (row.flow_type === "bridge_transfer") row.flow_type = "standard";
}
function markBridgeTransfer(row: MintBurnBridgeClassifiableRow): void {
  row.flow_type = "bridge_transfer";
  row.burn_type = row.direction === "burn" ? "bridge_burn" : null;
  row.burn_review_reason = null;
  row.bridge_review_reason = null;
}
function groupRowsByTx<T extends MintBurnBridgeClassifiableRow>(rows: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) { const group = grouped.get(row.tx_hash) ?? []; group.push(row); grouped.set(row.tx_hash, group); }
  return grouped;
}

/** A proof consumes exactly one canonical token Transfer, even below the parser's display cutoff. */
function matchTransfer(logs: Log[], used: Set<Log>, tokenAddress: string, before: Log, from: string, to: string, amount: string): Log | undefined {
  return [...logs].reverse().find((log) => Number(log.logIndex) < Number(before.logIndex) && !used.has(log)
    && isEvent(log, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
    && log.topics[1] === from && log.topics[2] === to && log.data === amount);
}
function transferRows(rows: MintBurnBridgeClassifiableRow[], transfer: Log): MintBurnBridgeClassifiableRow[] {
  const direction = transfer.topics[1] === ZERO ? "mint" : "burn";
  const account = address(transfer.topics[direction === "mint" ? 2 : 1]);
  return rows.filter((row) => row.direction === direction && row.counterparty?.toLowerCase() === account
    && row.id.endsWith(`-${row.tx_hash}-${Number(transfer.logIndex)}`));
}
function markTransfer(rows: MintBurnBridgeClassifiableRow[], transfer: Log, used: Set<Log>): void {
  used.add(transfer);
  for (const row of transferRows(rows, transfer)) markBridgeTransfer(row);
}

/** Origin Dollar's rebase fee changes raw supply without a holder subscription. */
export function classifyOriginDollarFeeMints(
  rows: MintBurnRow[], tokenAddress: string, vaultAddress: string, contexts: ReadonlyMap<string, MintBurnTxContext | null>,
): void {
  const token = tokenAddress.toLowerCase(), vault = vaultAddress.toLowerCase();
  for (const [hash, txRows] of groupRowsByTx(rows.filter((row) => row.direction === "mint"))) {
    const context = contexts.get(hash) ?? null;
    const receipt = receiptLogs(context);
    const logs = receipt?.every((log, index) => index === 0 || Number(log.logIndex) === Number(receipt[index - 1].logIndex) + 1)
      ? receipt : [];
    const identity = context?.supplyProofContext;
    const feeVerdicts = new Map<Log, boolean>();
    const mintLogs = logs.filter((log) => isEvent(log, token, BRIDGE_TOPICS.transfer, 3, 1) && log.topics[1] === ZERO);
    for (const [index, distribution] of logs.entries()) {
      if (!isEvent(distribution, vault, YIELD_DISTRIBUTION, 1, 3)) continue;
      const [trustee, yieldAmount, fee] = words(distribution);
      if (!address(trustee) || trustee === ZERO || fee === ZERO) continue;
      // The reviewed implementations emit the fee immediately before or after
      // the distribution. A first-time contract recipient may opt out inside mint().
      const following = logs[index + 1];
      const optOut = following && isEvent(following, token, REBASE_OPT_OUT, 1, 1) && following.data === trustee;
      const nextIndex = index + (optOut ? 2 : 1);
      const candidates = [index - 1, nextIndex].flatMap((transferIndex) => {
        const transfer = logs[transferIndex];
        if (!transfer || !mintLogs.includes(transfer) || transfer.topics[2] !== trustee || transfer.data !== fee) return [];
        const checkpoint = logs[Math.max(index, transferIndex) + 1];
        const proven = BigInt(yieldAmount) > BigInt(fee) && checkpoint != null
          && isEvent(checkpoint, token, REBASE_CHECKPOINT, 1, 3);
        return [{ transfer, proven }];
      });
      const proven = candidates.find((candidate) => candidate.proven);
      for (const candidate of proven ? [proven] : candidates) {
        feeVerdicts.set(candidate.transfer, feeVerdicts.has(candidate.transfer) ? false : candidate.proven);
      }
    }
    for (const row of txRows) {
      const transfer = mintLogs.find((log) => row.id === `${row.chain_id}-${hash}-${Number(log.logIndex)}`
        && address(log.topics[2]) === row.counterparty?.toLowerCase() && BigInt(log.data).toString() === row.amount_raw);
      if (!transfer || !identity?.success || identity.blockNumber !== row.block_number) {
        row.burn_type = "review_required";
        row.burn_review_reason = "ousd-trustee-fee-context-unavailable";
      } else if (feeVerdicts.get(transfer) === true) {
        row.flow_type = "protocol_internal";
      } else if (feeVerdicts.has(transfer)) {
        row.burn_type = "review_required";
        row.burn_review_reason = "ousd-trustee-fee-unproven";
      }
    }
  }
}

const USYC_TELLER_DEPOSIT = topic("Deposit(address,address,uint256,uint256)");
const USYC_TELLER_SUBSCRIBE = topic("Subscribe(address,address,uint256,uint256,uint256,uint256)");
const USYC_TRANSMITTED = topic("Transmitted(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)");

function isUsycBridge(logs: Log[], mint: Log, burn: Log): boolean {
  const { token, router, teller, cctp, destinationDomain } = USYC_ETHEREUM_RECEIPT_PROOF;
  const routerWord = addressWord(router), minterWord = addressWord(cctp.tokenMinter);
  const amount = mint.data;
  const start = logs.indexOf(mint);
  const [, deposit, subscribe, funding, burnAtPosition, message, cctpDeposit] = logs.slice(start, start + 7);
  if (burn !== burnAtPosition || !deposit || !subscribe || !funding || !message || !cctpDeposit
    || !isEvent(mint, token, BRIDGE_TOPICS.transfer, 3, 1) || mint.topics[1] !== ZERO || mint.topics[2] !== routerWord
    || !isEvent(deposit, teller, USYC_TELLER_DEPOSIT, 3, 2) || deposit.topics[1] !== routerWord
    || deposit.topics[2] !== routerWord || words(deposit)[1] !== amount
    || !isEvent(subscribe, teller, USYC_TELLER_SUBSCRIBE, 3, 4) || subscribe.topics[1] !== routerWord
    || subscribe.topics[2] !== routerWord || words(subscribe)[1] !== amount
    || !isEvent(funding, token, BRIDGE_TOPICS.transfer, 3, 1) || funding.topics[1] !== routerWord
    || funding.topics[2] !== minterWord || funding.data !== amount
    || !isEvent(burn, token, BRIDGE_TOPICS.transfer, 3, 1) || burn.topics[1] !== minterWord
    || burn.topics[2] !== ZERO || burn.data !== amount || amount === ZERO
    || !isEvent(message, cctp.messageTransmitter, BRIDGE_TOPICS.messageSent, 1)
    || cctpDeposit.address !== cctp.tokenMessenger || cctpDeposit.topics.length !== 4
    || cctpDeposit.topics[1] !== addressWord(token) || cctpDeposit.topics[2] !== routerWord) return false;
  try {
    const { args } = decodeEventLog({ abi: [CCTP_DEPOSITS[2]], topics: cctpDeposit.topics as [`0x${string}`, ...`0x${string}`[]],
      data: cctpDeposit.data as `0x${string}` });
    if (args.destinationDomain !== destinationDomain || args.amount !== BigInt(amount)) return false;
    const [messageBytes] = decodeAbiParameters(MESSAGE_SENT_DATA, message.data as `0x${string}`);
    const header = messageBytes.slice(2, 2 + 148 * 2);
    const body = messageBytes.slice(2 + 148 * 2);
    // CCTP v2 source/destination domains, sender/recipient, and burn message body.
    return header.startsWith("0000000100000000" + destinationDomain.toString(16).padStart(8, "0"))
      && header.slice(44 * 2, 76 * 2) === addressWord(cctp.tokenMessenger).slice(2)
      && header.slice(76 * 2, 108 * 2) === args.destinationTokenMessenger.slice(2)
      && body.startsWith("00000001" + addressWord(token).slice(2) + args.mintRecipient.slice(2)
        + amount.slice(2) + routerWord.slice(2))
      && body.length >= 228 * 2;
  } catch { return false; }
}

function isUsycFeeMint(logs: Log[], mint: Log): boolean {
  const { token, priceReporter, feeRecipient } = USYC_ETHEREUM_RECEIPT_PROOF;
  const mintIndex = Number(mint.logIndex);
  const [report, duplicate] = logs.filter((log) => Number(log.logIndex) > mintIndex
    && log.address === priceReporter && log.topics[0] === USYC_TRANSMITTED);
  if (!report || duplicate || !isEvent(mint, token, BRIDGE_TOPICS.transfer, 3, 1) || mint.topics[1] !== ZERO
    || mint.topics[2] !== addressWord(feeRecipient) || mint.data === ZERO
    || !isEvent(report, priceReporter, USYC_TRANSMITTED, 3, 7)) return false;
  // Transmitted indexes token and round ID. The fee is the sixth data word.
  return report.topics[1] === addressWord(token) && words(report)[5] === mint.data;
}

/** Classify only the receipt legs of the reviewed USYC route or issuer fee. */
export function classifyUsycEthereumReceiptRows(
  rows: MintBurnRow[], contexts: ReadonlyMap<string, MintBurnTxContext | null>,
): void {
  const { token, router, priceReporter } = USYC_ETHEREUM_RECEIPT_PROOF;
  for (const [hash, txRows] of groupRowsByTx(rows)) {
    const context = contexts.get(hash);
    const receipt = receiptLogs(context ?? null);
    const logs = receipt?.every((log, index) => index === 0 || Number(log.logIndex) === Number(receipt[index - 1].logIndex) + 1)
      ? receipt : [];
    const zeroTransfers = logs.filter((log) => log.address === token && log.topics[0] === BRIDGE_TOPICS.transfer
      && (log.topics[1] === ZERO || log.topics[2] === ZERO));
    const [mint, burn] = zeroTransfers;
    const to = context?.to?.toLowerCase();
    const bridge = zeroTransfers.length === 2 && to === router && isUsycBridge(logs, mint, burn);
    const fee = zeroTransfers.length === 1 && to === priceReporter && isUsycFeeMint(logs, mint);
    const evidence = context?.supplyProofContext;
    for (const row of txRows) {
      const transfer = row.direction === "mint" ? mint : burn;
      if (evidence?.success && evidence.blockNumber === row.block_number && (bridge || (fee && row.direction === "mint"))
        && transferRows([row], transfer).length === 1 && BigInt(transfer.data).toString() === row.amount_raw) {
        if (bridge) markBridgeTransfer(row);
        else {
          row.flow_type = "protocol_internal";
          row.burn_type = null;
          row.burn_review_reason = null;
        }
      } else if (row.direction === "mint") {
        row.flow_type = "standard";
        row.burn_type = "review_required";
        row.burn_review_reason = "range-mint-evidence-required";
      }
    }
  }
}

function classifyCctp(rows: MintBurnBridgeClassifiableRow[], logs: Log[], detection: MintBurnCctpBridgeDetectionConfig, used: Set<Log>): void {
  const tokenAddress = detection.tokenAddress.toLowerCase();
  for (const deployment of detection.deployments) {
    const messenger = deployment.tokenMessenger.toLowerCase(), minter = deployment.tokenMinter.toLowerCase();
    const transmitter = deployment.messageTransmitter.toLowerCase(), version = deployment.version;
    const receives = logs.filter((log) => {
      if (!isEvent(log, transmitter, version === 1 ? BRIDGE_TOPICS.cctpV1Received : BRIDGE_TOPICS.cctpV2Received, version === 1 ? 3 : 4)) return false;
      try {
        decodeEventLog({ abi: [CCTP_RECEIVED[version]], topics: log.topics as [`0x${string}`, ...`0x${string}`[]], data: log.data as `0x${string}` });
        return true;
      } catch { return false; }
    });
    for (const event of logs) {
      if (event.address !== messenger) continue;
      try {
        const { args } = decodeEventLog({ abi: [CCTP_DEPOSITS[version]], topics: event.topics as [`0x${string}`, ...`0x${string}`[]], data: event.data as `0x${string}` });
        if (args.burnToken.toLowerCase() === tokenAddress) {
          const amount = `0x${args.amount.toString(16).padStart(64, "0")}`;
          const burn = matchTransfer(logs, used, tokenAddress, event, addressWord(minter), ZERO, amount);
          const funding = burn && matchTransfer(logs, used, tokenAddress, burn, addressWord(args.depositor), addressWord(minter), amount);
          if (burn && funding && logs.some((log) => isEvent(log, tokenAddress, BRIDGE_TOPICS.burn, 2, 1)
            && log.topics[1] === addressWord(minter) && log.data === amount && Number(log.logIndex) + 1 === Number(burn.logIndex))
            && logs.some((log) => {
              if (!isEvent(log, transmitter, BRIDGE_TOPICS.messageSent, 1)
                || Number(log.logIndex) <= Number(burn.logIndex) || Number(log.logIndex) >= Number(event.logIndex)) return false;
              try { decodeAbiParameters(MESSAGE_SENT_DATA, log.data as `0x${string}`); return true; } catch { return false; }
            })) {
            used.add(funding); markTransfer(rows, burn, used);
          }
        }
      } catch { /* A different event or malformed deposit cannot prove a bridge burn. */ }
      if (!isEvent(event, messenger, version === 1 ? BRIDGE_TOPICS.cctpV1Mint : BRIDGE_TOPICS.cctpV2Mint, 3, version === 1 ? 1 : 2)
        || address(event.topics[2]) !== tokenAddress || !address(event.topics[1])) continue;
      // The next receive from this deployment terminates this mint operation.
      const received = receives.find((log) => Number(log.logIndex) > Number(event.logIndex));
      if (!received) continue;
      const amounts = words(event);
      const previousReceive = [...receives].reverse().find((log) => Number(log.logIndex) < Number(event.logIndex));
      const mintProof = (transfer: Log) => logs.some((log) => isEvent(log, tokenAddress, BRIDGE_TOPICS.mint, 3, 1)
        && log.topics[1] === addressWord(minter) && log.topics[2] === transfer.topics[2] && log.data === transfer.data
        && Number(log.logIndex) + 1 === Number(transfer.logIndex));
      const hasFee = version === 2 && BigInt(amounts[1]) > 0n;
      // Principal then fee are the last minter-authorized pairs in this operation,
      // even when the two recipients and amounts are identical.
      const transfers = logs.filter((log) => !used.has(log) && isEvent(log, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && log.topics[1] === ZERO && address(log.topics[2]) != null
        && Number(log.logIndex) > Number(previousReceive?.logIndex ?? -1) && Number(log.logIndex) < Number(event.logIndex))
        .slice(hasFee ? -2 : -1);
      const principal = transfers[0], fee = transfers[1];
      if (!principal || !mintProof(principal) || principal.topics[2] !== event.topics[1] || principal.data !== amounts[0]
        || (hasFee && !fee)) continue;
      markTransfer(rows, principal, used);
      if (fee && fee.data === amounts[1] && mintProof(fee)) markTransfer(rows, fee, used);
    }
  }
}

function classifyCcip(rows: MintBurnBridgeClassifiableRow[], logs: Log[], detection: MintBurnCcipBridgeDetectionConfig, used: Set<Log>): void {
  const tokenAddress = detection.tokenAddress.toLowerCase();
  for (const event of logs) {
    if (!detection.knownBridgePoolAddresses.some((pool) => pool.toLowerCase() === event.address)) continue;
    const data = words(event), pool = addressWord(event.address);
    let burn = false, account: string | undefined, amount: string | undefined;
    if (isEvent(event, event.address, BRIDGE_TOPICS.ccipBurned, 2, 1) && address(event.topics[1])) {
      burn = true; account = pool; amount = data[0];
    } else if (isEvent(event, event.address, BRIDGE_TOPICS.ccipMinted, 3, 1) && address(event.topics[1]) && address(event.topics[2])) {
      account = event.topics[2]; amount = data[0];
    } else if (isEvent(event, event.address, BRIDGE_TOPICS.ccipLocked, 2, 3) && address(data[0]) === tokenAddress && address(data[1])) {
      burn = true; account = pool; amount = data[2];
    } else if (isEvent(event, event.address, BRIDGE_TOPICS.ccipReleased, 2, 4) && address(data[0]) === tokenAddress && address(data[1]) && address(data[2])) {
      account = data[2]; amount = data[3];
    } else if (detection.poolKind === "usdo" && isEvent(event, event.address, BRIDGE_TOPICS.ccipUsdoMinted, 1, 5)
      && address(data[0]) && BigInt(data[3]) > 0n && BigInt(data[4]) > 0n) {
      // Pool balance-delta destAmount can round one unit below the token mint request.
      const sourceAmount = BigInt(data[1]), sourceMultiplier = BigInt(data[3]), destinationMultiplier = BigInt(data[4]);
      if (sourceMultiplier !== destinationMultiplier && sourceAmount * destinationMultiplier >= 2n ** 256n) continue;
      account = data[0]; amount = `0x${(sourceMultiplier === destinationMultiplier ? sourceAmount
        : sourceAmount * destinationMultiplier / sourceMultiplier).toString(16).padStart(64, "0")}`;
    }
    if (!account || !amount) continue;
    const holder = detection.externalMinterAddress ? addressWord(detection.externalMinterAddress) : account;
    const transfer = matchTransfer(logs, used, tokenAddress, event, burn ? holder : ZERO, burn ? ZERO : holder, amount);
    if (!transfer) continue;
    if (detection.externalMinterAddress) {
      const routeTransfer = burn
        ? matchTransfer(logs, used, tokenAddress, transfer, pool, holder, amount)
        : matchTransfer(logs, used, tokenAddress, event, holder, account, amount);
      if (!routeTransfer || (!burn && Number(routeTransfer.logIndex) <= Number(transfer.logIndex))) continue;
      used.add(routeTransfer);
    }
    markTransfer(rows, transfer, used);
  }
}

function classifyNativeGovernor(rows: MintBurnBridgeClassifiableRow[], logs: Log[], detection: MintBurnCcipBridgeDetectionConfig, used: Set<Log>): void {
  if (!detection.nativeEvents || !detection.externalMinterAddress) return;
  const governor = detection.externalMinterAddress.toLowerCase(), holder = addressWord(governor);
  for (const event of logs) {
    const burn = isEvent(event, governor, topic(detection.nativeEvents.burn), 3, 1);
    if ((!burn && !isEvent(event, governor, topic(detection.nativeEvents.mint), 3, 1))
      || !address(event.topics[1]) || !address(event.topics[2])) continue;
    const transfer = matchTransfer(logs, used, detection.tokenAddress.toLowerCase(), event,
      burn ? holder : ZERO, burn ? ZERO : holder, event.data);
    if (!transfer) continue;
    used.add(transfer);
    for (const row of transferRows(rows, transfer)) setDefaultClassification(row);
  }
}

function classifyLayerZeroOftTx(
  txRows: MintBurnBridgeClassifiableRow[],
  logs: Log[],
  detection: MintBurnLayerZeroOftBridgeDetectionConfig,
  used: Set<Log>,
  unprovenTransfers: Set<Log>,
): void {
  const tokenAddress = detection.tokenAddress.toLowerCase(), endpoint = detection.endpointAddress.toLowerCase();
  for (const event of logs) {
    if (!detection.knownBridgeContractAddresses.some((entry) => entry.toLowerCase() === event.address) || !address(event.topics[2])) continue;
    const send = isEvent(event, event.address, BRIDGE_TOPICS.oftSent, 3, 3);
    if (!send && !isEvent(event, event.address, BRIDGE_TOPICS.oftReceived, 3, 2)) continue;
    const data = words(event);
    // OFT amounts are local-decimal integers; source debit can differ from remote credit (fees/dust).
    const debitMode = detection.debitMode ?? "direct";
    let transfer: Log | undefined;
    let funding: Log | undefined;
    if (send) {
      if (debitMode === "pull-then-burn") {
        const adapterBurn = matchTransfer(logs, used, tokenAddress, event, addressWord(event.address), ZERO, data[1]);
        if (!adapterBurn) continue;
        funding = matchTransfer(logs, used, tokenAddress, adapterBurn, event.topics[2], addressWord(event.address), data[1]);
        if (!funding) continue;
        transfer = adapterBurn;
      } else {
        transfer = matchTransfer(logs, used, tokenAddress, event, event.topics[2], ZERO, data[1]);
      }
    } else {
      const recipient = event.topics[2] === ZERO && detection.zeroRecipientAddress
        ? addressWord(detection.zeroRecipientAddress) : event.topics[2];
      transfer = matchTransfer(logs, used, tokenAddress, event, ZERO, recipient, data[1]);
    }
    if (!transfer) continue;
    const packet = logs.some((log) => {
      try {
        if (send && isEvent(log, endpoint, BRIDGE_TOPICS.packetSent, 1)) {
          const [payload] = decodeAbiParameters(PACKET_SENT_DATA, log.data as `0x${string}`);
          return payload.slice(0, 4) === "0x01" && payload.length >= 228
            && payload.slice(20, 28) === detection.endpointId.toString(16).padStart(8, "0")
            && payload.slice(28, 92) === addressWord(detection.oappAddress).slice(2)
            && payload.slice(92, 100) === BigInt(data[0]).toString(16).padStart(8, "0")
            && `0x${payload.slice(164, 228)}` === event.topics[1]
            && keccak256(`0x${payload.slice(4, 164)}`) === event.topics[1]
            && Number(transfer.logIndex) < Number(log.logIndex)
            && Number(log.logIndex) < Number(event.logIndex);
        }
        if (!send && isEvent(log, endpoint, BRIDGE_TOPICS.packetDelivered, 1, 4)) {
          const [origin, receiver] = decodeAbiParameters(PACKET_DELIVERED_DATA, log.data as `0x${string}`);
          return receiver.toLowerCase() === detection.oappAddress.toLowerCase() && BigInt(origin.srcEid) === BigInt(data[0])
            && keccak256(encodePacked(["uint64", "uint32", "bytes32", "uint32", "bytes32"],
              [origin.nonce, origin.srcEid, origin.sender, detection.endpointId, addressWord(receiver)])) === event.topics[1]
            && Number(log.logIndex) > Number(event.logIndex);
        }
      } catch { /* Malformed endpoint evidence is not a route proof. */ }
      return false;
    });
    if (packet) {
      if (funding) used.add(funding);
      markTransfer(txRows, transfer, used);
    } else {
      unprovenTransfers.add(transfer);
    }
  }
}

/**
 * Receipt-bound Wormhole NTT classifier (Mode.BURNING).
 * - Outbound burn: Transfer(nttManager, 0, amount) -> SendTransceiverMessage(recipientChain, { sourceNttManagerAddress: nttManager, ... })
 *   on configured transceiver -> TransferSent(recipient, refundAddress, amount, fee, recipientChain, msgSequence) on nttManager.
 * - Inbound mint: contiguous ReceivedMessage(...) on configured transceiver -> MessageAttestedTo(digest, transceiver, uint8) on nttManager
 *   -> TransferRedeemed(digest) on nttManager -> [optional exact Mint(nttManager, recipient, amount)] -> Transfer(0, recipient, amount).
 */
function classifyWormholeNtt(
  rows: MintBurnBridgeClassifiableRow[],
  logs: Log[],
  detection: MintBurnWormholeNttBridgeDetectionConfig,
  used: Set<Log>,
  unprovenTransfers?: Set<Log>,
): void {
  const tokenAddress = detection.tokenAddress.toLowerCase();
  const manager = detection.nttManagerAddress.toLowerCase();
  const managerWord = addressWord(manager);
  const transceivers = new Set(detection.transceiverAddresses.map((entry) => entry.toLowerCase()));

  for (const event of logs) {
    if (event.address !== manager) continue;

    // Outbound burn proof: TransferSent(bytes32 indexed recipient, bytes32 indexed refundAddress, uint256 amount, uint256 fee, uint16 recipientChain, uint64 msgSequence)
    if (isEvent(event, manager, BRIDGE_TOPICS.nttTransferSent, 3, 4)) {
      const data = words(event);
      const amount = data[0];
      const recipientChain = BigInt(data[2]);
      const msgSequence = BigInt(data[3]);
      if (BigInt(amount) === 0n || recipientChain > 0xffffn || msgSequence > 0xffffffffffffffffn) continue;
      const burn = matchTransfer(logs, used, tokenAddress, event, managerWord, ZERO, amount);
      if (!burn) continue;
      const transceiverSend = logs.find((log) => {
        if (used.has(log) || !transceivers.has(log.address)) return false;
        if (Number(log.logIndex) <= Number(burn.logIndex) || Number(log.logIndex) >= Number(event.logIndex)) return false;
        if (!isEvent(log, log.address, BRIDGE_TOPICS.nttSendTransceiverMessage, 1)) return false;
        try {
          const [decodedChain, message] = decodeAbiParameters(NTT_SEND_TRANSCEIVER_MESSAGE_DATA, log.data as `0x${string}`);
          return BigInt(decodedChain) === recipientChain
            && message.sourceNttManagerAddress.toLowerCase() === managerWord;
        } catch {
          return false;
        }
      });
      if (!transceiverSend) continue;
      used.add(transceiverSend);
      markTransfer(rows, burn, used);
      continue;
    }

    // Inbound mint proof: contiguous ReceivedMessage/ReceivedRelayedMessage(transceiver)
    // -> MessageAttestedTo(digest, transceiver, uint8) -> TransferRedeemed(bytes32 indexed digest)
    // -> [optional exact Mint] -> Transfer(0, recipient, amount).
    if (isEvent(event, manager, BRIDGE_TOPICS.nttTransferRedeemed, 2, 0) && event.topics[1] !== ZERO) {
      const digest = event.topics[1]!;
      const eventIndex = Number(event.logIndex);
      const eventPos = logs.indexOf(event);
      const next1 = logs[eventPos + 1];
      const next2 = logs[eventPos + 2];
      const isValidMintTransfer = (log: Log): boolean =>
        !used.has(log) && isEvent(log, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && log.topics[1] === ZERO && address(log.topics[2]) != null && log.data !== ZERO;
      const isManagerMintCompanion = (companion: Log): boolean =>
        !used.has(companion) && isEvent(companion, tokenAddress, BRIDGE_TOPICS.mint, 3, 1)
        && companion.topics[1] === managerWord;
      const isExactMintCompanion = (companion: Log, transfer: Log): boolean =>
        isManagerMintCompanion(companion) && companion.topics[2] === transfer.topics[2]
        && companion.data === transfer.data;

      let mintTransfer: Log | undefined;
      let mintCompanion: Log | undefined;
      let mintProofValid = false;
      if (next1 && isValidMintTransfer(next1)) {
        mintTransfer = next1;
        mintProofValid = Number(next1.logIndex) === eventIndex + 1;
      } else if (next1 && next2 && isManagerMintCompanion(next1) && isValidMintTransfer(next2)) {
        mintCompanion = next1;
        mintTransfer = next2;
        mintProofValid = isExactMintCompanion(next1, next2)
          && Number(next1.logIndex) === eventIndex + 1
          && Number(next2.logIndex) === eventIndex + 2;
      }
      if (!mintTransfer) continue;

      const attestation = logs[eventPos - 1];
      const transceiverReceive = logs[eventPos - 2];
      const attestWords = attestation && !used.has(attestation)
        && isEvent(attestation, manager, BRIDGE_TOPICS.nttMessageAttestedTo, 1, 3)
        && Number(attestation.logIndex) === eventIndex - 1
        ? words(attestation)
        : null;
      const attestedTransceiver = attestWords ? address(attestWords[1]) : null;
      const attestationValid = attestWords != null
        && attestWords[0] === digest
        && attestedTransceiver != null
        && transceivers.has(attestedTransceiver)
        && BigInt(attestWords[2]) <= 0xffn;

      const receiveValid = (() => {
        if (!attestationValid || !transceiverReceive || used.has(transceiverReceive)) return false;
        if (transceiverReceive.address !== attestedTransceiver || Number(transceiverReceive.logIndex) !== eventIndex - 2) {
          return false;
        }
        if (isEvent(transceiverReceive, attestedTransceiver, BRIDGE_TOPICS.nttReceivedMessage, 1, 4)) {
          const recvWords = words(transceiverReceive);
          return recvWords[0] !== ZERO
            && BigInt(recvWords[1]) <= 0xffffn
            && BigInt(recvWords[3]) <= 0xffffffffffffffffn;
        }
        if (isEvent(transceiverReceive, attestedTransceiver, BRIDGE_TOPICS.nttReceivedRelayedMessage, 1, 3)) {
          const recvWords = words(transceiverReceive);
          return recvWords[0] !== ZERO
            && BigInt(recvWords[1]) <= 0xffffn
            && recvWords[2] !== ZERO;
        }
        return false;
      })();

      if (mintProofValid && attestationValid && receiveValid) {
        used.add(transceiverReceive!);
        used.add(attestation!);
        if (mintCompanion) used.add(mintCompanion);
        markTransfer(rows, mintTransfer, used);
      } else {
        unprovenTransfers?.add(mintTransfer);
      }
    }
  }
}

/**
 * Receipt-bound Paxos PATH CrossChainBridgeMessenger classifier.
 * - Send: Transfer(sender, 0x0, amt) immediately preceding CrossChainSendInitiated from the
 *   pinned messenger for the configured assetDomainId.
 * - Receive: either direct Transfer(0x0, to, net) immediately preceding CrossChainSendCompleted,
 *   or fee-bearing Transfer(0x0, messenger, gross) + Transfer(messenger, to, net) immediately
 *   preceding CrossChainSendCompleted(net) where 0 < gross - net <= maxFeeRaw.
 */
function classifyPaxosPath(
  rows: MintBurnBridgeClassifiableRow[],
  logs: Log[],
  detection: MintBurnPaxosPathBridgeDetectionConfig,
  used: Set<Log>,
  unprovenTransfers: Set<Log>,
): void {
  const tokenAddress = detection.tokenAddress.toLowerCase();
  const messenger = detection.messengerAddress.toLowerCase();
  const messengerWord = addressWord(messenger);
  const expectedAssetDomain = BigInt(detection.assetDomainId);
  const maxFee = BigInt(detection.maxFeeRaw);

  for (let eventPos = 0; eventPos < logs.length; eventPos++) {
    const event = logs[eventPos]!;
    if (event.address !== messenger) continue;

    if (event.topics[0] === BRIDGE_TOPICS.paxosPathSendInitiated) {
      const prev = logs[eventPos - 1];
      const validShape = isEvent(event, messenger, BRIDGE_TOPICS.paxosPathSendInitiated, 3, 9)
        && address(event.topics[1]) != null;
      if (!validShape) {
        if (prev && !used.has(prev) && isEvent(prev, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && prev.topics[2] === ZERO) {
          unprovenTransfers.add(prev);
        }
        continue;
      }
      const data = words(event);
      const senderWord = event.topics[1]!;
      const amountWord = data[5]!;
      if (BigInt(data[4]!) !== expectedAssetDomain) {
        // The messenger also serves other assets, but an exact burn of this token under an
        // unreviewed domain is a bridge signal without a proof, never an ordinary burn.
        const exactBurn = matchTransfer(logs, used, tokenAddress, event, senderWord, ZERO, amountWord);
        if (exactBurn) unprovenTransfers.add(exactBurn);
        continue;
      }
      const isValidBurn = prev != null && !used.has(prev)
        && Number(prev.logIndex) + 1 === Number(event.logIndex)
        && isEvent(prev, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && prev.topics[1] === senderWord && prev.topics[2] === ZERO
        && prev.data === amountWord && amountWord !== ZERO;
      if (isValidBurn) {
        markTransfer(rows, prev, used);
      } else {
        if (prev && !used.has(prev) && isEvent(prev, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && prev.topics[2] === ZERO) {
          unprovenTransfers.add(prev);
        }
        const matchingBurn = matchTransfer(logs, used, tokenAddress, event, senderWord, ZERO, amountWord);
        if (matchingBurn) unprovenTransfers.add(matchingBurn);
      }
      continue;
    }

    if (event.topics[0] === BRIDGE_TOPICS.paxosPathSendCompleted) {
      const prev1 = logs[eventPos - 1];
      const prev2 = logs[eventPos - 2];
      const validShape = isEvent(event, messenger, BRIDGE_TOPICS.paxosPathSendCompleted, 3, 3)
        && address(event.topics[2]) != null;
      if (!validShape) {
        for (const candidate of [prev1, prev2]) {
          if (candidate && !used.has(candidate) && isEvent(candidate, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && candidate.topics[1] === ZERO) {
            unprovenTransfers.add(candidate);
          }
        }
        continue;
      }
      const data = words(event);
      if (address(data[1]) !== tokenAddress) continue;
      const recipientWord = event.topics[2]!;
      const netWord = data[2]!;
      const netAmount = BigInt(netWord);

      const isDirectReceive = prev1 != null && !used.has(prev1)
        && Number(prev1.logIndex) + 1 === Number(event.logIndex)
        && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && prev1.topics[1] === ZERO && prev1.topics[2] === recipientWord
        && prev1.data === netWord && netAmount > 0n;
      if (isDirectReceive) {
        markTransfer(rows, prev1, used);
        continue;
      }

      const isFeeStructure = prev1 != null && prev2 != null && !used.has(prev1) && !used.has(prev2)
        && Number(prev2.logIndex) + 1 === Number(prev1.logIndex)
        && Number(prev1.logIndex) + 1 === Number(event.logIndex)
        && isEvent(prev2, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && prev2.topics[1] === ZERO && prev2.topics[2] === messengerWord
        && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && prev1.topics[1] === messengerWord && prev1.topics[2] === recipientWord
        && prev1.data === netWord && netAmount > 0n;
      if (isFeeStructure) {
        const grossAmount = BigInt(prev2.data);
        if (grossAmount > netAmount && grossAmount - netAmount <= maxFee) {
          used.add(prev1);
          markTransfer(rows, prev2, used);
          continue;
        }
      }

      for (const candidate of [prev1, prev2]) {
        if (candidate && !used.has(candidate) && isEvent(candidate, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && candidate.topics[1] === ZERO) {
          unprovenTransfers.add(candidate);
        }
      }
      const matchingMint = matchTransfer(logs, used, tokenAddress, event, ZERO, recipientWord, netWord);
      if (matchingMint) unprovenTransfers.add(matchingMint);
    }
  }
}

/**
 * An undecodable event from a pinned SecuritizeBridge names no account or amount, so every open
 * zero-address transfer in its own log segment (back to the previous pinned bridge event) is unproven.
 */
function flagBridgeSegment(
  logs: Log[], eventPos: number, bridges: ReadonlySet<string>, tokenAddress: string, zeroTopic: 1 | 2,
  used: Set<Log>, unprovenTransfers: Set<Log>,
): void {
  for (let i = eventPos - 1; i >= 0 && !bridges.has(logs[i]!.address); i--) {
    const log = logs[i]!;
    if (!used.has(log) && isEvent(log, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && log.topics[zeroTopic] === ZERO) {
      unprovenTransfers.add(log);
    }
  }
}

/** Decoded DSToken Burn reason, or null when the payload is undecodable. */
function dsTokenBurnReason(log: Log): string | null {
  try {
    return decodeEventLog({
      abi: [DS_TOKEN_BURN_EVENT],
      topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
      data: log.data as `0x${string}`,
    }).args.reason;
  } catch {
    return null;
  }
}

/** An undecodable reason cannot rule the bridge out, so it counts as a bridge burn. */
function isBridgeReasonBurn(log: Log, tokenAddress: string): boolean {
  if (log.address !== tokenAddress || log.topics[0] !== BRIDGE_TOPICS.dsTokenBurn) return false;
  const reason = dsTokenBurnReason(log);
  return reason === null || reason === "bridge";
}

/**
 * Receipt-bound SecuritizeBridge v2 (Wormhole Core + Executor) classifier.
 * - Send: Wormhole LogMessagePublished(sender=bridge) -> [optional Transfer(sourceWallet, twoStep, value)]
 *   -> DSToken Burn(burnedAccount, value, "bridge") -> Transfer(burnedAccount, 0x0, value) -> DSTokenBridgeSend.
 * - Receive: DSToken Issue(mintedAccount, value, *) -> Transfer(0x0, mintedAccount, value)
 *   -> [optional Transfer(mintedAccount, destination, value)] -> DSTokenBridgeReceive.
 * - A Burn(reason="bridge") that no send proof consumed stays unproven, whichever bridge emitted it.
 */
function classifySecuritizeWormhole(
  rows: MintBurnBridgeClassifiableRow[],
  logs: Log[],
  detection: MintBurnSecuritizeWormholeBridgeDetectionConfig,
  used: Set<Log>,
  unprovenTransfers: Set<Log>,
): void {
  const tokenAddress = detection.tokenAddress.toLowerCase();
  const wormholeCore = detection.wormholeCoreAddress.toLowerCase();
  const bridges = new Set(detection.bridgeAddresses.map((entry) => entry.toLowerCase()));

  for (let eventPos = 0; eventPos < logs.length; eventPos++) {
    const event = logs[eventPos]!;
    if (!bridges.has(event.address)) continue;

    if (event.topics[0] === BRIDGE_TOPICS.securitizeBridgeSend) {
      let parsed: { dsToken: string; sourceWallet: string; value: bigint } | null = null;
      try {
        const { args } = decodeEventLog({
          abi: [SECURITIZE_BRIDGE_SEND_EVENT],
          topics: event.topics as [`0x${string}`, ...`0x${string}`[]],
          data: event.data as `0x${string}`,
        });
        parsed = { dsToken: args.dsToken.toLowerCase(), sourceWallet: args.sourceWallet.toLowerCase(), value: args.value };
      } catch { /* Malformed bridge send event cannot prove a bridge burn. */ }
      if (!parsed) {
        flagBridgeSegment(logs, eventPos, bridges, tokenAddress, 2, used, unprovenTransfers);
        continue;
      }
      if (parsed.dsToken !== tokenAddress) continue;

      const sourceWallet = address(parsed.sourceWallet);
      const amountWord = `0x${parsed.value.toString(16).padStart(64, "0")}`;
      let matched = false;

      if (sourceWallet && parsed.value > 0n) {
        const sourceWord = addressWord(sourceWallet);
        const bridgeWord = addressWord(event.address);
        for (let burnPos = eventPos - 1; burnPos >= 0; burnPos--) {
          const burnTransfer = logs[burnPos]!;
          if (used.has(burnTransfer) || !isEvent(burnTransfer, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)) continue;
          if (burnTransfer.topics[2] !== ZERO || burnTransfer.data !== amountWord) continue;
          const burnedAccountWord = burnTransfer.topics[1]!;
          if (!address(burnedAccountWord)) continue;

          const burnEvent = logs[burnPos - 1];
          if (!burnEvent || used.has(burnEvent) || Number(burnEvent.logIndex) + 1 !== Number(burnTransfer.logIndex)) continue;
          if (burnEvent.address !== tokenAddress || burnEvent.topics[0] !== BRIDGE_TOPICS.dsTokenBurn || burnEvent.topics.length !== 2) continue;
          if (burnEvent.topics[1] !== burnedAccountWord) continue;
          let burnValid = false;
          try {
            const { args } = decodeEventLog({
              abi: [DS_TOKEN_BURN_EVENT],
              topics: burnEvent.topics as [`0x${string}`, ...`0x${string}`[]],
              data: burnEvent.data as `0x${string}`,
            });
            burnValid = args.value === parsed.value && args.reason === "bridge";
          } catch { burnValid = false; }
          if (!burnValid) continue;

          let funding: Log | undefined;
          if (burnedAccountWord !== sourceWord) {
            funding = matchTransfer(logs, used, tokenAddress, burnEvent, sourceWord, burnedAccountWord, amountWord);
            if (!funding) {
              unprovenTransfers.add(burnTransfer);
              break;
            }
          }

          const earliestTokenLog = funding ?? burnEvent;
          const wormholeMsg = [...logs].reverse().find((log) => {
            if (used.has(log) || Number(log.logIndex) >= Number(earliestTokenLog.logIndex)) return false;
            if (log.address !== wormholeCore || log.topics[0] !== BRIDGE_TOPICS.wormholeLogMessagePublished || log.topics.length !== 2) return false;
            if (log.topics[1] !== bridgeWord) return false;
            try {
              decodeAbiParameters(WORMHOLE_LOG_MESSAGE_PUBLISHED_DATA, log.data as `0x${string}`);
              return true;
            } catch {
              return false;
            }
          });
          if (!wormholeMsg) {
            unprovenTransfers.add(burnTransfer);
            break;
          }

          used.add(wormholeMsg);
          if (funding) used.add(funding);
          used.add(burnEvent);
          markTransfer(rows, burnTransfer, used);
          matched = true;
          break;
        }
      }

      if (!matched) {
        for (let i = eventPos - 1; i >= 0; i--) {
          const candidate = logs[i]!;
          if (used.has(candidate) || !isEvent(candidate, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) || candidate.topics[2] !== ZERO) continue;
          const prior = logs[i - 1];
          const hasBridgeBurn = prior != null && Number(prior.logIndex) + 1 === Number(candidate.logIndex)
            && prior.address === tokenAddress && prior.topics[0] === BRIDGE_TOPICS.dsTokenBurn;
          if (hasBridgeBurn || candidate.data === amountWord || (sourceWallet && candidate.topics[1] === addressWord(sourceWallet))) {
            unprovenTransfers.add(candidate);
            break;
          }
        }
      }
      continue;
    }

    if (event.topics[0] === BRIDGE_TOPICS.securitizeBridgeReceive) {
      let parsed: { dsToken: string; destinationAddress: string; value: bigint } | null = null;
      try {
        const { args } = decodeEventLog({
          abi: [SECURITIZE_BRIDGE_RECEIVE_EVENT],
          topics: event.topics as [`0x${string}`, ...`0x${string}`[]],
          data: event.data as `0x${string}`,
        });
        parsed = { dsToken: args.dsToken.toLowerCase(), destinationAddress: args.destinationAddress.toLowerCase(), value: args.value };
      } catch { /* Malformed bridge receive event cannot prove a bridge mint. */ }
      if (!parsed) {
        flagBridgeSegment(logs, eventPos, bridges, tokenAddress, 1, used, unprovenTransfers);
        continue;
      }
      if (parsed.dsToken !== tokenAddress) continue;

      const destination = address(parsed.destinationAddress);
      const amountWord = `0x${parsed.value.toString(16).padStart(64, "0")}`;
      let matched = false;

      if (destination && parsed.value > 0n) {
        const destinationWord = addressWord(destination);
        const prev1 = logs[eventPos - 1];
        const prev2 = logs[eventPos - 2];
        const prev3 = logs[eventPos - 3];

        if (prev1 && prev2 && !used.has(prev1) && !used.has(prev2)
          && Number(prev2.logIndex) + 1 === Number(prev1.logIndex)
          && Number(prev1.logIndex) + 1 === Number(event.logIndex)
          && isEvent(prev2, tokenAddress, BRIDGE_TOPICS.dsTokenIssue, 2, 2)
          && prev2.topics[1] === destinationWord && words(prev2)[0] === amountWord
          && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
          && prev1.topics[1] === ZERO && prev1.topics[2] === destinationWord && prev1.data === amountWord) {
          used.add(prev2);
          markTransfer(rows, prev1, used);
          matched = true;
        } else if (prev1 && prev2 && prev3 && !used.has(prev1) && !used.has(prev2) && !used.has(prev3)
          && Number(prev3.logIndex) + 1 === Number(prev2.logIndex)
          && Number(prev2.logIndex) + 1 === Number(prev1.logIndex)
          && Number(prev1.logIndex) + 1 === Number(event.logIndex)
          && isEvent(prev2, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
          && prev2.topics[1] === ZERO && address(prev2.topics[2]) != null && prev2.topics[2] !== destinationWord
          && prev2.data === amountWord
          && isEvent(prev3, tokenAddress, BRIDGE_TOPICS.dsTokenIssue, 2, 2)
          && prev3.topics[1] === prev2.topics[2] && words(prev3)[0] === amountWord
          && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
          && prev1.topics[1] === prev2.topics[2] && prev1.topics[2] === destinationWord && prev1.data === amountWord) {
          used.add(prev3);
          used.add(prev1);
          markTransfer(rows, prev2, used);
          matched = true;
        }
      }

      if (!matched) {
        for (const candidate of [logs[eventPos - 1], logs[eventPos - 2]]) {
          if (candidate && !used.has(candidate) && isEvent(candidate, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && candidate.topics[1] === ZERO) {
            unprovenTransfers.add(candidate);
          }
        }
        if (destination) {
          const matchingMint = matchTransfer(logs, used, tokenAddress, event, ZERO, addressWord(destination), amountWord);
          if (matchingMint) unprovenTransfers.add(matchingMint);
        }
      }
    }
  }

  logs.forEach((burn, burnPos) => {
    if (used.has(burn) || !isBridgeReasonBurn(burn, tokenAddress)) return;
    const transfer = logs.slice(burnPos + 1).find((log) => !used.has(log)
      && isEvent(log, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
      && log.topics[1] === burn.topics[1] && log.topics[2] === ZERO);
    if (transfer) unprovenTransfers.add(transfer);
  });
}

interface ParsedGatewayBurned {
  token: string;
  depositor: string;
  specHash: string;
  value: bigint;
  fee: bigint;
  fromAvailable: bigint;
  fromWithdrawing: bigint;
}

interface ParsedGatewayInsufficientBalance {
  token: string;
  depositor: string;
  requested: bigint;
  available: bigint;
  withdrawing: bigint;
}

function parseGatewayBurned(log: Log, gatewayWallet: string): ParsedGatewayBurned | null {
  if (!isEvent(log, gatewayWallet, BRIDGE_TOPICS.gatewayBurned, 4, 7)) return null;
  const token = address(log.topics[1]);
  const depositor = address(log.topics[2]);
  const specHash = log.topics[3]!;
  if (!token || !depositor || specHash === ZERO) return null;
  const data = words(log);
  if (BigInt(data[0]!) > 0xffffffffn || !address(data[2])) return null;
  const value = BigInt(data[3]!), fee = BigInt(data[4]!);
  const fromAvailable = BigInt(data[5]!), fromWithdrawing = BigInt(data[6]!);
  if (value + fee !== fromAvailable + fromWithdrawing) return null;
  return { token, depositor, specHash, value, fee, fromAvailable, fromWithdrawing };
}

function parseGatewayInsufficientBalance(log: Log, gatewayWallet: string): ParsedGatewayInsufficientBalance | null {
  if (!isEvent(log, gatewayWallet, BRIDGE_TOPICS.gatewayInsufficientBalance, 3, 3)) return null;
  const token = address(log.topics[1]);
  const depositor = address(log.topics[2]);
  if (!token || !depositor) return null;
  const data = words(log);
  return { token, depositor, requested: BigInt(data[0]!), available: BigInt(data[1]!), withdrawing: BigInt(data[2]!) };
}

function insufficientBalanceMatchesBurned(
  insuff: ParsedGatewayInsufficientBalance,
  burned: ParsedGatewayBurned,
): boolean {
  const deducted = burned.fromAvailable + burned.fromWithdrawing;
  return insuff.token === burned.token
    && insuff.depositor === burned.depositor
    && insuff.available === burned.fromAvailable
    && insuff.withdrawing === burned.fromWithdrawing
    && insuff.requested > deducted;
}

/**
 * Receipt-bound Circle Gateway (GatewayMinter + GatewayWallet) classifier.
 * - Mint: exact consecutive triple Mint(gatewayMinter, recipient, value) -> Transfer(0x0, recipient, value)
 *   -> AttestationUsed(token, recipient, specHash, ..., value) on gatewayMinter with receipt-unique specHash.
 * - Burn (forward-summing): contiguous GatewayBurned+ (each with receipt-unique specHash and any immediately
 *   preceding InsufficientBalance bound by token, depositor, balance components and requested > deducted)
 *   on gatewayWallet for token -> Transfer(gatewayWallet, feeRecipient, sum(fee)) (always required, including 0)
 *   -> Burn(gatewayWallet, sum(value)) -> Transfer(gatewayWallet, 0x0, sum(value)).
 *   Broken batch state carries through wallet settlement and resets only after a complete, valid settlement.
 */
function classifyCircleGateway(
  rows: MintBurnBridgeClassifiableRow[],
  logs: Log[],
  detection: MintBurnCircleGatewayBridgeDetectionConfig,
  used: Set<Log>,
  unprovenTransfers: Set<Log>,
): void {
  const tokenAddress = detection.tokenAddress.toLowerCase();
  const gatewayMinter = detection.gatewayMinterAddress.toLowerCase();
  const gatewayWallet = detection.gatewayWalletAddress.toLowerCase();
  const minterWord = addressWord(gatewayMinter);
  const walletWord = addressWord(gatewayWallet);

  const minterSpecHashCounts = new Map<string, number>();
  const walletSpecHashCounts = new Map<string, number>();
  for (const log of logs) {
    if (log.address === gatewayMinter && log.topics[0] === BRIDGE_TOPICS.gatewayAttestationUsed && log.topics.length >= 4) {
      const hash = log.topics[3]!;
      minterSpecHashCounts.set(hash, (minterSpecHashCounts.get(hash) ?? 0) + 1);
    } else if (log.address === gatewayWallet && log.topics[0] === BRIDGE_TOPICS.gatewayBurned && log.topics.length >= 4) {
      const hash = log.topics[3]!;
      walletSpecHashCounts.set(hash, (walletSpecHashCounts.get(hash) ?? 0) + 1);
    }
  }

  let walletBatch: {
    logs: Log[];
    burnSum: bigint;
    feeSum: bigint;
    expectedLogIndex: number;
    pendingInsuff: ParsedGatewayInsufficientBalance | null;
    hasBurned: boolean;
    valid: boolean;
  } | null = null;

  for (let pos = 0; pos < logs.length; pos++) {
    const event = logs[pos]!;
    if (used.has(event)) {
      if (walletBatch) {
        walletBatch.valid = false;
        walletBatch.pendingInsuff = null;
      }
      continue;
    }

    if (event.address === gatewayMinter && event.topics[0] === BRIDGE_TOPICS.gatewayAttestationUsed) {
      if (walletBatch) {
        walletBatch.valid = false;
        walletBatch.pendingInsuff = null;
      }
      const prev1 = logs[pos - 1];
      const prev2 = logs[pos - 2];
      const validShape = isEvent(event, gatewayMinter, BRIDGE_TOPICS.gatewayAttestationUsed, 4, 4);
      if (!validShape) {
        if (prev1 && !used.has(prev1) && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && prev1.topics[1] === ZERO) {
          unprovenTransfers.add(prev1);
        }
        continue;
      }
      if (address(event.topics[1]) !== tokenAddress) continue;
      const recipient = address(event.topics[2]);
      const specHash = event.topics[3]!;
      const data = words(event);
      const valueWord = data[3]!;
      const value = BigInt(valueWord);
      const headerValid = recipient != null && specHash !== ZERO
        && minterSpecHashCounts.get(specHash) === 1
        && BigInt(data[0]!) <= 0xffffffffn && value > 0n;
      const recipientWord = event.topics[2]!;

      const tripleValid = headerValid
        && prev2 != null && prev1 != null && !used.has(prev2) && !used.has(prev1)
        && Number(prev2.logIndex) + 1 === Number(prev1.logIndex)
        && Number(prev1.logIndex) + 1 === Number(event.logIndex)
        && isEvent(prev2, tokenAddress, BRIDGE_TOPICS.mint, 3, 1)
        && prev2.topics[1] === minterWord && prev2.topics[2] === recipientWord && prev2.data === valueWord
        && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && prev1.topics[1] === ZERO && prev1.topics[2] === recipientWord && prev1.data === valueWord;

      if (tripleValid) {
        used.add(prev2);
        used.add(event);
        markTransfer(rows, prev1, used);
      } else {
        if (prev1 && !used.has(prev1) && isEvent(prev1, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1) && prev1.topics[1] === ZERO) {
          unprovenTransfers.add(prev1);
        }
        if (recipient) {
          const matchingMint = matchTransfer(logs, used, tokenAddress, event, ZERO, recipientWord, valueWord);
          if (matchingMint) unprovenTransfers.add(matchingMint);
        }
      }
      continue;
    }

    const eventIndex = Number(event.logIndex);
    const isWalletInsuff = event.address === gatewayWallet && event.topics[0] === BRIDGE_TOPICS.gatewayInsufficientBalance;
    const isWalletBurned = event.address === gatewayWallet && event.topics[0] === BRIDGE_TOPICS.gatewayBurned;

    if (walletBatch == null) {
      if (isWalletInsuff) {
        const insuff = parseGatewayInsufficientBalance(event, gatewayWallet);
        if (insuff != null && insuff.token !== tokenAddress) {
          const next = logs[pos + 1];
          const nextBurned = next && !used.has(next) && Number(next.logIndex) === eventIndex + 1
            ? parseGatewayBurned(next, gatewayWallet)
            : null;
          if (nextBurned && insufficientBalanceMatchesBurned(insuff, nextBurned)) continue;
          walletBatch = {
            logs: [event], burnSum: 0n, feeSum: 0n, expectedLogIndex: eventIndex + 1,
            pendingInsuff: null, hasBurned: false, valid: false,
          };
          continue;
        }
        walletBatch = {
          logs: [event], burnSum: 0n, feeSum: 0n, expectedLogIndex: eventIndex + 1,
          pendingInsuff: insuff, hasBurned: false, valid: insuff != null,
        };
      } else if (isWalletBurned) {
        const burned = parseGatewayBurned(event, gatewayWallet);
        if (burned != null && burned.token !== tokenAddress) continue;
        const valid = burned != null && walletSpecHashCounts.get(burned.specHash) === 1;
        walletBatch = {
          logs: [event],
          burnSum: valid ? burned.value : 0n,
          feeSum: valid ? burned.fee : 0n,
          expectedLogIndex: eventIndex + 1,
          pendingInsuff: null,
          hasBurned: true,
          valid,
        };
      }
      continue;
    }

    if (eventIndex !== walletBatch.expectedLogIndex) {
      walletBatch.valid = false;
      walletBatch.pendingInsuff = null;
    }

    if (isWalletInsuff) {
      if (walletBatch.pendingInsuff != null) {
        walletBatch.valid = false;
        walletBatch.pendingInsuff = null;
      } else if (walletBatch.valid) {
        const insuff = parseGatewayInsufficientBalance(event, gatewayWallet);
        if (insuff != null && insuff.token === tokenAddress) {
          walletBatch.pendingInsuff = insuff;
        } else {
          walletBatch.valid = false;
          walletBatch.pendingInsuff = null;
        }
      }
      walletBatch.logs.push(event);
      walletBatch.expectedLogIndex = eventIndex + 1;
      continue;
    }

    if (isWalletBurned) {
      if (walletBatch.valid) {
        const burned = parseGatewayBurned(event, gatewayWallet);
        const matchesInsuff = walletBatch.pendingInsuff == null
          || (burned != null && insufficientBalanceMatchesBurned(walletBatch.pendingInsuff, burned));
        if (burned != null && burned.token === tokenAddress && walletSpecHashCounts.get(burned.specHash) === 1 && matchesInsuff) {
          walletBatch.burnSum += burned.value;
          walletBatch.feeSum += burned.fee;
          walletBatch.pendingInsuff = null;
          walletBatch.hasBurned = true;
        } else {
          walletBatch.valid = false;
          walletBatch.pendingInsuff = null;
        }
      }
      walletBatch.logs.push(event);
      walletBatch.expectedLogIndex = eventIndex + 1;
      continue;
    }

    const burnEvent = logs[pos + 1];
    const burnTransfer = logs[pos + 2];
    const validSettlement = walletBatch.valid && walletBatch.hasBurned && walletBatch.pendingInsuff == null
      && walletBatch.burnSum > 0n
      && isEvent(event, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
      && event.topics[1] === walletWord
      && address(event.topics[2]) != null && event.topics[2] !== ZERO
      && BigInt(event.data) === walletBatch.feeSum
      && burnEvent != null && !used.has(burnEvent)
      && Number(burnEvent.logIndex) === eventIndex + 1
      && isEvent(burnEvent, tokenAddress, BRIDGE_TOPICS.burn, 2, 1)
      && burnEvent.topics[1] === walletWord && BigInt(burnEvent.data) === walletBatch.burnSum
      && burnTransfer != null && !used.has(burnTransfer)
      && Number(burnTransfer.logIndex) === eventIndex + 2
      && isEvent(burnTransfer, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
      && burnTransfer.topics[1] === walletWord && burnTransfer.topics[2] === ZERO
      && BigInt(burnTransfer.data) === walletBatch.burnSum;

    if (validSettlement) {
      for (const groupLog of walletBatch.logs) used.add(groupLog);
      used.add(event);
      used.add(burnEvent!);
      markTransfer(rows, burnTransfer!, used);
      pos += 2;
      walletBatch = null;
    } else {
      walletBatch.valid = false;
      walletBatch.pendingInsuff = null;
      if (isEvent(event, tokenAddress, BRIDGE_TOPICS.transfer, 3, 1)
        && event.topics[1] === walletWord && event.topics[2] === ZERO) {
        unprovenTransfers.add(event);
      }
    }
  }
}

function knownBridgeAddressesFor(detection: MintBurnBridgeDetectionConfig): string[] {
  switch (detection.protocol) {
    case "ccip":
      return [...detection.knownBridgePoolAddresses, ...(detection.externalMinterAddress ? [detection.externalMinterAddress] : [])];
    case "cctp":
      return [...detection.knownBridgePoolAddresses];
    case "layerzero-oft":
      return [...detection.knownBridgeContractAddresses];
    case "wormhole-ntt":
      return [detection.nttManagerAddress, ...detection.knownBridgePoolAddresses];
    case "paxos-path":
      return [detection.messengerAddress, ...detection.knownBridgePoolAddresses];
    case "securitize-wormhole":
      return [...detection.bridgeAddresses, ...detection.knownBridgePoolAddresses];
    case "circle-gateway":
      return [detection.gatewayMinterAddress, detection.gatewayWalletAddress, ...detection.knownBridgePoolAddresses];
  }
}

function markUnresolved(rows: MintBurnBridgeClassifiableRow[], logs: Log[], ctx: MintBurnTxContext | null, pools: string[], tokenAddresses: ReadonlySet<string>): void {
  const known = new Set(pools.map((pool) => pool.toLowerCase()));
  for (const row of rows) {
    if (row.flow_type !== "standard") continue;
    const knownMinter = row.direction === "mint" && logs.some((log) => tokenAddresses.has(log.address)
      && isEvent(log, log.address, BRIDGE_TOPICS.mint, 3, 1)
      && known.has(address(log.topics[1]) ?? "") && address(log.topics[2]) === row.counterparty?.toLowerCase()
      && logs.some((transfer) => isEvent(transfer, log.address, BRIDGE_TOPICS.transfer, 3, 1) && transfer.topics[1] === ZERO
        && transfer.topics[2] === log.topics[2] && transfer.data === log.data && Number(transfer.logIndex) === Number(log.logIndex) + 1
        && row.id.endsWith(`-${row.tx_hash}-${Number(transfer.logIndex)}`)));
    if (!known.has(row.counterparty?.toLowerCase() ?? "") && !knownMinter) continue;
    const reason = !ctx || !ctx.receiptLogs ? "tx-context-unavailable" : "known-bridge-pool-without-bridge-signal";
    row.bridge_review_reason = reason;
    row.burn_type = "review_required"; row.burn_review_reason = reason;
  }
}

/**
 * Runs one or more bridge detectors over each transaction sharing a single `used` log set:
 * 1. All protocol proof matchers execute first.
 * 2. Unproven OFT signals & `markUnresolved()` execute over the union of known pools/adapters.
 * 3. CCIP native-governor proofs clear only exact non-bridge governor rows.
 */
export function classifyCompositeBridge(
  rows: MintBurnBridgeClassifiableRow[],
  detections: readonly MintBurnBridgeDetectionConfig[],
  contexts: Map<string, MintBurnTxContext | null>,
): void {
  if (detections.length === 0) return;
  const unionPools = [...new Set(detections.flatMap(knownBridgeAddressesFor))];
  const tokenAddresses = new Set(detections.map((d) => d.tokenAddress.toLowerCase()));

  for (const [hash, txRows] of groupRowsByTx(rows)) {
    const ctx = contexts.get(hash) ?? null;
    const logs = receiptLogs(ctx);
    const used = new Set<Log>();
    if (!logs) { markContextUnavailable(txRows); continue; }

    const unprovenBridgeTransfers = new Set<Log>();
    for (const detection of detections) {
      switch (detection.protocol) {
        case "cctp":
          classifyCctp(txRows, logs, detection, used);
          break;
        case "ccip":
          classifyCcip(txRows, logs, detection, used);
          break;
        case "layerzero-oft":
          classifyLayerZeroOftTx(txRows, logs, detection, used, unprovenBridgeTransfers);
          break;
        case "wormhole-ntt":
          classifyWormholeNtt(txRows, logs, detection, used, unprovenBridgeTransfers);
          break;
        case "paxos-path":
          classifyPaxosPath(txRows, logs, detection, used, unprovenBridgeTransfers);
          break;
        case "securitize-wormhole":
          classifySecuritizeWormhole(txRows, logs, detection, used, unprovenBridgeTransfers);
          break;
        case "circle-gateway":
          classifyCircleGateway(txRows, logs, detection, used, unprovenBridgeTransfers);
          break;
      }
    }

    for (const transfer of unprovenBridgeTransfers) {
      if (used.has(transfer)) continue;
      for (const row of transferRows(txRows, transfer)) {
        if (row.flow_type !== "standard") continue;
        row.bridge_review_reason = "known-bridge-pool-without-bridge-signal";
        row.burn_type = "review_required";
        row.burn_review_reason = row.bridge_review_reason;
      }
    }

    markUnresolved(txRows, logs, ctx, unionPools, tokenAddresses);

    // Bridge protocols consume their movements first; native proof clears only the remaining exact rows.
    for (const detection of detections) {
      if (detection.protocol === "ccip") classifyNativeGovernor(txRows, logs, detection, used);
    }
  }
}
