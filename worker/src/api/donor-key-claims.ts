import donationsAsset from "@shared/data/funding/donations.json";
import { clientAddressLimiterSubject } from "@shared/lib/client-ip-hash";
import { DONOR_CLAIM_SIWE_DOMAIN, buildDonorClaimSiweMessage } from "@shared/lib/donor-key-claim";
import {
  creditDonorKey,
  donorKeyCreditId,
  resolveDonorKeyCreditIds,
  isEligibleDonor,
  summarizeDonorKeyEligibility,
  type DonorKeyCredit,
  type DonorKeyEligibilitySummary,
} from "@shared/lib/funding/donor-eligibility";
import { TransferDonationsFileSchema } from "@shared/lib/funding/schema";
import type { DonationsFile } from "@shared/lib/funding/schema";
import {
  DONOR_API_KEY_MIN_USD,
  DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
  DONOR_KEY_CLAIM_MAX_AGE_SEC,
} from "@shared/lib/ops-limits";
import {
  API_ACCESS_TELEGRAM_HANDLE,
  API_ACCESS_TELEGRAM_URL,
  API_ACCESS_X_HANDLE,
  DONOR_KEY_CLAIMS_OPEN,
} from "@shared/lib/public-api-contract";
import { DonorKeyClaimRequestSchema, type DonorKeyClaimFailureReason, type DonorKeyClaimResponse } from "@pharos/contracts/api-keys";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { verifyMessage } from "viem/utils";
import { buildTrustedApiKeyInsertStatement } from "../lib/api-key-admin";
import {
  buildApiKeyMaterial,
  clearApiKeyCache,
  getNowSec,
  maskApiKeyToken,
  recordApiKeyAudit,
  requireApiKeyPepper,
} from "../lib/api-key-core";
import { parseRequestJsonWithSchema } from "../lib/api-json-body";
import { jsonResponse } from "../lib/api-response";
import { logWorkerEvent } from "../lib/structured-log";
import { isSafetyScoreV9SnapshotFresh } from "../lib/safety-score-v9/consumer-freshness";
import { loadActiveSafetyScoreIndex } from "../lib/safety-score-index";

const ROUTE = "donor-key-claims";
const CLAIM_BODY_MAX_BYTES = 4096;
const RATE_LIMIT_RETRY_AFTER_SEC = 60;

const SIWE_INVALID_MESSAGE = "Claim message or signature is invalid";
const UNAVAILABLE_MESSAGE = "Supporter key claims are temporarily unavailable";
const INELIGIBLE_MESSAGE =
  `This wallet needs at least $${DONOR_API_KEY_MIN_USD} in stablecoin donations in the public ledger whose current Safety Score is in the A or B grade band. `
  + "The donor list is updated every Sunday; see https://pharos.watch/funding/";
const PRIVATE_CONTACT = `message @${API_ACCESS_TELEGRAM_HANDLE} on Telegram (${API_ACCESS_TELEGRAM_URL}) or @${API_ACCESS_X_HANDLE} on X`;
const ALREADY_CLAIMED_MESSAGE =
  "This wallet already claimed its supporter key and no newly listed donation extends it. "
  + `A donation extends an expiring key once the Sunday update lists it; to rotate a lost key ${PRIVATE_CONTACT}`;
const REVOKED_MESSAGE = `The supporter key for this wallet was revoked; ${PRIVATE_CONTACT}`;

let donationsLedgerState:
  | { ok: true; value: DonationsFile }
  | { ok: false; error: unknown }
  | undefined;

function getDonationsLedger(): DonationsFile {
  if (!donationsLedgerState) {
    const parsed = TransferDonationsFileSchema.safeParse(donationsAsset);
    donationsLedgerState = parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, error: parsed.error };
  }
  if (!donationsLedgerState.ok) throw donationsLedgerState.error;
  return donationsLedgerState.value;
}

interface DonorClaimDeps {
  rateLimiter: RateLimit | undefined;
  pepper: string | undefined;
}

