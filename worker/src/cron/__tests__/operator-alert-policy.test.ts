import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLatestSchemaFixtureTracker } from "@shared/test-utils/latest-schema-sqlite";

const { deliverMock } = vi.hoisted(() => ({
  deliverMock: vi.fn(async () => ({ ok: true as const })),
}));

vi.mock("../cron-sentinel-rules", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cron-sentinel-rules")>()),
  deliverOperatorAlert: deliverMock,
}));

import { getCache, setCache } from "../../lib/db-cache";
import {
  classifyFreshnessConditionTier,
  deliverTieredFindings,
  dispatchOperatorAlertPlan,
  isEntryOnlyWatchCondition,
  OPERATOR_ADMIN_URLS,
  OPERATOR_DIGEST_QUEUE_KEY,
  OPERATOR_P2_QUEUE_KEY,
  OPERATOR_SECTION_GUIDANCE,
  OPERATOR_WATCH_SECTIONS,
  OPERATOR_WATCHES,
  operatorWatchConditionKey,
  operatorWatchIdOfKey,
  operatorWatchSectionOfKey,
  readWriteWatchdogState,
} from "../operator-alert-policy";

const fixtures = createLatestSchemaFixtureTracker();
const CREDS = { botToken: "bot", chatId: "ops" } as const;
const DAYTIME_PARIS_SEC = Date.UTC(2026, 7, 22, 12, 0, 0) / 1000; // 14:00 CEST
const QUIET_PARIS_SEC = Date.UTC(2026, 11, 22, 2, 0, 0) / 1000; // 03:00 CET

beforeEach(() => {
  deliverMock.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  fixtures.closeAll();
  vi.restoreAllMocks();
});

describe("OPERATOR_WATCHES descriptor table", () => {
  it("derives guidance, tier classification, key encoding/decoding, and entry-only semantics from one table", () => {
    expect(OPERATOR_WATCH_SECTIONS).toContain("api-key-expiry");
    for (const section of OPERATOR_WATCH_SECTIONS) {
      expect(OPERATOR_SECTION_GUIDANCE[section]).toEqual({
        area: OPERATOR_WATCHES[section].area,
        title: OPERATOR_WATCHES[section].title,
        publicImpact: OPERATOR_WATCHES[section].publicImpact,
        owner: OPERATOR_WATCHES[section].owner,
        adminUrl: OPERATOR_WATCHES[section].adminUrl,
      });
    }

    expect(operatorWatchConditionKey({ section: "producer", id: "sync-stablecoins" })).toBe("sync-stablecoins");
    expect(operatorWatchSectionOfKey("sync-stablecoins")).toBe("producer");
    expect(operatorWatchIdOfKey("sync-stablecoins", "producer")).toBe("sync-stablecoins");

    expect(operatorWatchConditionKey({ section: "api-key-expiry", id: "145" })).toBe("api-key-expiry:145");
    expect(operatorWatchSectionOfKey("api-key-expiry:145")).toBe("api-key-expiry");
    expect(operatorWatchIdOfKey("api-key-expiry:145", "api-key-expiry")).toBe("145");

    expect(classifyFreshnessConditionTier("supply", "availability")).toBe("P1");
    expect(classifyFreshnessConditionTier("supply", "carry")).toBe("P2");
    expect(classifyFreshnessConditionTier("producer-quality", "yield-supplemental-family-degraded")).toBe("P3");
    expect(classifyFreshnessConditionTier("api-key-expiry", "145")).toBe("P2");

    expect(isEntryOnlyWatchCondition("fx-rates", "fx-regime-shift-confirmed:123")).toBe(true);
    expect(isEntryOnlyWatchCondition("fx-rates", "fx-reference-regression:123")).toBe(true);
    expect(isEntryOnlyWatchCondition("fx-rates", "source-stale")).toBe(false);
  });
});

describe("readWriteWatchdogState", () => {
  it("reads state, skips no-op writes, and persists updates", async () => {
    const { db } = fixtures.open();
    const initial = await readWriteWatchdogState(db, {
      key: "watchdog:test-state:v1",
      parse: (raw) => (raw ? JSON.parse(raw) as { count: number } : { count: 0 }),
    });
    expect(initial.state).toEqual({ count: 0 });
    expect(initial.raw).toBeNull();
    expect(await initial.write({ count: 1 })).toBe(true);
    expect(await initial.write({ count: 1 })).toBe(false);

    const reloaded = await readWriteWatchdogState(db, {
      key: "watchdog:test-state:v1",
      parse: (raw) => (raw ? JSON.parse(raw) as { count: number } : { count: 0 }),
    });
    expect(reloaded.state).toEqual({ count: 1 });
    expect(await reloaded.write({ count: 1 })).toBe(false);
    expect(await reloaded.write({ count: 2 })).toBe(true);
    expect((await getCache(db, "watchdog:test-state:v1"))?.value).toBe('{"count":2}');
  });
});

