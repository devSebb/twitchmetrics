// The pure logic of workers/audit-session-replays.ts lives beside this test in
// core, so CI runs it (workers/ has no Vitest of its own).
import { describe, expect, it } from "vitest";
import {
  buildPlan,
  buildSummary,
  classifyReplay,
  verifySource,
  type AuditSource,
  type ReplayClassification,
  type SourceFacts,
  type SourceSighting,
  type StoredReplayRow,
} from "./session-replay-audit";

// All identities, hashes and figures are synthetic.
const BEGINS = Date.parse("2030-01-02T10:00:00.000Z");
const ENDS = BEGINS + 313 * 60_000;
const HASH = "a".repeat(64);
const MD5 = "0123456789abcdef".repeat(2);

const BEFORE = {
  airtimeMinutes: 313,
  minutesWatched: "7353817",
  averageViewers: 23494.62,
  averageViewersGlobal: 23000.5,
  peakViewers: 40000,
  peakViewersAtMs: BEGINS + 60 * 60_000,
};
const AFTER = {
  ...BEFORE,
  airtimeMinutes: 311,
  minutesWatched: "7018776",
  averageViewers: 22496.08,
};

function stored(overrides: Partial<StoredReplayRow> = {}): StoredReplayRow {
  return {
    ...BEFORE,
    id: "fact-1",
    sourceObjectId: "source-1",
    creatorProfileId: null,
    platformUserId: "user-1",
    platformVideoId: "video-1",
    partitionDate: "2030-01-02",
    beginsMs: BEGINS,
    endsMs: ENDS,
    aggregation: "basic",
    rowHash: HASH,
    updatedAt: "2030-01-05T00:00:00.000Z",
    hasSightingsByDay: false,
    ...overrides,
  };
}

function source(overrides: Partial<SourceSighting> = {}): SourceSighting {
  return {
    ...AFTER,
    platformUserId: "user-1",
    platformVideoId: "video-1",
    beginsMs: BEGINS,
    endsMs: ENDS,
    aggregation: "basic",
    rowHash: HASH,
    ...overrides,
  };
}

function summaryOf(holdReasons: string[], results: ReplayClassification[]) {
  return buildSummary({
    date: "2030-01-02",
    holdReasons,
    source: null,
    results,
    planPath: "plan.json",
  });
}

