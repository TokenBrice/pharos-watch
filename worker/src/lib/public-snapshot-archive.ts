import {
  PUBLIC_SNAPSHOT_ARCHIVE_GET_TIMEOUT_MS,
  PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES,
  PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES,
  isValidPublicSnapshotArchiveRow,
  type PublicSnapshotArchiveFailureReason,
  type PublicSnapshotArchiveRow,
} from "@shared/lib/public-snapshot-archive";
import { createTimeoutSignal } from "@shared/lib/timeout-signal";
import { sha256Hex } from "./hash";

export type { PublicSnapshotArchiveRow };

export interface PublicSnapshotArchiveReadSuccess {
  ok: true;
  inflated: Uint8Array;
}

export interface PublicSnapshotArchiveReadFailure {
  ok: false;
  reason: PublicSnapshotArchiveFailureReason;
}

export type PublicSnapshotArchiveReadResult =
  | PublicSnapshotArchiveReadSuccess
  | PublicSnapshotArchiveReadFailure;

export async function inflateGzipBounded(
  compressed: Uint8Array,
  maxInflatedBytes: number = PUBLIC_SNAPSHOT_ARCHIVE_MAX_INFLATED_BYTES,
): Promise<Uint8Array | null> {
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = new Response(Uint8Array.from(compressed)).body!.pipeThrough(new DecompressionStream("gzip"));
  } catch {
    return null;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxInflatedBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released/cancelled by the error path.
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function readAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("public-snapshot-archive-aborted"));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  isAborted: () => boolean,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (isAborted()) throw new Error("public-snapshot-archive-aborted");
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released/cancelled by the error path.
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * One bounded R2 GET + verification for an archive pointer. The caller owns
 * fallback/inline policy; this helper fails closed with a named reason and
 * never buffers past the compressed/inflated ceilings.
 */
export async function readPublicSnapshotArchiveObject(
  bucket: R2Bucket | undefined,
  row: PublicSnapshotArchiveRow,
  signal?: AbortSignal,
  timeoutMs: number = PUBLIC_SNAPSHOT_ARCHIVE_GET_TIMEOUT_MS,
): Promise<PublicSnapshotArchiveReadResult> {
  if (!bucket) return { ok: false, reason: "snapshot-archive-missing" };
  if (!isValidPublicSnapshotArchiveRow(row)) return { ok: false, reason: "snapshot-archive-integrity" };

  const budget = createTimeoutSignal({
    timeoutMs,
    timeoutReason: "snapshot-archive-timeout",
    parentSignal: signal,
  });
  const bodyRef: { stream: ReadableStream<Uint8Array> | null } = { stream: null };
  const isAborted = () => budget.signal.aborted;
  const operation = (async (): Promise<PublicSnapshotArchiveReadResult> => {
    const object = await bucket.get(row.object_key);
    if (!object) return { ok: false, reason: "snapshot-archive-missing" };
    bodyRef.stream = object.body ?? null;
    if (isAborted()) {
      await bodyRef.stream?.cancel().catch(() => undefined);
      throw new Error("snapshot-archive-timeout");
    }
    if (
      (typeof object.size === "number"
        && (object.size !== row.compressed_byte_size
          || object.size > PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES))
    ) {
      await bodyRef.stream?.cancel().catch(() => undefined);
      return { ok: false, reason: "snapshot-archive-integrity" };
    }
    let compressed: Uint8Array | null = null;
    if (object.body) {
      compressed = await readBoundedStream(
        object.body,
        PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES,
        isAborted,
      );
    } else {
      const buffer = await object.arrayBuffer();
      compressed = buffer.byteLength <= PUBLIC_SNAPSHOT_ARCHIVE_MAX_COMPRESSED_BYTES
        ? new Uint8Array(buffer)
        : null;
    }
    if (!compressed || compressed.byteLength !== row.compressed_byte_size) {
      return { ok: false, reason: "snapshot-archive-integrity" };
    }
    if (await sha256Hex(compressed) !== row.compressed_sha256) {
      return { ok: false, reason: "snapshot-archive-integrity" };
    }
    const inflated = await inflateGzipBounded(compressed);
    if (!inflated || inflated.byteLength !== row.byte_size) {
      return { ok: false, reason: "snapshot-archive-integrity" };
    }
    if (await sha256Hex(inflated) !== row.content_hash) {
      return { ok: false, reason: "snapshot-archive-integrity" };
    }
    return { ok: true, inflated };
  })();

  try {
    return await readAbortable(operation, budget.signal);
  } catch {
    await bodyRef.stream?.cancel().catch(() => undefined);
    if (budget.isTimedOut() || signal?.aborted) {
      return { ok: false, reason: "snapshot-archive-timeout" };
    }
    return { ok: false, reason: "snapshot-archive-integrity" };
  } finally {
    budget.dispose();
  }
}
