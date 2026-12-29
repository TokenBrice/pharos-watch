import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DepegLedgerProofSchema } from "../../shared/types/depeg-event-projection";
import { z } from "zod";

const DepegLedgerCaptureSchema = z.object({
  schemaVersion: z.literal(1),
  shardSource: z.literal("fetched-ledger").optional(),
  captureId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  observationStartedAtISO: z.string().datetime(),
  observedAtISO: z.string().datetime(),
  sourceUrl: z.string().url(),
  methodologyVersionLabel: z.string().min(1),
  eventCount: z.number().int().nonnegative(),
  ledgerProof: DepegLedgerProofSchema.optional(),
  apiTotal: z.number().int().nonnegative().nullable(),
});

export type DepegLedgerCapture = z.infer<typeof DepegLedgerCaptureSchema>;

export const DEPEG_LEDGER_CAPTURE_RELATIVE_PATH = "metadata/capture.json";

export function serializeDepegJsonArray(items: readonly unknown[]): string {
  if (items.length === 0) return "[]\n";
  return `[\n${items.map((item) => JSON.stringify(item)).join(",\n")}\n]\n`;
}

export function depegLedgerCaptureId(dataDir: string): string {
  return readVerifiedDepegShardBytes(dataDir).captureId;
}

function readVerifiedDepegShardBytes(dataDir: string): { captureId: string; shardBytes: Map<string, Buffer> } {
  const hash = createHash("sha256");
  const shardBytes = new Map<string, Buffer>();
  for (const name of readdirSync(dataDir).filter((name) => /^\d{4}\.json$/.test(name)).sort()) {
    const bytes = readFileSync(join(dataDir, name));
    shardBytes.set(name, bytes);
    hash.update(name);
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return { captureId: `sha256:${hash.digest("hex")}`, shardBytes };
}

export function readDepegLedgerCaptureWithShards(dataDir: string): {
  capture: DepegLedgerCapture;
  shardBytes: Map<string, Buffer>;
} {
  const capture = DepegLedgerCaptureSchema.parse(JSON.parse(readFileSync(join(dataDir, DEPEG_LEDGER_CAPTURE_RELATIVE_PATH), "utf8")));
  const { captureId, shardBytes } = readVerifiedDepegShardBytes(dataDir);
  if (capture.captureId !== captureId) {
    throw new Error("Depeg event shards do not match their capture identity; sync the full ledger before generating datasets");
  }
  if (capture.observationStartedAtISO > capture.observedAtISO) {
    throw new Error("Depeg ledger capture observation interval is reversed");
  }
  return { capture, shardBytes };
}

export function readDepegLedgerCapture(dataDir: string): DepegLedgerCapture {
  return readDepegLedgerCaptureWithShards(dataDir).capture;
}
