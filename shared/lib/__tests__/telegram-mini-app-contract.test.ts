import { describe, expect, it } from "vitest";
import { BLACKLIST_TRACKED_STABLECOIN_IDS } from "../blacklist-contract-specs";
import {
  TELEGRAM_MINI_APP_CATALOG,
  computeTelegramMiniAppCatalogVersion,
  type TelegramMiniAppCatalog,
} from "../telegram-mini-app-catalog";
import {
  TELEGRAM_MINI_APP_CATALOG_VERSION,
  TELEGRAM_MINI_APP_CONTRACT_VERSION as CONTRACT_VERSION,
  TelegramMiniAppCatalogSchema,
  TelegramMiniAppContextRequestSchema,
  TelegramMiniAppContextResponseSchema,
  TelegramMiniAppMutableStateSchema,
  TelegramMiniAppMutationRequestSchema,
  TelegramMiniAppOperationSchema as OperationSchema,
  TelegramMiniAppSessionRequestSchema,
  TelegramMiniAppSnapshotSchema,
  createTelegramMiniAppSnapshot,
  telegramMiniAppVersionCompatibility,
  type TelegramMiniAppOperation,
} from "../telegram-mini-app-contract";
import { makeMiniAppState } from "../../test-utils/telegram-mini-app-state";
import {
  TELEGRAM_ALERT_TYPES,
  TELEGRAM_DEWS_BANDS,
  TELEGRAM_SAFETY_MODES,
  TELEGRAM_DEPEG_STEPS,
  TelegramDewsBandSchema,
  TelegramSafetyModeSchema,
  TelegramDepegStepBpsSchema,
  isDepegStepValue,
  isTelegramSafetyMode,
} from "../telegram-alert-vocabulary";
import {
  DEWS_BAND_CODES, DEWS_BAND_CODE_BY_VALUE, isDewsBandCode,
  SAFETY_MODE_CODES, SAFETY_MODE_CODE_BY_VALUE, isSafetyModeCode,
} from "../telegram-alert-families";
import { isDewsAlertBand } from "../classification/risk";

const { catalog: _catalog, ...mutableState } = makeMiniAppState({
  subscriptions: [],
  health: { lastSuccessfulDeliveryAt: null, lastSuccessfulReplyAt: null },
});

const VALID_UNDO_FP = `undo-v1-1800000060-${"a".repeat(64)}`;

const operations: TelegramMiniAppOperation[] = [
  { kind: "apply-bulk-watchlist", addStablecoinIds: ["usdc-circle"], removeStablecoinIds: ["dai-makerdao"], expectedPreferenceGeneration: 4, expectedDirectFingerprint: "direct-v1-12-deadbeef" },
  { kind: "undo-bulk-watchlist", restoreDirectRows: [{ stablecoinId: "dai-makerdao", alertDews: true, alertDepeg: true, alertSafety: false, alertLaunch: false, alertReserve: false, overrideDews: true, overrideDepeg: true, overrideSafety: false, overrideLaunch: false, overrideReserve: false, dewsMinBand: null, safetyMode: null, depegWorseningBpsStep: null }], removeStablecoinIds: ["usdc-circle"], expectedPreferenceGeneration: 5, expectedFingerprint: VALID_UNDO_FP },
  { kind: "recommended-setup", presetId: "usd-top25", alertTypes: ["dews", "depeg"] },
  { kind: "set-global", alertType: "reserve", enabled: true },
  { kind: "set-global-depeg-step", depegStepBps: 500 },
  { kind: "set-quiet-hours", enabled: true, startHourUtc: 22, endHourUtc: 7 },
  { kind: "clear-snooze" },
  { kind: "set-snooze", durationToken: "4h" },
  { kind: "pause" },
  { kind: "set-coin-snooze", stablecoinId: "usdc-circle", durationToken: "clear" },
  { kind: "set-timezone", timezone: "Europe/Paris" },
  { kind: "unsubscribe-all" },
  { kind: "forget-me" },
  { kind: "set-coin", stablecoinId: "usdc-circle", patch: { alertTypes: { dews: true } } },
  { kind: "remove-coin", stablecoinId: "usdc-circle" },
  { kind: "follow-preset", presetId: "usd-top10", alertTypes: { dews: true } },
  { kind: "unfollow-preset", presetId: "usd-top10" },
];

