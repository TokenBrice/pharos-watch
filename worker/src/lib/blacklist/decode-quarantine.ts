import { recordLogDecodeFailure } from "../log-decode-quarantine";

export type BlacklistDecodeFailureReason = "invalid-log-identity" | "invalid-address" | "invalid-direction-bool" | "invalid-address-array" | "invalid-event-amount";

export class BlacklistDecodeError extends Error {
  constructor(readonly reason: BlacklistDecodeFailureReason) {
    super(reason);
    this.name = "BlacklistDecodeError";
  }
}

export async function quarantineBlacklistDecodeFailure(
  db: D1Database,
  configKey: string,
  identity: string,
  reason: BlacklistDecodeFailureReason,
  evidence: unknown,
  observation: number,
  windowWaitLimitMs?: number,
): Promise<boolean> {
  try {
    // Without a valid log identity, distinguish different malformed payloads
    // rather than letting one quarantine admission consume another source row.
    const evidenceId = reason === "invalid-log-identity" || identity.length > 512
      ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(evidence)))),
        (byte) => byte.toString(16).padStart(2, "0")).join("")
      : identity;
    const key = `blacklist:decode-retry:${configKey}:${evidenceId}`;
    const receipt = await recordLogDecodeFailure(db, key, evidence, observation, {
      updatedAt: Math.floor(Date.now() / 1000),
      retry: { waitOutResourceWindow: true, windowWaitLimitMs },
      reason: () => reason,
    });
    return receipt.quarantined;
  } catch {
    // A failed durable write is not permission to consume the malformed log.
    return false;
  }
}