interface DonorClaimRow {
  key_prefix: string;
  claimed_at: number;
  key_id: number | null;
  is_active: number | null;
  tier: string | null;
  expires_at: number | null;
  rate_limit_per_minute: number | null;
}

/** Outcome codes only: the message, the signature, and the address are never logged. */
function claimOutcome(outcome: string, status: number, level: "warn" | "error" | "info" = "warn"): void {
  logWorkerEvent({
    scope: "api",
    level,
    event: "donor_key_claim_outcome",
    route: ROUTE,
    status,
    message: outcome,
  });
}

function claimError(status: number, message: string, reason: DonorKeyClaimFailureReason, retryAfterSec?: number): Response {
  claimOutcome(reason, status);
  return jsonResponse({ error: message, reason }, {
    status,
    noStore: true,
    ...(retryAfterSec == null ? {} : { headers: { "Retry-After": String(retryAfterSec) } }),
  });
}

async function selectDonorClaim(db: D1Database, address: string): Promise<DonorClaimRow | null> {
  return db
    .prepare(
      `SELECT c.key_prefix, c.claimed_at, k.id AS key_id, k.is_active, k.tier, k.expires_at, k.rate_limit_per_minute
       FROM api_key_donor_claims c
       LEFT JOIN api_keys k ON k.key_prefix = c.key_prefix
       WHERE c.address = ?`,
    )
    .bind(address)
    .first<DonorClaimRow>();
}

/** A claim row is terminal in every shape: never auto-heal, an operator cleans up. */
function existingClaimResponse(row: DonorClaimRow): Response {
  if (row.is_active === 0) {
    return claimError(403, REVOKED_MESSAGE, "claim_revoked");
  }
  return claimError(409, ALREADY_CLAIMED_MESSAGE, row.is_active == null ? "claim_orphaned" : "claim_exists");
}

const SIWE_NONCE_PATTERN = /^[A-Za-z0-9]{8,}$/;

/**
 * The only acceptable message is the one our page builds: rebuild it from the
 * parsed fields and require byte equality, so version, statement, URI, chain,
 * expiration, and trailing text are all pinned by one comparison. Freshness
 * and not-before are checked against Worker time on top of that.
 */
function isValidClaimMessage(message: string, parsed: ReturnType<typeof parseSiweMessage>, nowSec: number): boolean {
  const { address, issuedAt, nonce } = parsed;
  if (!address || !issuedAt || !nonce) return false;
  // viem yields an Invalid Date (truthy, NaN time) for unparseable timestamps.
  if (Number.isNaN(issuedAt.getTime())) return false;
  if (!SIWE_NONCE_PATTERN.test(nonce)) return false;
  if (Math.abs(nowSec - Math.floor(issuedAt.getTime() / 1000)) > DONOR_KEY_CLAIM_MAX_AGE_SEC) return false;
  if (message !== buildDonorClaimSiweMessage({ address, nonce, issuedAt })) return false;
  return validateSiweMessage({
    message: parsed,
    domain: DONOR_CLAIM_SIWE_DOMAIN,
    time: new Date(nowSec * 1000),
  });
}

/**
 * Credits each newly counted donation once; OR IGNORE lets a reissued wallet's
 * retained credits stand. The fence requires the key row to currently hold
 * `guard.expiresAt`: on issuance that is the just-inserted key; on extension
 * it is the expiry the batch's compare-and-set has just set, so credits land
 * only when this request's extension actually won.
 */
function creditInserts(
  db: D1Database,
  address: string,
  donations: DonorKeyCredit["newlyCounted"],
  nowSec: number,
  guard: { keyPrefix: string; expiresAt: number | null },
): D1PreparedStatement[] {
  return donations.flatMap((donation) => {
    const args = [address, donation.chain, donation.tx_hash.toLowerCase()];
    const fence = [nowSec, guard.keyPrefix, guard.expiresAt];
    const statements: D1PreparedStatement[] = [];
    if (donation.transfer_discriminator !== undefined) {
      statements.push(db.prepare(
        `INSERT OR IGNORE INTO api_key_donor_transfer_credits (address, chain, tx_hash, transfer_discriminator, credited_at)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM api_keys WHERE key_prefix = ? AND is_active = 1 AND expires_at IS ?)`,
      ).bind(...args, donation.transfer_discriminator, ...fence));
    }
    if (donation.transfer_discriminator === undefined || donation.legacy_credit) {
      statements.push(db.prepare(
        `INSERT OR IGNORE INTO api_key_donor_credits (address, chain, tx_hash, credited_at)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM api_keys WHERE key_prefix = ? AND is_active = 1 AND expires_at IS ?)`,
      ).bind(...args, ...fence));
    }
    return statements;
  });
}

