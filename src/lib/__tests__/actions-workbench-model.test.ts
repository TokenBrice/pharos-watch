import { createHash } from "node:crypto";
import { describe, expect, it, afterEach, vi } from "vitest";
import type { StatusPageAction } from "@shared/lib/api-endpoints";
import {
  buildActionReadiness,
  extractStructuredActionOutcome,
  getSafeActionFollowUpHref,
  reconcileActionActivity,
  type AdminActionAuditEntry,
  type SessionActionExecutionLike,
} from "@/lib/actions-workbench-model";
import type { ActionReadinessCheck } from "@/lib/status/admin-ops-insights";
import { AdminActionAuditLogResponseSchema } from "@shared/types/admin-action-audit";
import type { ApiKeyAuditEntry } from "@pharos/contracts/api-keys";
import {
  buildOperationalActivityView,
  sanitizeOperationalDetail,
} from "@/lib/operational-history-model";
import { API_KEY_TIER_VALUES, type ApiKeySummary } from "@pharos/contracts/api-keys";
import {
  buildApiKeyInventorySummary,
  buildApiKeyInventoryView,
  buildCreateApiKeyPayload,
  buildEditableKeyState,
  buildUpdateApiKeyPayload,
  DEFAULT_CREATE_KEY_STATE,
  type ApiKeyInventoryQuery,
} from "../api-key-admin-view-model";
import { makeLargeApiKeyInventory } from "@/test-utils/api-key-fixtures";
import { STATUS_FIXTURE_NOW_SECONDS } from "@/test-utils/status-fixtures";
import { AdminMutationError, adminMutation } from "@/lib/admin-access";
import { RequestFailure } from "@/lib/request";
import { mockFetch } from "@shared/test-utils/mock-fetch";

function action(overrides: Partial<StatusPageAction> = {}): StatusPageAction {
  return {
    label: "Backfill Supply",
    path: "/api/remediate-blacklist-amount-gaps",
    confirm: "Run it?",
    destructive: false,
    method: "POST",
    acceptsStablecoinFilter: true,
    group: "recovery",
    kind: "backfill",
    risk: "moderate",
    scope: {
      type: "asset-or-batch",
      assetIdentifier: "stablecoin-id",
      assetLabel: "Stablecoin ID",
      assetPlaceholder: "e.g. usdc-circle",
      batchLabel: "Bounded registry batch",
      queryParam: "stablecoin",
    },
    dryRun: { supported: false, default: false, liveSupported: true },
    expectedDuration: "Several minutes",
    preconditions: ["Inspect the missing range."],
    blockedBy: ["D1 is unavailable."],
    resultMode: "continuation",
    ...overrides,
  };
}

const auditEntry: AdminActionAuditEntry = {
  id: 7,
  at: 100,
  actor: "operator@example.com",
  action: "remediate-blacklist-amount-gaps",
  target: "usdc-circle",
  result: "ok",
  httpStatus: 200,
  details: null,
};

function sessionExecution(overrides: Partial<SessionActionExecutionLike> = {}): SessionActionExecutionLike {
  const intentId = overrides.intentId ?? "intent-1";
  return {
    action: action(),
    intentId,
    idempotencyKeyHash: createHash("sha256").update(intentId).digest("hex"),
    scopeLabel: "USD Coin (usdc-circle)",
    status: "succeeded",
    requestInFlight: false,
    ok: true,
    createdAt: 99_000,
    startedAt: 100_000,
    completedAt: 100_000,
    httpStatus: 200,
    ...overrides,
  };
}

function canonicalAudit(intentId = "intent-1", overrides: Partial<AdminActionAuditEntry> = {}): AdminActionAuditEntry {
  return {
    ...auditEntry,
    details: {
      path: "/api/remediate-blacklist-amount-gaps",
      idempotencyKeyHash: createHash("sha256").update(intentId).digest("hex"),
      mode: "live",
    },
    ...overrides,
  };
}