describe("classifyReplay", () => {
  it("returns the exact stored and exported figures when the hash is retained", () => {
    expect(classifyReplay(stored(), [source()])).toStrictEqual({
      status: "ready",
      before: BEFORE,
      after: AFTER,
    });
  });

  it("takes the correction from the source instead of a fixed offset", () => {
    const other = { airtimeMinutes: 310, minutesWatched: "5000001" };

    expect(classifyReplay(stored(), [source(other)])).toMatchObject({
      status: "ready",
      after: other,
    });
  });

  it("reports a row that already matches the source as unchanged", () => {
    // Exported airtime equals the span, so the row still has the signature.
    expect(classifyReplay(stored(), [source(BEFORE)])).toStrictEqual({
      status: "unchanged",
    });
  });

  it.each<[string, Partial<StoredReplayRow>]>([
    ["airtime is not the span", { airtimeMinutes: 311 }],
    ["watch time is not average x span", { minutesWatched: "7018776" }],
    ["the row is a multi-day merge", { hasSightingsByDay: true }],
    ["there is no video id", { platformVideoId: "" }],
    ["the bounds are empty", { endsMs: BEGINS }],
  ])("excludes a non-replay: %s", (_case, overrides) => {
    expect(classifyReplay(stored(overrides), [source()])).toStrictEqual({
      status: "excluded",
      reason: "not-replay-signature",
    });
  });

  it.each([
    ["identical", [source(), source()]],
    ["conflicting", [source(), source({ rowHash: "b".repeat(64) })]],
    ["one valid, one invalid", [source(), source({ averageViewers: NaN })]],
  ])("holds duplicate source rows as ambiguous: %s", (_case, rows) => {
    expect(classifyReplay(stored(), rows)).toStrictEqual({
      status: "ambiguous",
      reason: "multiple-source-rows",
    });
  });

  it("ignores source rows of other streams", () => {
    const rows = [
      source({ platformUserId: "user-2" }),
      source(),
      source({ platformVideoId: "video-2" }),
    ];

    expect(classifyReplay(stored(), rows).status).toBe("ready");
    expect(classifyReplay(stored(), [rows[0]!, rows[2]!])).toStrictEqual({
      status: "unverified",
      reason: "no-source-row",
    });
  });

  it.each<[string, Partial<SourceSighting>, string]>([
    ["a category row", { aggregation: "category" }, "not-basic"],
    ["an earlier begin", { beginsMs: BEGINS - 1000 }, "span-mismatch"],
    ["a later end", { endsMs: ENDS + 1000 }, "span-mismatch"],
    ["another hash", { rowHash: "b".repeat(64) }, "rowhash-mismatch"],
    ["a lower peak", { peakViewers: 39999 }, "unrelated-higher-peak"],
    ["a higher peak", { peakViewers: 40001 }, "peak-below-source"],
    ["far under the span", { airtimeMinutes: 281 }, "duration-gap"],
    ["over the span", { airtimeMinutes: 315 }, "airtime-exceeds-span"],
  ])("holds when the source is %s", (_case, overrides, reason) => {
    expect(classifyReplay(stored(), [source(overrides)])).toStrictEqual({
      status: "unverified",
      reason,
    });
  });

  it.each([309, 313])("accepts source airtime at the limit: %d", (minutes) => {
    const rows = [source({ airtimeMinutes: minutes })];

    expect(classifyReplay(stored(), rows).status).toBe("ready");
  });

  it("holds 290 against a 313-minute span as a duration gap, not coverage", () => {
    expect(
      classifyReplay(stored(), [source({ airtimeMinutes: 290 })]),
    ).toStrictEqual({ status: "unverified", reason: "duration-gap" });
  });

  it.each([309, 311])(
    "restores the file's own airtime %d, never the span",
    (minutes) => {
      const result = classifyReplay(stored(), [
        source({ airtimeMinutes: minutes }),
      ]);

      expect(result).toMatchObject({
        status: "ready",
        before: { airtimeMinutes: 313 },
        after: { airtimeMinutes: minutes },
      });
    },
  );

  it("holds an airtime above the unrounded elapsed span", () => {
    const endsMs = BEGINS + 312.5 * 60_000;
    const rows = [source({ endsMs, airtimeMinutes: 313 })];

    expect(classifyReplay(stored({ endsMs }), rows)).toStrictEqual({
      status: "unverified",
      reason: "airtime-exceeds-span",
    });
  });

  it("holds a short source under 95% of its span inside the gap", () => {
    const endsMs = BEGINS + 60 * 60_000;
    const row = stored({
      endsMs,
      airtimeMinutes: 60,
      minutesWatched: "1409677",
    });

    expect(
      classifyReplay(row, [source({ endsMs, airtimeMinutes: 56 })]),
    ).toStrictEqual({ status: "unverified", reason: "partial-source-airtime" });
    expect(
      classifyReplay(row, [source({ endsMs, airtimeMinutes: 57 })]).status,
    ).toBe("ready");
  });

  it.each<[string, number]>([
    ["ends at its begin", BEGINS],
    ["ends before its begin", BEGINS - 60_000],
    ["is under half a minute", BEGINS + 20_000],
  ])("holds a source span that %s", (_case, endsMs) => {
    expect(classifyReplay(stored(), [source({ endsMs })])).toStrictEqual({
      status: "unverified",
      reason: "invalid-source-span",
    });
  });

  it.each<[string, Partial<SourceSighting>]>([
    ["peak time", { peakViewersAtMs: BEFORE.peakViewersAtMs + 2 * 60_000 }],
    ["average", { averageViewers: 22000 }],
    ["global average", { averageViewersGlobal: 1 }],
    ["missing global average", { averageViewersGlobal: null }],
  ])("reports a row that differs only in its %s as unchanged", (_c, diff) => {
    expect(
      classifyReplay(stored(), [source({ ...BEFORE, ...diff })]),
    ).toStrictEqual({ status: "unchanged" });
  });

  it.each([NaN, Infinity, -Infinity])(
    "rejects a lossy before-value %s",
    (value) => {
      const row = stored({ averageViewersGlobal: value });
      const result = classifyReplay(row, [
        source({ averageViewersGlobal: null }),
      ]);
      expect(result.status).toBe("excluded");
    },
  );

  it("keeps the stored global average when the source has none", () => {
    const rows = [source({ averageViewersGlobal: null })];

    expect(classifyReplay(stored(), rows)).toMatchObject({
      status: "ready",
      after: { averageViewersGlobal: BEFORE.averageViewersGlobal },
    });
  });

  it("fills a missing stored global average from the source", () => {
    const row = stored({ averageViewersGlobal: null });

    expect(classifyReplay(row, [source()])).toMatchObject({
      status: "ready",
      before: { averageViewersGlobal: null },
      after: { averageViewersGlobal: AFTER.averageViewersGlobal },
    });
  });

  it("holds conflicting global averages", () => {
    const rows = [source({ averageViewersGlobal: 23000.6 })];

    expect(classifyReplay(stored(), rows)).toStrictEqual({
      status: "unverified",
      reason: "global-conflict",
    });
  });

  it("restores the reference replay with the file's own peak time", () => {
    const begins = Date.parse("2030-01-02T17:00:00.000Z");
    const at = (time: string) => Date.parse(`2030-01-02T${time}:00.000Z`);
    const bounds = { beginsMs: begins, endsMs: begins + 313 * 60_000 };
    const before = {
      airtimeMinutes: 313,
      minutesWatched: "7353817",
      averageViewers: 23494.621532156365,
      averageViewersGlobal: null,
      peakViewers: 36243,
      peakViewersAtMs: at("21:27"),
    };
    const after = {
      airtimeMinutes: 311,
      minutesWatched: "7018776",
      averageViewers: 22496.076923076922,
      averageViewersGlobal: null,
      peakViewers: 36243,
      peakViewersAtMs: at("21:25"),
    };

    expect(
      classifyReplay(stored({ ...bounds, ...before }), [
        source({ ...bounds, ...after }),
      ]),
    ).toStrictEqual({ status: "ready", before, after });
  });

  it("holds a stored row that is not basic", () => {
    const row = stored({ aggregation: "category" });

    expect(classifyReplay(row, [source()])).toStrictEqual({
      status: "unverified",
      reason: "stored-not-basic",
    });
  });

  it.each<[string, Partial<SourceSighting>]>([
    ["NaN average", { averageViewers: NaN }],
    ["negative average", { averageViewers: -1 }],
    ["average above the peak", { averageViewers: 40000.01 }],
    // What the CSV parser yields for a blank average_viewers cell.
    ["zero average beside positive watch time", { averageViewers: 0 }],
    ["fractional peak", { peakViewers: 40000.5 }],
    ["negative peak", { peakViewers: -1 }],
    ["zero airtime", { airtimeMinutes: 0 }],
    ["NaN airtime", { airtimeMinutes: NaN }],
    ["infinite airtime", { airtimeMinutes: Infinity }],
    ["fractional airtime", { airtimeMinutes: 311.5 }],
    ["negative airtime", { airtimeMinutes: -1 }],
    ["empty watch time", { minutesWatched: "" }],
    ["zero watch time", { minutesWatched: "0" }],
    ["negative watch time", { minutesWatched: "-1" }],
    ["fractional watch time", { minutesWatched: "1.5" }],
    ["decimal watch time", { minutesWatched: "12.5" }],
    ["exponent watch time", { minutesWatched: "1e3" }],
    ["infinite average", { averageViewers: Infinity }],
    ["missing peak time", { peakViewersAtMs: null }],
    ["unparseable peak time", { peakViewersAtMs: NaN }],
    ["peak before the stream", { peakViewersAtMs: BEGINS - 1 }],
    ["peak after the stream", { peakViewersAtMs: ENDS + 1 }],
    ["NaN global average", { averageViewersGlobal: NaN }],
    ["zero global average", { averageViewersGlobal: 0 }],
    ["negative global average", { averageViewersGlobal: -1 }],
    ["infinite global average", { averageViewersGlobal: Infinity }],
  ])("holds invalid source figures: %s", (_case, overrides) => {
    const result = classifyReplay(stored(), [source(overrides)]);

    expect(result).toStrictEqual({
      status: "unverified",
      reason: "invalid-source-figures",
    });
    expect(summaryOf([], [result]).ready).toBe(0);
  });
});