/**
 * A re-signed claim on an expiring key: credit counted donations not yet
 * credited, from the later of now and the current expiry, so a live key grows
 * and a lapsed one restarts at this signature. The token is never re-sent; the
 * compare-and-set loses cleanly to a concurrent extension, rotation or tier change.
 */
async function extendDonorClaim(
  db: D1Database,
  address: string,
  existing: DonorClaimRow & { expires_at: number },
  summary: DonorKeyEligibilitySummary,
  nowSec: number,
): Promise<Response> {
  let creditedIds: Set<string>;
  try {
    const credited = await db
      .prepare(`SELECT chain, tx_hash, NULL AS transfer_discriminator FROM api_key_donor_credits WHERE address = ?1
        UNION ALL SELECT chain, tx_hash, transfer_discriminator FROM api_key_donor_transfer_credits WHERE address = ?1`)
      .bind(address)
      .all<{ chain: string; tx_hash: string; transfer_discriminator: string | null }>();
    creditedIds = resolveDonorKeyCreditIds(summary.rows.map(({ donation }) => donation),
      credited.results.map((row) => ({ ...row, transfer_discriminator: row.transfer_discriminator ?? undefined })));
  } catch {
    return claimError(503, UNAVAILABLE_MESSAGE, "issue_failed");
  }
  const credit = creditDonorKey(summary.rows, creditedIds, Math.max(nowSec, existing.expires_at), true);
  if (credit.newlyCounted.length === 0) {
    const pendingGrade = summary.rows.some((row) => row.status === "grade-unavailable"
      && !creditedIds.has(donorKeyCreditId(row.donation.chain, row.donation.tx_hash, row.donation.transfer_discriminator)));
    if (pendingGrade) {
      return claimError(503, UNAVAILABLE_MESSAGE, "grade_unavailable", RATE_LIMIT_RETRY_AFTER_SEC);
    }
    return claimError(409, ALREADY_CLAIMED_MESSAGE, "claim_exists");
  }

  let updated: D1Result[];
  try {
    // The compare-and-set runs first and the credit inserts are fenced on the
    // expiry it sets, so a losing extension records no credits: donations stay
    // available to the claim that actually extends the key.
    updated = await db.batch([
      db
        .prepare("UPDATE api_keys SET expires_at = ?, updated_at = ? WHERE key_prefix = ? AND is_active = 1 AND tier = 'donor' AND expires_at = ?")
        .bind(credit.expiresAt, nowSec, existing.key_prefix, existing.expires_at),
      ...creditInserts(db, address, credit.newlyCounted, nowSec, { keyPrefix: existing.key_prefix, expiresAt: credit.expiresAt }),
    ]);
  } catch {
    return claimError(503, UNAVAILABLE_MESSAGE, "issue_failed");
  }
  if ((updated[0]?.meta?.changes ?? 0) === 0) {
    return claimError(409, ALREADY_CLAIMED_MESSAGE, "claim_exists");
  }
  clearApiKeyCache(existing.key_prefix);

  if (existing.key_id != null) {
    // Best effort, as on issuance: the new expiry is already live.
    await recordApiKeyAudit(db, existing.key_id, "updated", { expiresAt: credit.expiresAt }, nowSec, "donor-claim").catch(
      (error: unknown) => {
        logWorkerEvent({
          scope: "api",
          level: "error",
          event: "donor_key_claim_audit_failed",
          route: ROUTE,
          message: "audit_write_failed",
          error,
        });
      },
    );
  }

  claimOutcome("extended", 200, "info");
  const response: DonorKeyClaimResponse = {
    status: "extended",
    key: {
      keyPrefix: existing.key_prefix,
      maskedToken: maskApiKeyToken(existing.key_prefix),
      tier: "donor",
      rateLimitPerMinute: existing.rate_limit_per_minute ?? DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
      expiresAt: credit.expiresAt,
    },
  };
  return jsonResponse(response, { status: 200, noStore: true });
}