describe("actions workbench model", () => {
  it("admits audit entries with nullable fields and rejects unknown result values", () => {
    const response = { entries: [auditEntry, { ...auditEntry, result: "error", target: null, httpStatus: null, details: { reason: "failed" } }] };
    expect(AdminActionAuditLogResponseSchema.parse(response)).toEqual(response);
    expect(AdminActionAuditLogResponseSchema.safeParse({ entries: [{ ...auditEntry, result: "pending" }] }).success).toBe(false);
  });

  it("preserves canonical unknown outcomes from persisted audit details", () => {
    const activities = reconcileActionActivity(
      [action()],
      [],
      [
        {
          ...auditEntry,
          result: "error",
          details: { status: "unknown", outcome: "unknown", executionCertainty: "unknown" },
        },
      ],
    );

    expect(activities[0]?.status).toBe("unknown");
  });

  it("reconciles exact shared identity despite different labels, mode text and clocks", () => {
    const session = sessionExecution({ scopeLabel: "USD Coin (usdc-circle) (dry run)", completedAt: 120_000 });
    const persisted = canonicalAudit("intent-1", {
      details: { path: action().path, idempotencyKeyHash: session.idempotencyKeyHash, mode: "dry-run", outcome: "queued" },
      httpStatus: 202,
    });
    const activities = reconcileActionActivity([action()], [session], [persisted]);

    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      id: "persisted:7", actor: "operator@example.com", target: "usdc-circle",
      at: 100_000, status: "queued", httpStatus: 202, source: "persisted",
      session: { scopeLabel: session.scopeLabel, completedAt: 120_000 },
    });
  });

  it.each(["succeeded", "failed"] as const)(
    "retains authoritative persisted %s and local unknown/in-flight context for one identity",
    (outcome) => {
      const session = sessionExecution({ status: "unknown", requestInFlight: true });
      const persisted = canonicalAudit("intent-1", {
        result: outcome === "failed" ? "error" : "ok",
        details: { path: action().path, idempotencyKeyHash: session.idempotencyKeyHash, outcome },
      });
      const activities = reconcileActionActivity([action()], [session], [persisted]);
      expect(activities).toHaveLength(1);
      expect(activities[0]).toMatchObject({
        status: outcome === "failed" ? "error" : "succeeded", actor: "operator@example.com",
        source: "persisted", session: { status: "unknown", requestInFlight: true },
      });
    },
  );

  it("keeps same-second distinct intents and actors separate regardless of dry-run/live labels", () => {
    const session = sessionExecution({ intentId: "dry-run-intent", scopeLabel: "usdc-circle" });
    const persisted = canonicalAudit("live-intent", { actor: "another@example.com" });
    const activities = reconcileActionActivity([action()], [session], [persisted]);
    expect(activities).toHaveLength(2);
    expect(activities.map(({ source, actor }) => [source, actor])).toEqual([
      ["session", null], ["persisted", "another@example.com"],
    ]);
  });

  it("does not match the same hash across different exact action paths", () => {
    const otherAction = action({ path: "/api/another-action" });
    const activities = reconcileActionActivity(
      [action(), otherAction], [sessionExecution({ action: otherAction })], [canonicalAudit()],
    );
    expect(activities).toHaveLength(2);
    expect(activities.map(({ actionPath }) => actionPath)).toEqual([otherAction.path, action().path]);
  });

  it("retains historical identity-absent provenance even at the same target and time", () => {
    const activities = reconcileActionActivity(
      [action()], [sessionExecution({ scopeLabel: "usdc-circle" })], [auditEntry],
    );
    expect(activities).toHaveLength(2);
    expect(activities.map(({ source, session }) => [source, session?.status ?? null])).toEqual([
      ["session", "succeeded"], ["persisted", null],
    ]);
  });

  it("counts repeated canonical evidence once without admitting ready session intents", () => {
    const persisted = canonicalAudit();
    expect(reconcileActionActivity(
      [action()], [sessionExecution({ status: "ready" })], [persisted, persisted],
    )).toMatchObject([{ id: "persisted:7", source: "persisted", session: null }]);
  });

  it("blocks stale or unhealthy evidence only for live writes and exposes no override", () => {
    const checks: ActionReadinessCheck[] = [
      { id: "fresh-status-view", label: "Dashboard data", state: "watch", detail: "Refresh first." },
      { id: "public-health", label: "Public health", state: "blocked", detail: "Health is stale." },
      { id: "d1-writes", label: "D1 write path", state: "blocked", detail: "D1 is unhealthy." },
    ];
    const dryRunAction = action({
      dryRun: { supported: true, default: true, liveSupported: true, queryParam: "dryRun" },
    });
    expect(buildActionReadiness(dryRunAction, checks, "live")).toMatchObject({
      blocked: true,
      overrideAvailable: false,
    });
    expect(buildActionReadiness(dryRunAction, checks, "dry-run")).toMatchObject({
      blocked: false,
      overrideAvailable: false,
    });
  });

  it("extracts status, job, queue, continuation, and follow-up from structured results", () => {
    expect(
      extractStructuredActionOutcome(
        { status: "queued", jobId: "job-42", queueId: "queue-a", nextCursor: "cursor-9", followUpUrl: "/admin/crons" },
        "queued",
      ),
    ).toEqual({
      headline: "Action queued",
      fields: [
        { label: "Status", value: "queued" },
        { label: "Job", value: "job-42" },
        { label: "Queue", value: "queue-a" },
        { label: "Continuation", value: "cursor-9" },
      ],
      followUp: "/admin/crons",
    });
  });

  it.each([null, undefined, "response", 0, false])(
    "keeps certainty-based headlines for a non-record body %s",
    (body) => {
      expect(extractStructuredActionOutcome(body, "unknown")).toEqual({
        headline: "Outcome needs reconciliation", fields: [], followUp: null,
      });
      expect(extractStructuredActionOutcome(body, "failed").headline).toBe("Action failed");
      expect(extractStructuredActionOutcome(body, "succeeded").headline).toBe("Action completed");
    },
  );

  it("does not let structured response status override unknown or failed certainty", () => {
    expect(extractStructuredActionOutcome({ status: "completed" }, "unknown").headline)
      .toBe("Outcome needs reconciliation");
    expect(extractStructuredActionOutcome({ status: "completed" }, "failed").headline).toBe("Action failed");
  });

  it("allows only single-slash internal or explicit HTTP(S) follow-up links", () => {
    expect(getSafeActionFollowUpHref("/admin/crons")).toBe("/admin/crons");
    expect(getSafeActionFollowUpHref("https://ops.example.com/jobs/42")).toBe("https://ops.example.com/jobs/42");
    expect(getSafeActionFollowUpHref("//evil.example/jobs/42")).toBeNull();
    expect(getSafeActionFollowUpHref("/\\evil.example/jobs/42")).toBeNull();
    expect(getSafeActionFollowUpHref("javascript:alert(1)")).toBeNull();
  });
});

