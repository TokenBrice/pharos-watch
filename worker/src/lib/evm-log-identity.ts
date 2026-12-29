import type { EtherscanLogEntry } from "./evm-logs";

export interface AlchemyTopicFilter {
  index: number;
  value: string | readonly string[];
}

export type EvmLogLike = Pick<
  EtherscanLogEntry,
  "address" | "topics" | "data" | "blockNumber" | "transactionHash" | "logIndex"
> & {
  timeStamp?: string;
  removed?: boolean;
  blockHash?: string;
  transactionIndex?: string;
};

const NONZERO_RPC_HASH = /^0x(?!0{64}$)[0-9a-fA-F]{64}$/;
const EVM_HASH = /^0x[0-9a-f]{64}$/i;
function isHexQuantity(value: unknown): value is string {
  return typeof value === "string" && /^0x[0-9a-f]+$/i.test(value) && Number.isSafeInteger(Number(value));
}

function isLogIndex(value: unknown, allowDecimal = true): boolean {
  return isHexQuantity(value) || (allowDecimal && typeof value === "string" && /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value)));
}

export function bindIdentity<K, V>(map: Map<K, V>, key: K, value: V): boolean {
  if (map.has(key)) return map.get(key) === value;
  map.set(key, value);
  return true;
}

export function evmLogKey(transactionHash: string, index: number): string {
  return `${transactionHash.toLowerCase()}:${index}`;
}

export function hasEvmLogIdentity(
  log: Partial<Record<keyof EvmLogLike, unknown>>,
  emitter: string | ReadonlySet<string>,
  source: "explorer" | "transfer" | "rpc" | "mint-burn",
): boolean {
  if (typeof log.address !== "string") return false;
  const address = log.address.toLowerCase();
  if (typeof emitter === "string" ? address !== emitter.toLowerCase() : !emitter.has(address)) return false;
  // Mint/burn also requires canonical nonzero hashes. Only explorer events
  // may carry decimal indices, and legacy transfer replies may omit a hash.
  const hash = source === "mint-burn" ? NONZERO_RPC_HASH : EVM_HASH;
  const rpc = source === "rpc" || source === "mint-burn";
  return typeof log.transactionHash === "string" && hash.test(log.transactionHash)
    && isHexQuantity(log.blockNumber) && isLogIndex(log.logIndex, source === "explorer")
    && (log.blockHash === undefined || (source === "transfer" && log.blockHash === null)
      || (typeof log.blockHash === "string" && hash.test(log.blockHash)))
    && (log.removed === undefined || log.removed === false)
    && (!rpc || (log.removed === false && !!log.blockHash && isHexQuantity(log.transactionIndex)));
}

// A provider identity conflict invalidates the range, even after repeated observations.
// Only isolated malformed rows can enter the bounded retry/quarantine path.
export function createLogAdmission(contractAddress: string) {
  const emitter = contractAddress.toLowerCase();
  const byId = new Map<string, EvmLogLike>();
  const positions = new Map<string, string>();
  const hashes = new Map<number, string>();
  const transactionPositions = new Map<string, string>();
  const transactionHashes = new Map<string, string>();
  const rejectedById = new Map<string, number>();

  // Even a rejected explorer row can supply usable identity evidence. Never
  // decode it or let it consume the valid copy in the deduplication map.
  function observe(log: Partial<Record<keyof EvmLogLike, unknown>>, rejected: boolean): boolean {
    if (!isHexQuantity(log.blockNumber)) return true;
    const block = Number(log.blockNumber);
    if (typeof log.blockHash === "string" && EVM_HASH.test(log.blockHash)
      && !bindIdentity(hashes, block, log.blockHash.toLowerCase())) return false;
    if (typeof log.transactionHash !== "string" || !EVM_HASH.test(log.transactionHash)) return true;
    const tx = log.transactionHash.toLowerCase();
    if (isHexQuantity(log.transactionIndex)) {
      const position = `${block}:${Number(log.transactionIndex)}`;
      if (!bindIdentity(transactionPositions, tx, position) || !bindIdentity(transactionHashes, position, tx)) return false;
    }
    if (!isLogIndex(log.logIndex)) return true;
    const index = Number(log.logIndex);
    const id = evmLogKey(tx, index);
    if (!bindIdentity(positions, `${block}:${index}`, id)) return false;
    return rejected ? !byId.has(id) && bindIdentity(rejectedById, id, block) : !rejectedById.has(id);
  }

  function admit<T extends EvmLogLike>(
    logs: T[], request?: { from: number; to: number; queries: readonly { topicHash: string }[]; rpc: boolean },
  ): { logs: T[]; invalid?: undefined } | { invalid: T } {
    const unique: T[] = [];
    for (const log of logs) {
      const block = Number(log.blockNumber);
      const index = Number(log.logIndex);
      if (!hasEvmLogIdentity(log, emitter, request?.rpc ? "rpc" : "explorer")
        || (request && (block < request.from || block > request.to
          || !request.queries.some((query) => query.topicHash === log.topics[0]?.toLowerCase())))) {
        return { invalid: log };
      }
      if (!observe(log, false)) return { invalid: log };
      const id = evmLogKey(log.transactionHash, index);
      const previous = byId.get(id);
      if (previous) {
        if (Number(previous.blockNumber) !== block || previous.data.toLowerCase() !== log.data.toLowerCase()
          || previous.topics.length !== log.topics.length
          || previous.topics.some((topic, i) => topic.toLowerCase() !== log.topics[i]?.toLowerCase())
          || previous.blockHash?.toLowerCase() !== log.blockHash?.toLowerCase()
          || Number(previous.transactionIndex ?? -1) !== Number(log.transactionIndex ?? -1)
          || Number(previous.timeStamp ?? -1) !== Number(log.timeStamp ?? -1)) {
          return { invalid: log };
        }
        continue;
      }
      byId.set(id, log);
      unique.push(log);
    }
    return { logs: unique };
  }
  return { admit, observe };
}