export async function handleDonorKeyClaim(
  db: D1Database,
  request: Request,
  deps: DonorClaimDeps,
  nowSec = getNowSec(),
): Promise<Response> {
  if (!DONOR_KEY_CLAIMS_OPEN) {
    return claimError(403, "Supporter key claims are paused", "claims_closed");
  }

  if (!deps.rateLimiter) {
    return claimError(503, UNAVAILABLE_MESSAGE, "rate_limiter_missing");
  }
  let limited: { success: boolean };
  try {
    limited = await deps.rateLimiter.limit({ key: clientAddressLimiterSubject(request.headers.get("CF-Connecting-IP")) ?? "unknown" });
  } catch {
    return claimError(503, UNAVAILABLE_MESSAGE, "rate_limit_unavailable");
  }
  if (!limited.success) {
    return claimError(
      429,
      `Too many supporter key claims from this address; retry in ${RATE_LIMIT_RETRY_AFTER_SEC} seconds.`,
      "rate_limited",
      RATE_LIMIT_RETRY_AFTER_SEC,
    );
  }
  let donationsLedger: DonationsFile;
  try {
    donationsLedger = getDonationsLedger();
  } catch {
    return claimError(503, UNAVAILABLE_MESSAGE, "donations_ledger_invalid");
  }


  const body = await parseRequestJsonWithSchema(request, DonorKeyClaimRequestSchema, {
    maxBytes: CLAIM_BODY_MAX_BYTES,
    responseOptions: { noStore: true },
  });
  if (body instanceof Response) {
    const payload = await body.json() as { error: string };
    return claimError(body.status, payload.error, "body_invalid");
  }

  const parsedMessage = parseSiweMessage(body.message);
  if (!parsedMessage.address || !isValidClaimMessage(body.message, parsedMessage, nowSec)) {
    return claimError(400, SIWE_INVALID_MESSAGE, "siwe_invalid");
  }

  const signatureValid = await verifyMessage({
    address: parsedMessage.address,
    message: body.message,
    signature: body.signature as `0x${string}`,
  }).catch(() => false);
  if (!signatureValid) {
    return claimError(400, SIWE_INVALID_MESSAGE, "signature_invalid");
  }

  const address = parsedMessage.address.toLowerCase();
  const existing = await selectDonorClaim(db, address);
  // Revoked, orphaned, no-expiry and non-donor-tier keys are terminal; only an active expiring donor key can be extended.
  const renewable = existing?.is_active === 1 && existing.tier === "donor" && existing.expires_at != null
    ? { ...existing, expires_at: existing.expires_at }
    : null;
  if (existing && !renewable) {
    return existingClaimResponse(existing);
  }

  const activeScores = await loadActiveSafetyScoreIndex(db);
  if (activeScores.kind !== "v9" || !isSafetyScoreV9SnapshotFresh(activeScores.snapshot, nowSec)) {
    return claimError(503, UNAVAILABLE_MESSAGE, "safety_scores_unavailable");
  }
  const grades = new Map(activeScores.snapshot.cards.flatMap((card) =>
    card.ratingStatus === "pipeline-gap" || card.grade === null ? [] : [[card.id, card.grade] as const],
  ));
  const summary = summarizeDonorKeyEligibility(address, donationsLedger.donations, grades);
  if (renewable) {
    return extendDonorClaim(db, address, renewable, summary, nowSec);
  }
  const totals = new Map([[address, summary.qualifyingUsd]]);
  if (!isEligibleDonor(address, totals, DONOR_API_KEY_MIN_USD)) {
    let potentiallyQualifyingUsd = summary.qualifyingUsd;
    for (const row of summary.rows) {
      if (row.status === "grade-unavailable") potentiallyQualifyingUsd += row.donation.usd_at_receipt;
    }
    totals.set(address, potentiallyQualifyingUsd);
    if (isEligibleDonor(address, totals, DONOR_API_KEY_MIN_USD)) {
      return claimError(503, UNAVAILABLE_MESSAGE, "grade_unavailable", RATE_LIMIT_RETRY_AFTER_SEC);
    }
    claimOutcome("ineligible", 403);
    return jsonResponse(
      {
        error: INELIGIBLE_MESSAGE,
        reason: "ineligible" satisfies DonorKeyClaimFailureReason,
        ledgerUpdatedAt: donationsLedger.last_updated_at,
        qualifyingUsd: summary.qualifyingUsd,
        countedAssets: summary.countedAssets,
      },
      { status: 403, noStore: true },
    );
  }

  const pepper = requireApiKeyPepper(deps.pepper);
  if (pepper instanceof Response) {
    return claimError(503, UNAVAILABLE_MESSAGE, "pepper_missing");
  }

  const credit = creditDonorKey(summary.rows, new Set(), nowSec);
  const expiresAt = credit.expiresAt;
  const material = await buildApiKeyMaterial(pepper);
  const claimInsert = db
    .prepare("INSERT INTO api_key_donor_claims (address, key_prefix, claimed_at) VALUES (?, ?, ?)")
    .bind(address, material.keyPrefix, nowSec);
  const keyInsert = buildTrustedApiKeyInsertStatement(
    db,
    material,
    {
      // Full address so the admin list is searchable by it (48 chars, under the 80 cap).
      name: `donor ${address}`,
      ownerEmail: null,
      tier: "donor",
      plan: null,
      rateLimitPerMinute: DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
      // Donor-tier default quota; no per-key override on issuance.
      monthlyRequestQuota: null,
      expiresAt,
    },
    nowSec,
  );

  try {
    // Atomic: a concurrent first claim loses on the address primary key and
    // rolls the key insert back with it, so no orphan key can be issued.
    await db.batch([
      claimInsert,
      keyInsert,
      ...creditInserts(db, address, credit.newlyCounted, nowSec, { keyPrefix: material.keyPrefix, expiresAt }),
    ]);
  } catch {
    const raced = await selectDonorClaim(db, address).catch(() => null);
    if (raced) {
      return existingClaimResponse(raced);
    }
    return claimError(503, UNAVAILABLE_MESSAGE, "issue_failed");
  }

  clearApiKeyCache(material.keyPrefix);
  // The key is live once the batch committed: nothing after this point may
  // fail the claim, or the one-time token would be lost while the row stands.
  const issued = await db
    .prepare("SELECT id FROM api_keys WHERE key_prefix = ?")
    .bind(material.keyPrefix)
    .first<{ id: number }>()
    .catch((error: unknown) => {
      logWorkerEvent({
        scope: "api",
        level: "error",
        event: "donor_key_claim_audit_failed",
        route: ROUTE,
        message: "issued_id_lookup_failed",
        error,
      });
      return null;
    });

  if (issued) {
    // Best effort: the key is already live, an unwritten audit row never fails the claim.
    await recordApiKeyAudit(db, issued.id, "created", { tier: "donor" }, nowSec, "donor-claim").catch(
      (error: unknown) => {
        logWorkerEvent({
          scope: "api",
          level: "error",
          event: "donor_key_claim_audit_failed",
          route: ROUTE,
          message: "audit_write_failed",
          error,
        });
      },
    );
  }

  claimOutcome("issued", 201, "info");
  const response: DonorKeyClaimResponse = {
    status: "issued",
    key: {
      keyPrefix: material.keyPrefix,
      maskedToken: maskApiKeyToken(material.keyPrefix),
      tier: "donor",
      rateLimitPerMinute: DONOR_API_KEY_RATE_LIMIT_PER_MINUTE,
      expiresAt,
    },
    token: material.token,
  };
  return jsonResponse(response, { status: 201, noStore: true });
}