const adminLifecycle: AdminActionAuditEntry = {
  id: 1,
  at: 1_000,
  actor: "operator@example.invalid",
  action: "api_key_rotate",
  target: "API key 7",
  result: "ok",
  httpStatus: 200,
  details: { apiKeyId: 7, path: "/api/api-keys/7/rotate", token: "ph_live_secret_value" },
};

const credentialLifecycle: ApiKeyAuditEntry = {
  id: 11,
  apiKeyId: 7,
  action: "rotated",
  actor: "admin",
  detail: { name: "Partner reader", secret: "never-render" },
  createdAt: 1_003,
};

describe("operational history model", () => {
  it("orders both source records newest-first without inferring a shared credential event", () => {
    const laterAction: AdminActionAuditEntry = {
      ...adminLifecycle,
      id: 2,
      at: 2_000,
      action: "trigger_digest",
      target: "all recipients",
      details: { status: "queued" },
    };
    const view = buildOperationalActivityView([adminLifecycle, laterAction], [credentialLifecycle]);

    expect(view.rawEntryCount).toBe(3);
    expect(view.entries).toHaveLength(3);
    expect(view.entries.map((entry) => entry.id)).toEqual([
      "admin-action:2",
      "credential-audit:11",
      "admin-action:1",
    ]);
    expect(view.entries[1]).toMatchObject({
      sources: ["credential-audit"],
      target: "Partner reader (API key 7)",
      outcome: "recorded",
      detail: { name: "Partner reader", secret: "[redacted]" },
    });
    expect(view.entries[2]).toMatchObject({
      sources: ["admin-action"],
      outcome: "ok",
      detail: { apiKeyId: 7, path: "/api/api-keys/7/rotate", token: "[redacted]" },
    });
  });

  it.each([false, true])("keeps a failed retry apart from the successful receipt (reversed=%s)", (reversed) => {
    const failed: AdminActionAuditEntry = {
      ...adminLifecycle, id: 2, at: 1_004, result: "error", httpStatus: 400,
      details: { apiKeyId: 7, status: "failed" },
    };
    const attempts = [adminLifecycle, failed];
    const view = buildOperationalActivityView(reversed ? attempts.reverse() : attempts, [
      { ...credentialLifecycle, createdAt: 1_000 },
    ]);
    expect(view.entries.map(({ id, outcome, sources }) => ({ id, outcome, sources }))).toEqual([
      { id: "admin-action:2", outcome: "error", sources: ["admin-action"] },
      { id: "admin-action:1", outcome: "ok", sources: ["admin-action"] },
      { id: "credential-audit:11", outcome: "recorded", sources: ["credential-audit"] },
    ]);
  });

  it.each([false, true])("retains ambiguous nearby successes regardless of enumeration (reversed=%s)", (reversed) => {
    const attempts = [adminLifecycle, { ...adminLifecycle, id: 2, at: 1_001 }];
    const receipts = [credentialLifecycle, { ...credentialLifecycle, id: 12, createdAt: 1_004 }];
    const view = buildOperationalActivityView(
      reversed ? attempts.reverse() : attempts,
      reversed ? receipts.reverse() : receipts,
    );
    expect(view.entries.map((entry) => entry.id)).toEqual([
      "credential-audit:12", "credential-audit:11", "admin-action:2", "admin-action:1",
    ]);
    expect(view.entries.map((entry) => entry.outcome)).toEqual(["recorded", "recorded", "ok", "ok"]);
  });

  it.each([
    { status: "unknown", executionCertainty: "unknown" },
    { status: "failed", reason: "post_write_readback_failed" },
  ])("does not correlate unknown or post-write errors with durable mutation evidence: %j", (details) => {
    const view = buildOperationalActivityView(
      [{ ...adminLifecycle, result: "error", httpStatus: 503, details }],
      [{ ...credentialLifecycle, createdAt: adminLifecycle.at }],
    );
    expect(view.entries).toHaveLength(2);
    expect(view.entries[0]).toMatchObject({
      id: "admin-action:1", outcome: details.status === "unknown" ? "unknown" : "error", httpStatus: 503,
    });
    expect(view.entries[1]).toMatchObject({
      id: "credential-audit:11", outcome: "recorded", httpStatus: null,
    });
  });

  it("keeps even an exact-time single pair separate without shared durable identity", () => {
    const view = buildOperationalActivityView([adminLifecycle], [
      { ...credentialLifecycle, actor: adminLifecycle.actor, createdAt: adminLifecycle.at },
    ]);
    expect(view.entries.map((entry) => entry.sources)).toEqual([["admin-action"], ["credential-audit"]]);
  });

  it("redacts normalized keys and array strings through both public adapters", () => {
    const detail = { "Access_Token": "plain-secret", "api_key_id": 7, values: ["ph_live_hidden", "/api/status"] };
    const view = buildOperationalActivityView(
      [{ ...adminLifecycle, details: detail }],
      [{ ...credentialLifecycle, detail }],
    );
    const safe = { "Access_Token": "[redacted]", "api_key_id": 7, values: ["[redacted]", "/api/status"] };
    expect(view.entries.map((entry) => entry.detail)).toEqual([safe, safe]);
  });

  it("preserves canonical unknown outcomes instead of flattening them to errors", () => {
    const view = buildOperationalActivityView(
      [
        {
          ...adminLifecycle,
          result: "error",
          details: { status: "unknown", executionCertainty: "unknown" },
        },
      ],
      [],
    );

    expect(view.entries[0]?.outcome).toBe("unknown");
  });

  it("redacts credential-bearing keys and token-like strings while preserving safe structure", () => {
    expect(
      sanitizeOperationalDetail({
        apiKeyId: 7,
        token: "plain-secret",
        nested: { authorization: "Bearer abcdefghijklmnop", route: "/api/status" },
        message: "ph_live_abcdefghijklmnop_secret",
        embedded: "token=plain-value",
        header: "Authorization:Bearer embedded-value",
        note: "prefix ph_test_abcdefghijklmnop suffix",
      }),
    ).toEqual({
      apiKeyId: 7,
      token: "[redacted]",
      nested: { authorization: "[redacted]", route: "/api/status" },
      message: "[redacted]",
      embedded: "[redacted]",
      header: "[redacted]",
      note: "[redacted]",
    });
  });
});