describe("verifySource", () => {
  const facts: SourceFacts = {
    date: "2030-01-02",
    platform: "twitch",
    partitionDate: "2030-01-02",
    dataset: "daily_sessions_summary",
    status: "completed",
    errorSummary: null,
    lastImportedAtMs: Date.parse("2030-01-03T06:00:00.000Z"),
    rowCount: 10,
    importedRows: 9,
    skippedRows: 1,
    failedRows: 0,
    storedEtag: `"${MD5}"`,
    storedSizeBytes: 500,
    fileBytes: 500,
    fileMd5: MD5,
    fileSha256: "c".repeat(64),
    rowsScanned: 10,
    rowsRejected: 0,
  };

  it.each([`"${MD5}"`, MD5])("accepts a matching record, ETag %s", (etag) => {
    expect(verifySource({ ...facts, storedEtag: etag })).toStrictEqual({
      ok: true,
      holdReasons: [],
    });
  });

  it.each<[Partial<SourceFacts>, string]>([
    [{ status: "running" }, "status-not-completed"],
    [{ status: "partial" }, "status-not-completed"],
    [{ status: "failed" }, "status-not-completed"],
    [{ errorSummary: "3 rows failed" }, "error-summary-present"],
    [{ errorSummary: "" }, "error-summary-present"],
    [{ lastImportedAtMs: null }, "last-import-missing"],
    [{ platform: "kick" }, "wrong-platform-or-date"],
    [{ platform: null }, "wrong-platform-or-date"],
    [{ partitionDate: "2030-01-03" }, "wrong-platform-or-date"],
    [{ partitionDate: null }, "wrong-platform-or-date"],
    [{ dataset: "other" }, "dataset-unexpected"],
    [{ storedEtag: null }, "etag-missing"],
    [{ storedEtag: "" }, "etag-missing"],
    [{ storedEtag: `"${MD5}-2"` }, "etag-unsupported"],
    [{ storedEtag: "not-a-hash" }, "etag-unsupported"],
    [{ fileMd5: "f".repeat(32) }, "etag-mismatch"],
    [{ storedSizeBytes: null }, "size-missing"],
    [{ fileBytes: 499 }, "file-size-mismatch"],
    [{ rowCount: null }, "row-count-missing"],
    [{ rowsScanned: 9 }, "row-count-mismatch"],
    [{ importedRows: 8 }, "processed-count-mismatch"],
    [{ failedRows: 1 }, "failed-rows"],
    [{ rowsRejected: 1 }, "rows-rejected"],
  ])("holds the date for %o and reports nothing ready", (overrides, reason) => {
    const { ok, holdReasons } = verifySource({ ...facts, ...overrides });

    expect({ ok, holdReasons }).toStrictEqual({
      ok: false,
      holdReasons: [reason],
    });
    const summary = summaryOf(holdReasons, [
      classifyReplay(stored(), [source()]),
    ]);
    expect(summary).toMatchObject({
      status: "hold",
      ready: 0,
      potentialMatches: 1,
      planPath: null,
    });
  });

  it("holds an empty source", () => {
    const empty = {
      rowCount: 0,
      importedRows: 0,
      skippedRows: 0,
      rowsScanned: 0,
    };

    expect(verifySource({ ...facts, ...empty }).holdReasons).toStrictEqual([
      "empty-source",
    ]);
  });

  it.each<Partial<SourceFacts>>([
    { importedRows: -1 },
    { skippedRows: -1 },
    { failedRows: -1 },
    { rowCount: -1 },
    { storedSizeBytes: -1 },
    { importedRows: 8.5 },
    { rowCount: 2 ** 53 },
  ])("holds an invalid stored count: %o", (overrides) => {
    const { ok, holdReasons } = verifySource({ ...facts, ...overrides });

    expect(ok).toBe(false);
    expect(holdReasons).toContain("invalid-count");
  });
});

