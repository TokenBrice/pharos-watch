type OrderedEvent = {
  id: string;
  timestamp: number;
  blockNumber?: number;
  block_number?: number;
  chainId?: string;
  chain_id?: string;
  txHash?: string;
  tx_hash?: string;
  transactionIndex?: number | null;
  transaction_index?: number | null;
};

function position(event: OrderedEvent): [number, number] {
  const chain = event.chainId ?? event.chain_id ?? "";
  const tx = event.txHash ?? event.tx_hash ?? "";
  const prefix = `${chain}-${tx}-`;
  if (!tx || !event.id.startsWith(prefix)) return [0, 0];
  const [index, suffix = "0"] = event.id.slice(prefix.length).split("-");
  return [Number(index) || 0, Number(suffix) || 0];
}

function transactionPosition(event: OrderedEvent): number | null {
  return event.transactionIndex ?? event.transaction_index ?? null;
}

function transactionHash(event: OrderedEvent): string {
  return event.txHash ?? event.tx_hash ?? "";
}

/** Distinct transactions need distinct observed block positions before a state fold. */
export function ambiguousTronBlock<T extends OrderedEvent>(group: readonly T[]): boolean {
  if (group.length < 2) return false;
  const positions = new Map<string, number | null>();
  for (const event of group) {
    const hash = transactionHash(event);
    const index = transactionPosition(event);
    if (positions.has(hash) && positions.get(hash) !== index) return true;
    positions.set(hash, index);
  }
  return positions.size > 1 && ([...positions.values()].includes(null) || new Set(positions.values()).size !== positions.size);
}

/** Missing positions sort first for presentation. State folds quarantine
 * ambiguous identity/block groups before interpreting this order. */
export function compareBlacklistEvents(left: OrderedEvent, right: OrderedEvent): number {
  const time = left.timestamp - right.timestamp;
  if (time) return time;
  const block = (left.blockNumber ?? left.block_number ?? 0) - (right.blockNumber ?? right.block_number ?? 0);
  if (block) return block;
  const chain = left.chainId ?? left.chain_id ?? "";
  const chainOrder = chain.localeCompare(right.chainId ?? right.chain_id ?? "");
  if (chainOrder) return chainOrder;
  if (chain === "tron") {
    const txOrder = (transactionPosition(left) ?? -1) - (transactionPosition(right) ?? -1);
    if (txOrder) return txOrder;
    const presentationOrder = transactionHash(left).localeCompare(transactionHash(right));
    if (presentationOrder) return presentationOrder;
  }
  const a = position(left);
  const b = position(right);
  return a[0] - b[0] || a[1] - b[1];
}

export function blacklistEventIdentity(event: Pick<OrderedEvent, "id" | "chainId" | "chain_id" | "txHash" | "tx_hash">): string {
  const chain = event.chainId ?? event.chain_id ?? "";
  const tx = event.txHash ?? event.tx_hash ?? "";
  const prefix = `${chain}-${tx}-`.toLowerCase();
  if (!tx || !event.id.toLowerCase().startsWith(prefix)) return event.id;
  const [index, suffix = "0"] = event.id.slice(prefix.length).split("-");
  if (!/^(0x[0-9a-f]+|[0-9]+)$/i.test(index) || !Number.isSafeInteger(Number(index))
    || !/^[0-9]+$/.test(suffix)) return event.id;
  return `${chain}:${tx.toLowerCase()}:${Number(index).toString(16).padStart(16, "0")}:${Number(suffix)}`;
}

export function blacklistEventIdentitySql(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  const id = `${prefix}id`;
  const chain = `${prefix}chain_id`;
  const tx = `${prefix}tx_hash`;
  const tail = `substr(${id}, length(${chain}) + length(${tx}) + 3)`;
  const index = `CASE WHEN instr(${tail}, '-') > 0 THEN substr(${tail}, 1, instr(${tail}, '-') - 1) ELSE ${tail} END`;
  const numeric = `CASE WHEN lower(substr((${index}), 1, 2)) = '0x' THEN substr('0000000000000000' || lower(substr((${index}), 3)), -16) ELSE printf('%016x', CAST((${index}) AS INTEGER)) END`;
  const suffix = `CASE WHEN instr(${tail}, '-') > 0 THEN CAST(substr(${tail}, instr(${tail}, '-') + 1) AS INTEGER) ELSE 0 END`;
  return `CASE WHEN lower(substr(${id}, 1, length(${chain}) + length(${tx}) + 2)) = ${chain} || '-' || lower(${tx}) || '-' THEN ${chain} || ':' || lower(${tx}) || ':' || (${numeric}) || ':' || (${suffix}) ELSE ${id} END`;
}

export function blacklistCanonicalEventFilterSql(alias = "blacklist_events"): string {
  return `${alias}.suppression_reason IS NULL AND NOT EXISTS (
    SELECT 1 FROM blacklist_events AS peer
    WHERE (${blacklistEventIdentitySql("peer")}) = (${blacklistEventIdentitySql(alias)})
      AND peer.suppression_reason IS NULL AND peer.id < ${alias}.id
  )`;
}

/** Exact size of the canonical set without the per-row peer probe: the filter
 * keeps one row per semantic identity, so the unfiltered total is the number of
 * distinct identities among non-suppressed rows. The ordered identity index
 * groups them in one scan; filtered totals must keep the correlated predicate. */
export function blacklistCanonicalEventCountSql(queryComment?: string): string {
  if (queryComment && !/^[a-z0-9:-]+$/.test(queryComment)) throw new Error(`Invalid query comment: ${queryComment}`);
  const comment = queryComment ? `/* ${queryComment} */ ` : "";
  return `SELECT ${comment}COUNT(*) AS total FROM (
    SELECT 1 FROM blacklist_events INDEXED BY idx_blacklist_semantic_identity
    WHERE suppression_reason IS NULL
    GROUP BY ${blacklistEventIdentitySql()}
  )`;
}

/** SQLite numeric key for EVM and transaction-local Tron order. SQL callers
 * must retain ALL Tron rows: across transactions this is only presentation
 * order, and the shared fold explicitly quarantines ambiguous state. */
export function blacklistEventOrderSql(direction: "ASC" | "DESC"): string {
  const tail = "substr(id, length(chain_id) + length(tx_hash) + 3)";
  const index = `CASE WHEN instr(${tail}, '-') > 0 THEN substr(${tail}, 1, instr(${tail}, '-') - 1) ELSE ${tail} END`;
  const numeric = `CASE WHEN lower(substr((${index}), 1, 2)) = '0x' THEN substr('0000000000000000' || lower(substr((${index}), 3)), -16) ELSE printf('%016x', CAST((${index}) AS INTEGER)) END`;
  const suffix = `CASE WHEN instr(${tail}, '-') > 0 THEN CAST(substr(${tail}, instr(${tail}, '-') + 1) AS INTEGER) ELSE 0 END`;
  return `timestamp ${direction}, block_number ${direction}, ${numeric} ${direction}, ${suffix} ${direction}`;
}