const NOW_SECONDS = STATUS_FIXTURE_NOW_SECONDS;
const DAY_SECONDS = 86_400;

/** Pinned module defaults — the constants themselves are module-private. */
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
/** Larger than the 75-key fixture, so a query annotated with it returns every match. */
const UNPAGED = MAX_PAGE_SIZE;

function makeReviewInventory(): ApiKeySummary[] {
  return makeLargeApiKeyInventory().keys.map((key, index) => {
    switch (index) {
      case 0:
        return {
          ...key,
          name: "Fixture expired key",
          ownerEmail: null,
          isActive: true,
          expiresAt: NOW_SECONDS - 3_600,
          lastUsedAt: null,
        };
      case 1:
        return {
          ...key,
          name: "Fixture expiring key",
          isActive: true,
          expiresAt: NOW_SECONDS + DAY_SECONDS,
        };
      case 2:
        return {
          ...key,
          name: "Fixture inactive key",
          isActive: false,
          expiresAt: NOW_SECONDS + 30 * DAY_SECONDS,
        };
      case 3:
        return {
          ...key,
          name: "Fixture non-expiring key",
          isActive: true,
          expiresAt: null,
        };
      case 4:
        return {
          ...key,
          name: "Fixture routine active key",
          isActive: true,
          expiresAt: NOW_SECONDS + 30 * DAY_SECONDS,
        };
      case 11:
        return {
          ...key,
          keyPrefix: "fx_BEACON",
          maskedToken: "fx_BEACON...MASKED",
          name: "Fixture Search Beacon",
          ownerEmail: "Beacon.Owner@Example.Invalid",
          tier: "Priority",
          trafficClass: "external",
          lastUsedRoute: "/api/Fixture-Beacon/Latest",
        };
      default:
        return key;
    }
  });
}