describe("buildSummary", () => {
  const results = [
    classifyReplay(stored(), [source()]),
    classifyReplay(stored(), []),
  ];

  it.each(["invalid-count", "etag-mismatch", "source-object-not-found"])(
    "reports nothing ready and no plan on a hold: %s",
    (reason) => {
      expect(summaryOf([reason], results)).toMatchObject({
        status: "hold",
        holdReasons: [reason],
        ready: 0,
        potentialMatches: 1,
        unverified: 1,
        planPath: null,
      });
    },
  );

  it("reports ready rows and the plan only when nothing holds", () => {
    const summary = summaryOf([], results);

    expect(summary).toMatchObject({
      status: "ok",
      ready: 1,
      planPath: "plan.json",
    });
    expect(summary).not.toHaveProperty("potentialMatches");
  });
});

describe("buildPlan", () => {
  it("lists only ready rows, with verbatim before and after figures", () => {
    const auditSource: AuditSource = {
      sourceObjectId: "source-1",
      status: "completed",
      dataset: "daily_sessions_summary",
      etag: MD5,
      rowCount: 2,
      importedRows: 2,
      skippedRows: 0,
      failedRows: 0,
      storedSizeBytes: 500,
      fileBytes: 500,
      fileMd5: MD5,
      fileSha256: "c".repeat(64),
      rowsScanned: 2,
      rowsAccepted: 2,
      rowsRejected: 0,
      lastImportedAt: "2030-01-03T06:00:00.000Z",
    };
    const second = stored({ id: "fact-2" });

    const plan = buildPlan({
      generatedAt: "2030-01-06T00:00:00.000Z",
      date: "2030-01-02",
      bucket: "bucket",
      key: "key",
      source: auditSource,
      rows: [
        { stored: stored(), result: classifyReplay(stored(), [source()]) },
        { stored: second, result: classifyReplay(second, []) },
      ],
    });

    const { peakViewersAtMs, ...before } = BEFORE;
    const peakViewersAt = new Date(peakViewersAtMs).toISOString();
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]).toMatchObject({ id: "fact-1", rowHash: HASH });
    expect(plan.entries[0]?.before).toStrictEqual({ ...before, peakViewersAt });
    expect(plan.entries[0]?.after).toStrictEqual({
      ...before,
      airtimeMinutes: 311,
      minutesWatched: "7018776",
      averageViewers: 22496.08,
      peakViewersAt,
    });
    expect(plan.counts).toMatchObject({
      candidates: 2,
      ready: 1,
      unverified: 1,
      excluded: 0,
      reasons: { "no-source-row": 1 },
    });
  });
});