describe("dispatchOperatorAlertPlan", () => {
  it("routes P3 notices to the daily digest queue and P2 quiet-hours items to the P2 queue", async () => {
    const { db } = fixtures.open();
    const p3 = await dispatchOperatorAlertPlan({
      db,
      nowSec: DAYTIME_PARIS_SEC,
      creds: null,
      item: {
        tier: "P3",
        queueItem: {
          key: "p3:test",
          source: "test",
          area: "Ops",
          headline: "P3 notice",
          details: ["detail"],
          adminUrl: OPERATOR_ADMIN_URLS.triage,
          queuedAtSec: DAYTIME_PARIS_SEC,
        },
      },
    });
    expect(p3).toEqual({ status: "queued-digest", overflow: false });
    expect((await getCache(db, OPERATOR_DIGEST_QUEUE_KEY))?.value).toContain("P3 notice");

    const p2Quiet = await dispatchOperatorAlertPlan({
      db,
      nowSec: QUIET_PARIS_SEC,
      creds: CREDS,
      item: {
        tier: "P2",
        queueItem: {
          key: "p2:quiet",
          source: "test",
          area: "Ops",
          headline: "P2 overnight",
          details: ["detail"],
          adminUrl: OPERATOR_ADMIN_URLS.pipeline,
          queuedAtSec: QUIET_PARIS_SEC,
        },
      },
    });
    expect(p2Quiet).toEqual({ status: "deferred-quiet-hours" });
    expect((await getCache(db, OPERATOR_P2_QUEUE_KEY))?.value).toContain("P2 overnight");
    expect(deliverMock).not.toHaveBeenCalled();
  });

  it("enforces cooldowns, stamps cooldown keys on delivery, and surfaces delivery failures", async () => {
    const { db } = fixtures.open();
    const cooldownKey = "watchdog:p1-cooldown:v1";

    const sent = await dispatchOperatorAlertPlan({
      db,
      nowSec: DAYTIME_PARIS_SEC,
      creds: CREDS,
      item: {
        tier: "P1",
        renderCard: () => "<b>P1 card</b>",
        cooldown: { lastSentAtSec: null, cooldownSec: 1_800, cacheKey: cooldownKey },
      },
    });
    expect(sent).toEqual({ status: "sent" });
    expect((await getCache(db, cooldownKey))?.value).toBe(String(DAYTIME_PARIS_SEC));

    const cooled = await dispatchOperatorAlertPlan({
      db,
      nowSec: DAYTIME_PARIS_SEC + 60,
      creds: CREDS,
      item: {
        tier: "P1",
        renderCard: () => "<b>P1 card</b>",
        cooldown: { lastSentAtSec: DAYTIME_PARIS_SEC, cooldownSec: 1_800, cacheKey: cooldownKey },
      },
    });
    expect(cooled).toEqual({ status: "cooldown" });
    expect(deliverMock).toHaveBeenCalledTimes(1);

    deliverMock.mockResolvedValueOnce({ ok: false, errorClass: "http-500" } as never);
    const failed = await dispatchOperatorAlertPlan({
      db,
      nowSec: DAYTIME_PARIS_SEC + 2_000,
      creds: CREDS,
      item: { tier: "P1", renderCard: () => "<b>P1 card</b>" },
    });
    expect(failed).toEqual({ status: "delivery-failed", errorClass: "http-500" });
  });
});

describe("deliverTieredFindings", () => {
  it("persists P1 acknowledgement before P2 work so a thrown P2 error never re-pages P1", async () => {
    const { db } = fixtures.open();
    const stateKey = "tiered:test:delivered";
    deliverMock
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error("p2 network boom"))
      .mockResolvedValueOnce({ ok: true });

    const runDelivery = async () => {
      const saved = await getCache(db, stateKey);
      const prev = saved ? JSON.parse(saved.value) as { p1: string | null; p2: string | null } : { p1: null, p2: null };
      return deliverTieredFindings({
        db,
        stateKey,
        nowSec: DAYTIME_PARIS_SEC,
        creds: CREDS,
        previous: prev,
        p1: {
          signature: "sig-p1",
          hasFindings: true,
          changed: prev.p1 !== "sig-p1",
          renderCard: () => "<b>P1</b>",
        },
        p2: {
          signature: "sig-p2",
          hasFindings: true,
          changed: prev.p2 !== "sig-p2",
          renderCard: () => "<b>P2</b>",
          queueItem: {
            key: "tiered:p2",
            source: "test",
            area: "Ops",
            headline: "P2",
            details: ["detail"],
            adminUrl: OPERATOR_ADMIN_URLS.pipeline,
            queuedAtSec: DAYTIME_PARIS_SEC,
          },
        },
      });
    };

    await expect(runDelivery()).rejects.toThrow("p2 network boom");
    expect((await getCache(db, stateKey))?.value).toBe(JSON.stringify({ p1: "sig-p1", p2: null }));

    const retry = await runDelivery();
    expect(retry).toMatchObject({
      delivered: true,
      p1Delivered: false,
      p2Delivered: true,
      pending: false,
      reason: null,
      state: { p1: "sig-p1", p2: "sig-p2" },
    });
    expect(deliverMock).toHaveBeenCalledTimes(3);
  });

  it("defers P2 findings during quiet hours and reports queue corruption without committing state", async () => {
    const { db } = fixtures.open();
    const stateKey = "tiered:quiet:delivered";
    await setCache(db, OPERATOR_P2_QUEUE_KEY, "{not-json");

    const invalid = await deliverTieredFindings({
      db,
      stateKey,
      nowSec: QUIET_PARIS_SEC,
      creds: CREDS,
      previous: { p1: "empty", p2: null },
      p1: { signature: "empty", hasFindings: false, changed: false, renderCard: () => "" },
      p2: {
        signature: "sig-p2",
        hasFindings: true,
        changed: true,
        renderCard: () => "<b>P2</b>",
        queueItem: {
          key: "tiered:p2",
          source: "test",
          area: "Ops",
          headline: "P2",
          details: ["detail"],
          adminUrl: OPERATOR_ADMIN_URLS.pipeline,
          queuedAtSec: QUIET_PARIS_SEC,
        },
      },
    });
    expect(invalid).toMatchObject({
      delivered: false,
      p2DeferredQuietHours: false,
      pending: true,
      reason: "operator-alert-queue-invalid",
    });
    expect(await getCache(db, stateKey)).toBeNull();
  });
});