/** Every id the model surfaces for `query`, in model order. */
function inventoryIds(keys: readonly ApiKeySummary[], query: ApiKeyInventoryQuery = {}): number[] {
  return buildApiKeyInventoryView(keys, NOW_SECONDS, { pageSize: UNPAGED, ...query }).keys.map((key) => key.id);
}

describe("API key editor tier projection", () => {
  it.each(API_KEY_TIER_VALUES)("preserves %s through an unrelated rename and save", (tier) => {
    const key = { ...makeReviewInventory()[0]!, tier, expiresAt: null };
    const draft = buildEditableKeyState(key);
    expect(draft.tier).toBe(tier);
    expect(buildUpdateApiKeyPayload({ ...draft, name: "Renamed key" })).toEqual({
      name: "Renamed key",
      ownerEmail: key.ownerEmail,
      tier,
      plan: null,
      rateLimitPerMinute: key.rateLimitPerMinute,
      monthlyRequestQuota: key.monthlyRequestQuota,
      expiresAt: null,
    });
  });

  it("falls back only for an unknown historical tier and allows intentional tier changes", () => {
    const key = { ...makeReviewInventory()[0]!, tier: "legacy-partner", expiresAt: null };
    const draft = buildEditableKeyState(key);
    expect(draft.tier).toBe("standard");
    expect(buildUpdateApiKeyPayload(draft).tier).toBe("standard");
    expect(buildUpdateApiKeyPayload({ ...draft, tier: "donor" }).tier).toBe("donor");
    expect(buildUpdateApiKeyPayload({
      ...buildEditableKeyState({ ...key, tier: "donor" }),
      tier: "standard",
    }).tier).toBe("standard");
  });

  it("round-trips the monthly quota and treats an empty input as the tier default", () => {
    const key = { ...makeReviewInventory()[0]!, monthlyRequestQuota: 500_000, expiresAt: null };
    const draft = buildEditableKeyState(key);
    expect(draft.monthlyRequestQuota).toBe("500000");
    expect(buildUpdateApiKeyPayload(draft).monthlyRequestQuota).toBe(500_000);
    expect(buildUpdateApiKeyPayload({ ...draft, monthlyRequestQuota: " " }).monthlyRequestQuota).toBeNull();
    expect(() => buildUpdateApiKeyPayload({ ...draft, monthlyRequestQuota: "0" })).toThrow(/Monthly request quota/);
    expect(() => buildUpdateApiKeyPayload({ ...draft, monthlyRequestQuota: "100000001" })).toThrow(/Monthly request quota/);
  });

  it("round-trips standard plans, clears plan on non-standard tiers, and filters unset standard keys", () => {
    expect(buildCreateApiKeyPayload({ ...DEFAULT_CREATE_KEY_STATE, name: "New partner" }).plan).toBe("free_partner");
    expect(buildCreateApiKeyPayload({ ...DEFAULT_CREATE_KEY_STATE, name: "Donor", tier: "donor", plan: "commercial" }).plan).toBeNull();

    const commercial = { ...makeReviewInventory()[1]!, tier: "standard", plan: "commercial" as const, expiresAt: null };
    const unsetStandard = { ...makeReviewInventory()[2]!, tier: "standard", plan: null, expiresAt: null };
    const donor = { ...makeReviewInventory()[3]!, tier: "donor", plan: null, expiresAt: null };
    expect(buildEditableKeyState(commercial).plan).toBe("commercial");
    expect(buildUpdateApiKeyPayload(buildEditableKeyState(commercial)).plan).toBe("commercial");
    expect(buildUpdateApiKeyPayload({ ...buildEditableKeyState(commercial), tier: "donor" }).plan).toBeNull();

    const sample = [commercial, unsetStandard, donor];
    expect(inventoryIds(sample, { status: "all", plan: "__unset__" })).toEqual([unsetStandard.id]);
    expect(inventoryIds(sample, { status: "all", plan: "commercial" })).toEqual([commercial.id]);
    expect(inventoryIds(sample, { status: "all", search: "plan unset" })).toEqual([unsetStandard.id]);
  });
});