describe("Telegram Mini App shared contract", () => {
  it("preserves the D1 column and callback bit positions, including retired launch", () => {
    expect(TELEGRAM_ALERT_TYPES).toEqual(["dews", "depeg", "safety", "launch", "reserve", "freeze"]);
    expect(TELEGRAM_DEWS_BANDS).toEqual(["ALERT", "WARNING", "DANGER"]);
    expect(TELEGRAM_SAFETY_MODES).toEqual(["all", "downgrade-only", "upgrade-only"]);
    expect(TELEGRAM_DEPEG_STEPS).toEqual([100, 250, 500]);
  });

  it("validates every canonical tuning value and round-trips bijective callback maps", () => {
    for (const [values, schema, codes, inverse, guard] of [
      [TELEGRAM_DEWS_BANDS, TelegramDewsBandSchema, DEWS_BAND_CODES, DEWS_BAND_CODE_BY_VALUE, isDewsBandCode],
      [TELEGRAM_SAFETY_MODES, TelegramSafetyModeSchema, SAFETY_MODE_CODES, SAFETY_MODE_CODE_BY_VALUE, isSafetyModeCode],
    ] as const) {
      expect(new Set(Object.values(codes)).size).toBe(values.length);
      expect(Object.values(codes)).toEqual([...values]);
      for (const value of values) {
        expect(schema.parse(value)).toBe(value);
        const code = (inverse as Record<string, string>)[value];
        expect(guard(code)).toBe(true);
        expect((codes as Record<string, string>)[code]).toBe(value);
      }
      for (const invalid of ["0", "", "constructor", "toString"]) expect(guard(invalid)).toBe(false);
    }
    for (const dewsMinBand of TELEGRAM_DEWS_BANDS) {
      expect(isDewsAlertBand(dewsMinBand)).toBe(true);
      expect(OperationSchema.parse({
        kind: "set-coin", stablecoinId: "usdc-circle", patch: { dewsMinBand },
      })).toMatchObject({ patch: { dewsMinBand } });
    }
    for (const safetyMode of TELEGRAM_SAFETY_MODES) {
      expect(isTelegramSafetyMode(safetyMode)).toBe(true);
      expect(OperationSchema.parse({
        kind: "set-coin", stablecoinId: "usdc-circle", patch: { safetyMode },
      })).toMatchObject({ patch: { safetyMode } });
    }
    for (const depegStepBps of TELEGRAM_DEPEG_STEPS) {
      expect(isDepegStepValue(depegStepBps)).toBe(true);
      expect(TelegramDepegStepBpsSchema.parse(depegStepBps)).toBe(depegStepBps);
      expect(OperationSchema.parse({
        kind: "set-coin", stablecoinId: "usdc-circle", patch: { depegStepBps },
      })).toMatchObject({ patch: { depegStepBps } });
    }
    for (const invalid of [0, 99, null, undefined, "100"]) expect(isDepegStepValue(invalid)).toBe(false);
    for (const invalid of ["off", "", null, undefined]) expect(isTelegramSafetyMode(invalid)).toBe(false);
  });

  it("uses the same operation parser for standalone and mutation-request parsing", () => {
    for (const operation of operations) {
      const direct = OperationSchema.parse(operation);
      const request = TelegramMiniAppMutationRequestSchema.parse({
        initData: "signed",
        contractVersion: CONTRACT_VERSION,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
        operation,
      });
      expect(direct).toEqual(operation);
      expect(request.operation).toEqual(direct);
    }

    expect(
      OperationSchema.safeParse({
        kind: "set-coin",
        stablecoinId: "usdc-circle",
        patch: {},
      }).success,
    ).toBe(false);
  });

  it("rejects a one-sided quiet-hours window that defaults into start === end", () => {
    // An omitted counterpart keeps its default, so these would persist 7-7 and
    // 22-22: enabled quiet hours that never suppress a delivery.
    for (const operation of [
      { kind: "set-quiet-hours", enabled: true, startHourUtc: 7 },
      { kind: "set-quiet-hours", enabled: true, endHourUtc: 22 },
    ]) {
      expect(OperationSchema.safeParse(operation).success).toBe(false);
    }
    expect(OperationSchema.safeParse({ kind: "set-quiet-hours", enabled: true }).success).toBe(true);
    expect(OperationSchema.safeParse({
      kind: "set-quiet-hours", enabled: true, startHourUtc: 22, endHourUtc: 7,
    }).success).toBe(true);
  });

  it("rejects retired recap operations at standalone and signed request boundaries", () => {
    for (const enabled of [true, false]) {
      const operation = { kind: "set-recap", enabled, deliveryHourLocal: 9 };
      expect(OperationSchema.safeParse(operation).success).toBe(false);
      expect(TelegramMiniAppMutationRequestSchema.safeParse({
        initData: "signed",
        contractVersion: CONTRACT_VERSION,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
        operation,
      }).success).toBe(false);
    }
    expect(createTelegramMiniAppSnapshot(mutableState).state.subscriber).not.toHaveProperty("recap");
  });

  it("parses the compact contract snapshot and rejects the retired legacy unversioned response", () => {
    const snapshot = createTelegramMiniAppSnapshot(mutableState, 1_800_000_000);
    const laterSnapshot = createTelegramMiniAppSnapshot(mutableState, 1_800_000_500);
    const legacy = { ...mutableState, catalog: TELEGRAM_MINI_APP_CATALOG };

    expect(CONTRACT_VERSION).toBe("11");
    expect(snapshot.serverNowSec).toBe(1_800_000_000);
    expect(snapshot.stateRevision).toBe(laterSnapshot.stateRevision);
    expect(TelegramMiniAppSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(TelegramMiniAppSnapshotSchema.safeParse(legacy).success).toBe(false);
  });

  it("rejects the retired watchlist token and v10 bulk preview/confirm operations and top-level patch aliases", () => {
    for (const kind of ["export-watchlist", "preview-watchlist-import", "confirm-watchlist-import"]) {
      expect(OperationSchema.safeParse({ kind, token: "pw2.token.digest" }).success).toBe(false);
    }
    for (const retired of [
      { kind: "preview-bulk-watchlist", addStablecoinIds: ["usdc-circle"], removeStablecoinIds: [] },
      {
        kind: "confirm-bulk-watchlist",
        addStablecoinIds: ["usdc-circle"],
        removeStablecoinIds: [],
        expectedPreferenceGeneration: 4,
        previewFingerprint: "preview-v1-12-deadbeef",
      },
      { kind: "set-coin", stablecoinId: "usdc-circle", patch: { reserve: true } },
      { kind: "set-coin", stablecoinId: "usdc-circle", patch: { freeze: true } },
      { kind: "set-coin", stablecoinId: "usdc-circle", patch: { launch: true } },
      { kind: "set-coin", stablecoinId: "usdc-circle", patch: { alertTypes: { reserve: false }, reserve: true } },
    ]) {
      expect(OperationSchema.safeParse(retired).success, JSON.stringify(retired)).toBe(false);
      expect(TelegramMiniAppMutationRequestSchema.safeParse({
        initData: "signed",
        contractVersion: CONTRACT_VERSION,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
        operation: retired,
      }).success).toBe(false);
    }
  });

  it("bounds bulk watchlist selections and requires a server-issued undo state fingerprint", () => {
    const twenty = Array.from({ length: 20 }, (_, index) => `coin-${index}`);
    expect(OperationSchema.safeParse({
      kind: "apply-bulk-watchlist",
      addStablecoinIds: twenty,
      removeStablecoinIds: [],
      expectedPreferenceGeneration: 4,
      expectedDirectFingerprint: "direct-v1-12-deadbeef",
    }).success).toBe(true);
    expect(OperationSchema.safeParse({
      kind: "apply-bulk-watchlist",
      addStablecoinIds: [...twenty, "coin-20"],
      removeStablecoinIds: [],
      expectedPreferenceGeneration: 4,
      expectedDirectFingerprint: "direct-v1-12-deadbeef",
    }).success).toBe(false);
    const snapshotWithUndo = {
      ...createTelegramMiniAppSnapshot(mutableState, 1_800_000_000),
      bulkResult: {
        adds: ["usdc-circle"],
        removes: ["dai-makerdao"],
        unchanged: [],
        sourceImpact: [{ stablecoinId: "dai-makerdao", action: "remove", inheritedSourcesAfter: ["preset"] }],
      },
      undo: {
        expectedPreferenceGeneration: 5,
        expectedFingerprint: VALID_UNDO_FP,
        restoreDirectRows: [],
        removeStablecoinIds: ["usdc-circle"],
      },
    };
    expect(TelegramMiniAppSnapshotSchema.safeParse(snapshotWithUndo).success).toBe(true);
    for (const fingerprint of [undefined, "preview-v1-12-deadbeef", "preview-v1-12-nothex00", `undo-v1-12-${"g".repeat(64)}`]) {
      expect(TelegramMiniAppSnapshotSchema.safeParse({
        ...snapshotWithUndo,
        undo: { ...snapshotWithUndo.undo, expectedFingerprint: fingerprint },
      }).success).toBe(false);
    }
  });

  it("rejects invalid bulk selections at the apply boundary", () => {
    const ids = Array.from({ length: 21 }, (_, index) => `coin-${index}`);
    const base = {
      kind: "apply-bulk-watchlist",
      expectedPreferenceGeneration: 4,
      expectedDirectFingerprint: "direct-v1-12-deadbeef",
    };
    expect(OperationSchema.safeParse({
      ...base, addStablecoinIds: ids.slice(0, 10), removeStablecoinIds: ids.slice(10, 20),
    }).success).toBe(true);
    for (const [addStablecoinIds, removeStablecoinIds] of [
      [ids.slice(0, 11), ids.slice(11)],
      [["a", "a"], []],
      [[], ["a", "a"]],
      [["a"], ["a"]],
      [[], []],
    ]) {
      expect(OperationSchema.safeParse({
        ...base, addStablecoinIds, removeStablecoinIds,
      }).success, JSON.stringify([addStablecoinIds, removeStablecoinIds])).toBe(false);
    }
  });

  it("rejects absent and malformed apply and undo fingerprints", () => {
    for (const [kind, key, malformed] of [
      ["apply-bulk-watchlist", "expectedDirectFingerprint", "direct-v1-12-nothex00"],
      ["undo-bulk-watchlist", "expectedFingerprint", "preview-v1-12-deadbeef"],
      ["undo-bulk-watchlist", "expectedFingerprint", "preview-v1-12-nothex00"],
      ["undo-bulk-watchlist", "expectedFingerprint", `undo-v1-12-${"g".repeat(64)}`],
    ] as const) {
      const operation = operations.find((entry) => entry.kind === kind)!;
      expect(OperationSchema.safeParse(operation).success).toBe(true);
      const missing = { ...operation } as Record<string, unknown>;
      delete missing[key];
      expect(OperationSchema.safeParse(missing).success).toBe(false);
      expect(OperationSchema.safeParse({ ...operation, [key]: malformed }).success).toBe(false);
    }
  });

  it("rejects duplicate, overlapping and oversized undo selections", () => {
    const operation = operations.find((entry) => entry.kind === "undo-bulk-watchlist")!;
    if (operation.kind !== "undo-bulk-watchlist") throw new Error("Missing undo fixture");
    const row = operation.restoreDirectRows[0];
    const restoreDirectRows = Array.from({ length: 10 }, (_, index) => ({ ...row, stablecoinId: `restore-${index}` }));
    const removeStablecoinIds = Array.from({ length: 10 }, (_, index) => `remove-${index}`);
    expect(OperationSchema.safeParse({ ...operation, restoreDirectRows, removeStablecoinIds }).success).toBe(true);
    for (const selection of [
      { restoreDirectRows: [row, row], removeStablecoinIds: [] },
      { restoreDirectRows: [row], removeStablecoinIds: [row.stablecoinId] },
      { restoreDirectRows, removeStablecoinIds: [...removeStablecoinIds, "extra"] },
    ]) {
      expect(OperationSchema.safeParse({ ...operation, ...selection }).success).toBe(false);
    }
  });

  it("parses an optional NAV peg label and rejects a non-string value", () => {
    // The catalog object is `.passthrough()`, so only asserting parse success
    // (or the retained value) would pass without a declared field: a non-string
    // must be the thing that fails.
    const catalog = {
      ...TELEGRAM_MINI_APP_CATALOG,
      searchableCoins: [{
        stablecoinId: "susde-ethena",
        symbol: "sUSDe",
        name: "Ethena Staked USDe",
        peg: "USD",
        pegLabel: "USDe NAV",
      }],
    };
    const parsed = TelegramMiniAppCatalogSchema.safeParse(catalog);
    if (!parsed.success) throw new Error(JSON.stringify(parsed.error.issues));
    expect(parsed.data.searchableCoins[0]?.pegLabel).toBe("USDe NAV");

    expect(TelegramMiniAppCatalogSchema.safeParse({
      ...catalog,
      searchableCoins: [{ ...catalog.searchableCoins[0], pegLabel: 42 }],
    }).success).toBe(false);
  });

  it("rejects unknown preset ids at catalog and mutable-state boundaries", () => {
    expect(TelegramMiniAppCatalogSchema.safeParse({
      ...TELEGRAM_MINI_APP_CATALOG,
      recommendedPresets: [{ id: "unknown-preset", label: "Unknown" }],
    }).success).toBe(false);
    expect(TelegramMiniAppMutableStateSchema.safeParse({
      ...mutableState,
      presets: [{
        id: "unknown-preset",
        label: "Unknown",
        alertTypes: { dews: true, depeg: false, safety: false },
        depegStepBps: null,
      }],
    }).success).toBe(false);
  });

  it("distinguishes rolling-deploy compatibility without accepting partial capabilities", () => {
    expect(telegramMiniAppVersionCompatibility({})).toBe("legacy");
    expect(
      telegramMiniAppVersionCompatibility({
        contractVersion: CONTRACT_VERSION,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      }),
    ).toBe("compatible");
    for (const contractVersion of ["5", "6", "9", "10"]) {
      expect(telegramMiniAppVersionCompatibility({
        contractVersion,
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      })).toBe("contract-version-mismatch");
      expect(telegramMiniAppVersionCompatibility({ contractVersion })).toBe("contract-version-mismatch");
      expect(telegramMiniAppVersionCompatibility({
        contractVersion, catalogVersion: "not-the-current-catalog",
      })).toBe("contract-version-mismatch");
    }
    expect(
      telegramMiniAppVersionCompatibility({
        contractVersion: CONTRACT_VERSION,
      }),
    ).toBe("catalog-version-mismatch");
    expect(
      telegramMiniAppVersionCompatibility({
        contractVersion: "1",
        catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      }),
    ).toBe("contract-version-mismatch");
  });

  it("validates v10 scoped context requests and discriminated R1-R8 provenance envelopes", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `coin-${i}`);
    expect(TelegramMiniAppSessionRequestSchema.safeParse({
      initData: "signed",
      contextRequest: { kind: "coins", stablecoinIds: twenty },
    }).success).toBe(true);
    expect(TelegramMiniAppSessionRequestSchema.safeParse({
      initData: "signed",
      contextRequest: { kind: "presets" },
    }).success).toBe(true);
    for (const invalid of [
      { kind: "coins", stablecoinIds: [] },
      { kind: "coins", stablecoinIds: ["usdc-circle", "usdc-circle"] },
      { kind: "coins", stablecoinIds: [...twenty, "coin-20"] },
    ]) {
      expect(TelegramMiniAppContextRequestSchema.safeParse(invalid).success).toBe(false);
    }

    const okProv = {
      status: "ok", source: "stablecoins-cache", assessedAt: 1_800_000_000, observedAt: 1_800_000_000, generation: "1800000000", budgetSec: 1800,
    } as const;
    const unavailProv = {
      status: "unavailable", source: "safety-score-v9", assessedAt: 1_800_000_000, observedAt: null, generation: null, budgetSec: 3600, reason: "v9-snapshot-unavailable",
    } as const;
    const validCoinsResponse = {
      contractVersion: CONTRACT_VERSION,
      catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      serverNowSec: 1_800_000_000,
      context: {
        kind: "coins" as const,
        activeDepegs: {
          provenance: okProv,
          events: [{
            stablecoinId: "usdc-circle", direction: "below" as const, peakDeviationBps: -150,
            currentDeviationBps: -120, currentDirection: "below" as const, priceUsd: 0.988, pegReference: 1, startedAt: 1_799_999_000,
          }],
        },
        coinSignals: {
          "usdc-circle": {
            price: { provenance: okProv, priceUsd: 0.9998 },
            dews: { provenance: okProv, band: "CALM" as const, score: 12 },
            safety: {
              provenance: unavailProv, ratingStatus: null, grade: null, score: null,
              held: false, partialEvidence: false, methodologyVersion: null, publicationId: null,
            },
            pegStatus: "off-peg" as const,
          },
        },
      },
    };
    expect(TelegramMiniAppContextResponseSchema.safeParse(validCoinsResponse).success).toBe(true);
    expect(OperationSchema.safeParse({
      ...operations.find((entry) => entry.kind === "undo-bulk-watchlist")!,
      expectedFingerprint: `undo-v1-1800000060-${"a".repeat(64)}`,
    }).success).toBe(true);
    // Discriminated provenance rejects `reason` on `ok` and requires `reason` on `stale`/`unavailable`.
    expect(TelegramMiniAppContextResponseSchema.safeParse({
      ...validCoinsResponse,
      context: { ...validCoinsResponse.context, activeDepegs: { provenance: { ...okProv, reason: "should-not-exist" }, events: [] } },
    }).success).toBe(false);
    expect(TelegramMiniAppContextResponseSchema.safeParse({
      ...validCoinsResponse,
      context: { ...validCoinsResponse.context, activeDepegs: { provenance: { status: "stale", source: "stablecoins-cache", assessedAt: 1_800_000_000, observedAt: 1_799_000_000, generation: null, budgetSec: 1200 }, events: [] } },
    }).success).toBe(false);
    expect(TelegramMiniAppContextResponseSchema.safeParse({
      contractVersion: CONTRACT_VERSION,
      catalogVersion: TELEGRAM_MINI_APP_CATALOG_VERSION,
      serverNowSec: 1_800_000_000,
      context: {
        kind: "presets",
        provenance: okProv,
        presets: [{ id: "usd-top25", memberCount: 25, topSymbols: ["USDT", "USDC", "USDS"] }],
      },
    }).success).toBe(true);
  });

  const sampleCatalog: TelegramMiniAppCatalog = {
    recommendedPresets: [
      { id: "usd-top25", label: "USD Top 25", description: "Top 25 USD" },
      { id: "eur-top10", label: "EUR Top 10", description: "Top 10 EUR" },
    ],
    searchableCoins: [
      { stablecoinId: "usdc-circle", symbol: "USDC", name: "USD Coin", peg: "USD", status: "active", rank: 2, variant: false, yieldBearing: false, liveReserves: true, freezeTracked: true },
      { stablecoinId: "susde-ethena", symbol: "sUSDe", name: "Staked USDe", peg: "USD", pegLabel: "USDe NAV", status: "active", rank: 10, variant: true, yieldBearing: true, liveReserves: false, freezeTracked: false },
    ],
  };

  it("computes a rank/copy-invariant catalog-v3 semantic hash and matches blacklist parity", () => {
    expect(TELEGRAM_MINI_APP_CATALOG_VERSION).toMatch(/^catalog-v3-[0-9a-f]{8}$/);
    const baseline = computeTelegramMiniAppCatalogVersion(sampleCatalog);
    expect(baseline).toMatch(/^catalog-v3-[0-9a-f]{8}$/);
    expect(computeTelegramMiniAppCatalogVersion({
      recommendedPresets: [
        { id: "eur-top10", label: "Renamed EUR", description: "Changed copy" },
        { id: "usd-top25", label: "Renamed USD", description: "Changed copy" },
      ],
      searchableCoins: [
        { ...sampleCatalog.searchableCoins[1]!, rank: 99, name: "Changed Name", peg: "EUR", pegLabel: "Changed NAV" },
        { ...sampleCatalog.searchableCoins[0]!, rank: 1, name: "Circle USD", peg: "USD", pegLabel: "USD NAV" },
      ],
    })).toBe(baseline);

    const selectableIds = new Set(TELEGRAM_MINI_APP_CATALOG.searchableCoins.map((c) => c.stablecoinId));
    const trackedInCatalog = TELEGRAM_MINI_APP_CATALOG.searchableCoins.filter((c) => c.freezeTracked).map((c) => c.stablecoinId).sort();
    expect(trackedInCatalog).toEqual([...BLACKLIST_TRACKED_STABLECOIN_IDS].filter((id) => selectableIds.has(id)).sort());
    expect(trackedInCatalog.length).toBeGreaterThan(0);
    expect(TelegramMiniAppCatalogSchema.safeParse({
      ...sampleCatalog,
      searchableCoins: [{ ...sampleCatalog.searchableCoins[0]!, liveReserves: "yes" }],
    }).success).toBe(false);
  });

  it.each<[string, (c: TelegramMiniAppCatalog) => TelegramMiniAppCatalog]>([
    ["stablecoinId", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, stablecoinId: "usdc-alt" }, c.searchableCoins[1]!] })],
    ["symbol", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, symbol: "USDC2" }, c.searchableCoins[1]!] })],
    ["status", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, status: "pre-launch" }, c.searchableCoins[1]!] })],
    ["variant", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, variant: true }, c.searchableCoins[1]!] })],
    ["yieldBearing", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, yieldBearing: true }, c.searchableCoins[1]!] })],
    ["liveReserves", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, liveReserves: false }, c.searchableCoins[1]!] })],
    ["freezeTracked", (c) => ({ ...c, searchableCoins: [{ ...c.searchableCoins[0]!, freezeTracked: false }, c.searchableCoins[1]!] })],
    ["presetId", (c) => ({ ...c, recommendedPresets: [...c.recommendedPresets, { id: "usd-top50", label: "USD Top 50", description: "Top 50" }] })],
  ])("changes catalog-v3 hash when %s changes", (_field, mutate) => {
    expect(computeTelegramMiniAppCatalogVersion(mutate(sampleCatalog))).not.toBe(computeTelegramMiniAppCatalogVersion(sampleCatalog));
  });
});
