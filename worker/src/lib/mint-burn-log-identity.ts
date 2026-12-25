import type { AlchemyLogEntry, AlchemyTopicFilter } from "./alchemy-logs";

export const MINT_BURN_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const ZERO = `0x${"0".repeat(64)}`;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_WORD = /^0x0{24}[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;

export function mintBurnLogQuantity(value: unknown): number {
  if (typeof value !== "string" || !QUANTITY.test(value)) throw new Error("invalid-rpc-quantity");
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed)) throw new Error("unsafe-rpc-quantity");
  return parsed;
}

/** Shared response identity boundary; conservation adds its reviewed amount/law checks. */
export function createMintBurnLogIdentityValidator() {
  const seen = new Map<string, string>();
  const blockHashes = new Map<number, string>();

  function checkLog(
    log: AlchemyLogEntry,
    emitter: string | ReadonlySet<string>,
    topics: readonly AlchemyTopicFilter[],
    fromBlock: number,
    toBlock: number,
    topicArity: number | undefined,
    localSeen: Map<string, string>,
    localBlockHashes: Map<number, string>,
  ): { unique: boolean; key: string; identity: string; block: number; hash: string } {
    const block = mintBurnLogQuantity(log.blockNumber);
    const transactionIndex = mintBurnLogQuantity(log.transactionIndex);
    const index = mintBurnLogQuantity(log.logIndex);
    const logAddress = log.address.toLowerCase();
    const emitterMatches = typeof emitter === "string"
      ? logAddress === emitter.toLowerCase()
      : emitter.has(logAddress);
    if (log.removed !== false || !emitterMatches ||
      block < fromBlock || block > toBlock || !WORD.test(log.blockHash) || log.blockHash === ZERO ||
      !WORD.test(log.transactionHash) || log.transactionHash === ZERO ||
      (topicArity != null && log.topics.length !== topicArity)) throw new Error("invalid-raw-log");
    for (const { index: topicIndex, value } of topics) {
      const actual = log.topics[topicIndex]?.toLowerCase();
      if (!(typeof value === "string" ? [value] : value).some((expected) => expected.toLowerCase() === actual)) {
        throw new Error("invalid-raw-log");
      }
    }
    if (log.topics[0]?.toLowerCase() === MINT_BURN_TRANSFER_TOPIC && (topicArity == null || topicArity === 3) &&
      (log.topics.length !== 3 || !ADDRESS_WORD.test(log.topics[1]!) || !ADDRESS_WORD.test(log.topics[2]!))) {
      throw new Error("invalid-raw-log");
    }
    const hash = log.blockHash.toLowerCase();
    const existingHash = localBlockHashes.get(block) ?? blockHashes.get(block);
    if (existingHash != null && existingHash !== hash) throw new Error("inconsistent-log-block-hash");
    const key = `${log.transactionHash.toLowerCase()}:${index}`;
    const identity = JSON.stringify([logAddress, block, hash, transactionIndex, log.topics.map((topic) => topic.toLowerCase()), log.data.toLowerCase()]);
    const existingIdentity = localSeen.get(key) ?? seen.get(key);
    if (existingIdentity != null) {
      if (existingIdentity !== identity) throw new Error("conflicting-duplicate-log");
      return { unique: false, key, identity, block, hash };
    }
    return { unique: true, key, identity, block, hash };
  }

  return {
    blockHashes,
    validate(log: AlchemyLogEntry, emitter: string | ReadonlySet<string>, topics: readonly AlchemyTopicFilter[],
      fromBlock: number, toBlock: number, topicArity?: number): boolean {
      const checked = checkLog(log, emitter, topics, fromBlock, toBlock, topicArity, seen, blockHashes);
      blockHashes.set(checked.block, checked.hash);
      if (!checked.unique) return false;
      seen.set(checked.key, checked.identity);
      return true;
    },
    /** Validate a batch atomically: mutates shared state only if every log passes. */
    validateBatch(logs: readonly AlchemyLogEntry[], emitter: string | ReadonlySet<string>,
      topics: readonly AlchemyTopicFilter[], fromBlock: number, toBlock: number, topicArity?: number): AlchemyLogEntry[] {
      const batchSeen = new Map<string, string>();
      const batchBlockHashes = new Map<number, string>();
      const accepted: AlchemyLogEntry[] = [];
      for (const log of logs) {
        const checked = checkLog(log, emitter, topics, fromBlock, toBlock, topicArity, batchSeen, batchBlockHashes);
        batchBlockHashes.set(checked.block, checked.hash);
        if (!checked.unique) continue;
        batchSeen.set(checked.key, checked.identity);
        accepted.push(log);
      }
      for (const [block, hash] of batchBlockHashes) blockHashes.set(block, hash);
      for (const [key, identity] of batchSeen) seen.set(key, identity);
      return accepted;
    },
  };
}

export type MintBurnLogIdentityValidator = ReturnType<typeof createMintBurnLogIdentityValidator>;