describe("API key inventory workbench model", () => {
  it("applies inclusive expiry windows and includes non-expiring exceptions only when requested", () => {
    const keys = makeReviewInventory();
    const expiresAt = NOW_SECONDS + DAY_SECONDS;
    const nonExpiringIds = keys.filter((key) => key.expiresAt == null).map((key) => key.id);
    const exactWindow = inventoryIds(keys, {
      status: "all",
      expiryWindow: { expiresFrom: expiresAt, expiresThrough: expiresAt },
    });
    const nextWeek = inventoryIds(keys, {
      status: "all",
      expiryWindow: { expiresFrom: NOW_SECONDS, expiresThrough: NOW_SECONDS + 7 * DAY_SECONDS },
    });
    const nextWeekWithExceptions = inventoryIds(keys, {
      status: "all",
      expiryWindow: {
        expiresFrom: NOW_SECONDS,
        expiresThrough: NOW_SECONDS + 7 * DAY_SECONDS,
        includeNonExpiring: true,
      },
    });

    expect(exactWindow).toEqual([2]);
    expect(nextWeek.some((id) => nonExpiringIds.includes(id))).toBe(false);
    expect(nextWeekWithExceptions.filter((id) => nonExpiringIds.includes(id)).sort((a, b) => a - b)).toEqual(
      [...nonExpiringIds].sort((a, b) => a - b),
    );
  });

  it("bounds page size and corrects fractional, invalid, empty, and out-of-range pages", () => {
    const keys = makeReviewInventory();
    const paged = (query: ApiKeyInventoryQuery) => buildApiKeyInventoryView(keys, NOW_SECONDS, { status: "all", ...query });

    expect(paged({ page: 999, pageSize: 20 })).toMatchObject({
      page: 4,
      pageSize: 20,
      totalItems: 75,
      totalPages: 4,
      firstItemNumber: 61,
      lastItemNumber: 75,
      pageWasCorrected: true,
      pageSizeWasCorrected: false,
    });
    expect(paged({ page: 2.9, pageSize: 10.9 })).toMatchObject({
      page: 2,
      pageSize: 10,
      firstItemNumber: 11,
      lastItemNumber: 20,
      pageWasCorrected: true,
      pageSizeWasCorrected: true,
    });
    expect(paged({ page: 0, pageSize: 0 })).toMatchObject({
      page: 1,
      pageSize: 1,
      pageWasCorrected: true,
      pageSizeWasCorrected: true,
    });
    expect(paged({ page: Number.NaN, pageSize: Number.POSITIVE_INFINITY })).toMatchObject({
      page: 1,
      pageSize: DEFAULT_PAGE_SIZE,
      pageWasCorrected: true,
      pageSizeWasCorrected: true,
    });
    expect(buildApiKeyInventoryView([], NOW_SECONDS, { status: "all", page: 99, pageSize: 500 })).toMatchObject({
      keys: [],
      page: 1,
      pageSize: MAX_PAGE_SIZE,
      totalItems: 0,
      totalPages: 1,
      firstItemNumber: 0,
      lastItemNumber: 0,
      pageWasCorrected: true,
      pageSizeWasCorrected: true,
    });
  });
});

