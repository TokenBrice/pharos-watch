import type {
  TelegramDeliveryInput,
  TelegramJobRow,
} from "./jobs";

export interface TelegramJobPageContext<P> {
  db: D1Database;
  job: TelegramJobRow;
  payload: P;
  cursor: string | null;
  nowSec: number;
  /** Max chats to build in this page. */
  limit: number;
  signal?: AbortSignal;
}

export interface TelegramJobPage {
  deliveries: TelegramDeliveryInput[];
  /** Opaque resume point; null when fan-out is complete (job becomes `ready`). */
  nextCursor: string | null;
}

/**
 * Per-kind behavior. `buildPage` is required for jobs enqueued without direct
 * deliveries; it must be deterministic per cursor (rows insert with INSERT OR
 * IGNORE) and throw to fail closed.
 */
export interface TelegramJobKindHandler<P = unknown, K extends TelegramJobRow["kind"] = TelegramJobRow["kind"]> {
  kind: K;
  buildPage?: (ctx: TelegramJobPageContext<P>) => Promise<TelegramJobPage>;
}