describe("buildApiKeyInventorySummary", () => {
  it("labels the expired tile by expiry date instead of a rotation instruction", () => {
    const tiles = buildApiKeyInventorySummary(makeLargeApiKeyInventory().keys, NOW_SECONDS);

    expect(tiles.find((tile) => tile.label === "Expired")).toMatchObject({ detail: "past their expiry date" });
  });
});

describe("adminMutation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("returns idempotency and execution metadata from response headers", async () => {
    mockFetch([{
      match: "/api/admin/trigger-digest",
      body: { accepted: true },
      status: 202,
      headers: {
        "Idempotency-Key": "intent-123",
        "X-Idempotent-Replay": "true",
        "X-Execution-Certainty": "accepted",
        Warning: "199 - queued for background execution",
      },
    }], { requireMatch: true });

    const result = await adminMutation("/api/trigger-digest", {
      idempotencyKey: "intent-123",
    });

    expect(result).toMatchObject({
      status: 202,
      idempotencyKey: "intent-123",
      idempotentReplay: true,
      executionCertainty: "accepted",
      warning: "199 - queued for background execution",
    });
  });

  it("preserves raw response and replay metadata on HTTP failures", async () => {
    mockFetch([{
      match: "/api/admin/remediate-blacklist-amount-gaps",
      body: { error: "execution_unknown", message: "Reconcile downstream state." },
      status: 503,
      headers: {
        "Idempotency-Key": "intent-unknown",
        "X-Idempotent-Replay": "false",
      },
    }], { requireMatch: true });

    const error = await adminMutation("/api/remediate-blacklist-amount-gaps", {
      idempotencyKey: "intent-unknown",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdminMutationError);
    expect((error as AdminMutationError).result).toMatchObject({
      status: 503,
      idempotencyKey: "intent-unknown",
      idempotentReplay: false,
      formattedBody: expect.stringContaining("execution_unknown"),
    });
  });

  it("sends the admin marker, caller idempotency key, and a serialized JSON body", async () => {
    const fetchSpy = mockFetch([{
      match: "/api/admin/trigger-digest",
      // Routing itself requires the outgoing safety headers to be present.
      matchHeaders: { "X-Pharos-Admin": "1", "Idempotency-Key": "intent-42" },
      body: { accepted: true },
      status: 202,
    }], { requireMatch: true });

    const result = await adminMutation("/api/trigger-digest", {
      idempotencyKey: "intent-42",
      body: { target: "usdc-circle", days: 90 },
    });

    expect(result.status).toBe(202);
    const [request] = fetchSpy.getHistory();
    expect(request.method).toBe("POST");
    expect(request.headers["content-type"]).toBe("application/json");
    expect(request.body).toBe(JSON.stringify({ target: "usdc-circle", days: 90 }));
  });

  it("keeps the raw non-JSON body on an HTTP error result", async () => {
    mockFetch([{
      match: "/api/admin/reload-config",
      body: "upstream exploded",
      status: 500,
      headers: { "Content-Type": "text/plain" },
    }], { requireMatch: true });

    const error = await adminMutation("/api/reload-config")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdminMutationError);
    expect((error as AdminMutationError).message).toBe("500: upstream exploded");
    expect((error as AdminMutationError).result).toMatchObject({
      status: 500,
      data: "upstream exploded",
      formattedBody: "upstream exploded",
    });
  });

  it("rejects an aborted pending mutation without reporting acceptance", async () => {
    mockFetch([{
      match: "/api/admin/trigger-digest",
      respond: () => ({ stall: true }),
    }], { requireMatch: true });
    const controller = new AbortController();

    const pending = adminMutation("/api/trigger-digest", { signal: controller.signal });
    controller.abort();
    const error = await pending.catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RequestFailure);
    expect((error as RequestFailure).kind).toBe("aborted");
  });
});
