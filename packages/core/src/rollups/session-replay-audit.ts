/**
 * packages/core/src/rollups/session-replay-audit.ts, imported by
 * workers/audit-session-replays.ts as "@twitchmetrics/core/session-replay-audit".
 * Pure logic with no imports at all: no I/O, no database (it must not load
 * Prisma), no file system. Everything here takes and returns plain values.
 *
 * A "replayed" Twitch basic sighting is a stored StreamSessionFact whose
 * figures were rewritten by a repeated upsert (packages/core/src/rollups/
 * facts.ts, DO UPDATE): airtime became end - start and minutesWatched became
 * round(average * span). A row is only ever "ready" when the Stream Hatchet
 * export for its own partition date holds exactly one basic row for the same
 * stream with the same begin, end and rowHash, that row's own airtime and
 * watch time differ from the stored ones and pass the duration gate, and the
 * export is byte for byte the file the import record describes. This is
 * screening only: nothing is inferred or corrected, anything doubtful is held.
 */

export const AUDIT_TOOL = "audit-session-replays";

/** Same window as the merge rule (SIGHTING_WINDOW_MINUTES in core/rollups/sightings). */
export const REPLAY_MAX_SPAN_MINUTES = 4330;
/** A source airtime under this share of its own elapsed span is a partial sighting. */
export const MIN_SOURCE_AIRTIME_SHARE = 0.95;
/** Largest allowed distance, either way, between source airtime and elapsed span. */
const MAX_DURATION_GAP_MINUTES = 4;

export const EXPECTED_PLATFORM = "twitch";
export const EXPECTED_DATASET = "daily_sessions_summary";
export const EXPECTED_AGGREGATION = "basic";

export type ReplayFigures = {
  airtimeMinutes: number;
  /** bigint as text */
  minutesWatched: string;
  averageViewers: number;
  averageViewersGlobal: number | null;
  peakViewers: number;
  peakViewersAtMs: number | null;
};

export type StoredReplayRow = ReplayFigures & {
  id: string;
  sourceObjectId: string;
  creatorProfileId: string | null;
  platformUserId: string;
  platformVideoId: string;
  /** YYYY-MM-DD */
  partitionDate: string;
  beginsMs: number;
  endsMs: number;
  aggregation: string;
  rowHash: string;
  /** ISO string */
  updatedAt: string;
  hasSightingsByDay: boolean;
};

export type SourceSighting = ReplayFigures & {
  platformUserId: string;
  platformVideoId: string;
  beginsMs: number;
  endsMs: number;
  aggregation: string;
  rowHash: string;
};

export type UnverifiedReason =
  | "stored-not-basic"
  | "no-source-row"
  | "not-basic"
  | "invalid-source-span"
  | "invalid-source-figures"
  | "span-mismatch"
  | "duration-gap"
  | "partial-source-airtime"
  | "airtime-exceeds-span"
  | "rowhash-mismatch"
  | "unrelated-higher-peak"
  | "peak-below-source"
  | "global-conflict";

export type ReplayClassification =
  | { status: "excluded"; reason: "not-replay-signature" }
  | { status: "ambiguous"; reason: "multiple-source-rows" }
  | { status: "unverified"; reason: UnverifiedReason }
  | { status: "unchanged" }
  | { status: "ready"; before: ReplayFigures; after: ReplayFigures };

/** Key that groups stored rows and CSV rows of one Twitch stream. */
export function replayIdentity(row: {
  platformUserId: string;
  platformVideoId: string;
}): string {
  return JSON.stringify([row.platformUserId, row.platformVideoId]);
}

/** Matches SQL ROUND(EXTRACT(EPOCH FROM (ends - begins)) / 60). */
export function spanMinutes(beginsMs: number, endsMs: number): number {
  return Math.round((endsMs - beginsMs) / 60000);
}

/**
 * The S3 ETag of a single-object upload is the MD5 of its bytes: 32 lowercase
 * hex digits, with or without one pair of quotes. A multipart ETag ("…-N") is
 * not a content hash, so it and anything else unrecognised give null.
 */
export function normalizeEtag(raw: string | null): string | null {
  if (!raw) return null;
  const etag = /^"(.*)"$/s.exec(raw)?.[1] ?? raw;
  return /^[0-9a-f]{32}$/.test(etag) ? etag : null;
}

/** Airtime is the span and watch time is average x span: the merge's output. */
export function hasReplayFigures(row: StoredReplayRow): boolean {
  if (!row.platformVideoId) return false;
  if (row.hasSightingsByDay) return false;
  // JSON would silently turn a non-finite before-value into SQL null.
  if (!Number.isFinite(row.averageViewersGlobal ?? 0)) return false;
  const span = spanMinutes(row.beginsMs, row.endsMs);
  if (!(span >= 1 && span <= REPLAY_MAX_SPAN_MINUTES)) return false;
  if (row.airtimeMinutes !== span) return false;
  const implied = Math.round(row.averageViewers * span);
  return Math.abs(Number(row.minutesWatched) - implied) <= 1;
}

export function isReplaySignature(row: StoredReplayRow): boolean {
  return row.aggregation === EXPECTED_AGGREGATION && hasReplayFigures(row);
}

export function figuresOf(row: ReplayFigures): ReplayFigures {
  return {
    airtimeMinutes: row.airtimeMinutes,
    minutesWatched: row.minutesWatched,
    averageViewers: row.averageViewers,
    averageViewersGlobal: row.averageViewersGlobal,
    peakViewers: row.peakViewers,
    peakViewersAtMs: row.peakViewersAtMs,
  };
}

export function hasValidSourceFigures(source: SourceSighting): boolean {
  const { averageViewersGlobal: global, peakViewersAtMs: peakAt } = source;
  return (
    Number.isInteger(source.airtimeMinutes) &&
    source.airtimeMinutes >= 1 &&
    /^\d+$/.test(source.minutesWatched) &&
    BigInt(source.minutesWatched) > 0n &&
    Number.isFinite(source.averageViewers) &&
    source.averageViewers > 0 &&
    Number.isInteger(source.peakViewers) &&
    source.peakViewers >= 1 &&
    source.averageViewers <= source.peakViewers &&
    (global === null || (Number.isFinite(global) && global > 0)) &&
    peakAt !== null &&
    peakAt >= source.beginsMs &&
    peakAt <= source.endsMs
  );
}

const unverified = (reason: UnverifiedReason): ReplayClassification => ({
  status: "unverified",
  reason,
});

/**
 * `sourceRows` are CSV rows of the stored row's partition file; only those of
 * the same platformUserId + platformVideoId are considered. The source figures
 * are used as Stream Hatchet reports them: its airtime need not equal
 * end - start, but an airtime outside the duration gate is held, never
 * corrected, and never derived from the span. Duration checks use the
 * unrounded elapsed time. Only a change of airtime or watch time makes a row
 * ready; a different average or peak time alone leaves it unchanged.
 */
export function classifyReplay(
  stored: StoredReplayRow,
  sourceRows: SourceSighting[],
): ReplayClassification {
  if (!hasReplayFigures(stored)) {
    return { status: "excluded", reason: "not-replay-signature" };
  }
  if (stored.aggregation !== EXPECTED_AGGREGATION) {
    return unverified("stored-not-basic");
  }
  const matching = sourceRows.filter(
    (row) =>
      row.platformUserId === stored.platformUserId &&
      row.platformVideoId === stored.platformVideoId,
  );
  if (matching.length > 1) {
    return { status: "ambiguous", reason: "multiple-source-rows" };
  }
  const source = matching[0];
  if (!source) return unverified("no-source-row");
  if (source.aggregation !== EXPECTED_AGGREGATION) {
    return unverified("not-basic");
  }
  const elapsed = (source.endsMs - source.beginsMs) / 60000;
  if (!(elapsed > 0 && spanMinutes(source.beginsMs, source.endsMs) >= 1)) {
    return unverified("invalid-source-span");
  }
  if (!hasValidSourceFigures(source)) {
    return unverified("invalid-source-figures");
  }
  if (stored.beginsMs !== source.beginsMs || stored.endsMs !== source.endsMs) {
    return unverified("span-mismatch");
  }
  const airtime = source.airtimeMinutes;
  if (Math.abs(airtime - elapsed) > MAX_DURATION_GAP_MINUTES) {
    return unverified("duration-gap");
  }
  if (airtime < MIN_SOURCE_AIRTIME_SHARE * elapsed) {
    return unverified("partial-source-airtime");
  }
  if (airtime > elapsed) return unverified("airtime-exceeds-span");
  if (stored.rowHash !== source.rowHash) return unverified("rowhash-mismatch");
  if (stored.peakViewers > source.peakViewers) {
    return unverified("unrelated-higher-peak");
  }
  if (stored.peakViewers < source.peakViewers) {
    return unverified("peak-below-source");
  }
  if (
    airtime === stored.airtimeMinutes &&
    source.minutesWatched === stored.minutesWatched
  ) {
    return { status: "unchanged" };
  }
  const { averageViewersGlobal: global } = source;
  const storedGlobal = stored.averageViewersGlobal;
  if (global !== null && storedGlobal !== null && global !== storedGlobal) {
    return unverified("global-conflict");
  }
  return {
    status: "ready",
    before: figuresOf(stored),
    after: {
      ...figuresOf(source),
      averageViewersGlobal: global ?? storedGlobal,
    },
  };
}

export type SourceFacts = {
  /** The audited date, YYYY-MM-DD. */
  date: string;
  platform: string | null;
  /** YYYY-MM-DD */
  partitionDate: string | null;
  dataset: string;
  status: string;
  errorSummary: string | null;
  lastImportedAtMs: number | null;
  rowCount: number | null;
  importedRows: number;
  skippedRows: number;
  failedRows: number;
  /** As stored, not normalized. */
  storedEtag: string | null;
  storedSizeBytes: number | null;
  fileBytes: number;
  /** hex */
  fileMd5: string;
  /** hex */
  fileSha256: string;
  rowsScanned: number;
  rowsRejected: number;
};

/**
 * The stored import record is not authenticated, so every column of it is
 * checked against the local file. Any reason holds the whole date; all that
 * apply are returned. A value that is missing is reported as missing only,
 * not also as a mismatch.
 */
export function verifySource(facts: SourceFacts): {
  ok: boolean;
  holdReasons: string[];
} {
  const etag = normalizeEtag(facts.storedEtag);
  const { rowCount, storedSizeBytes: size } = facts;
  const counts = [
    facts.importedRows,
    facts.skippedRows,
    facts.failedRows,
    rowCount,
    size,
  ];
  const checks: [held: boolean, reason: string][] = [
    [
      counts.some((n) => n !== null && !(Number.isSafeInteger(n) && n >= 0)),
      "invalid-count",
    ],
    [facts.status !== "completed", "status-not-completed"],
    [facts.errorSummary !== null, "error-summary-present"],
    [facts.lastImportedAtMs === null, "last-import-missing"],
    [
      facts.platform !== EXPECTED_PLATFORM ||
        facts.partitionDate !== facts.date,
      "wrong-platform-or-date",
    ],
    [facts.dataset !== EXPECTED_DATASET, "dataset-unexpected"],
    [!facts.storedEtag, "etag-missing"],
    [!!facts.storedEtag && etag === null, "etag-unsupported"],
    [etag !== null && etag !== facts.fileMd5, "etag-mismatch"],
    [size === null, "size-missing"],
    [size !== null && size !== facts.fileBytes, "file-size-mismatch"],
    [rowCount === null, "row-count-missing"],
    [rowCount !== null && rowCount < 1, "empty-source"],
    [rowCount !== null && rowCount !== facts.rowsScanned, "row-count-mismatch"],
    [
      rowCount !== null && facts.importedRows + facts.skippedRows !== rowCount,
      "processed-count-mismatch",
    ],
    [facts.failedRows !== 0, "failed-rows"],
    [facts.rowsRejected !== 0, "rows-rejected"],
  ];
  const holdReasons = checks
    .filter(([held]) => held)
    .map(([, reason]) => reason);
  return { ok: holdReasons.length === 0, holdReasons };
}

export type ReplaySummary = {
  /** Rows classified as ready, unchanged, ambiguous or unverified. */
  candidates: number;
  ready: number;
  unchanged: number;
  ambiguous: number;
  unverified: number;
  excluded: number;
  excludedReasons: Record<string, number>;
  ambiguousReasons: Record<string, number>;
  unverifiedReasons: Record<string, number>;
};

export function summarize(results: ReplayClassification[]): ReplaySummary {
  const summary: ReplaySummary = {
    candidates: 0,
    ready: 0,
    unchanged: 0,
    ambiguous: 0,
    unverified: 0,
    excluded: 0,
    excludedReasons: {},
    ambiguousReasons: {},
    unverifiedReasons: {},
  };
  for (const result of results) {
    summary[result.status]++;
    if (result.status !== "excluded") summary.candidates++;
    if ("reason" in result) {
      const reasons: Record<string, number> =
        summary[`${result.status}Reasons` as const];
      reasons[result.reason] = (reasons[result.reason] ?? 0) + 1;
    }
  }
  return summary;
}

/** The import record beside the local file, as the summary and the plan show it. */
export type AuditSource = {
  sourceObjectId: string;
  status: string;
  dataset: string;
  /** Normalized; null when the stored ETag is missing or unsupported. */
  etag: string | null;
  rowCount: number | null;
  importedRows: number;
  skippedRows: number;
  failedRows: number;
  storedSizeBytes: number | null;
  fileBytes: number;
  fileMd5: string;
  fileSha256: string;
  rowsScanned: number;
  rowsAccepted: number;
  rowsRejected: number;
  /** ISO string */
  lastImportedAt: string | null;
};

export type AuditSummary = {
  tool: typeof AUDIT_TOOL;
  platform: typeof EXPECTED_PLATFORM;
  date: string;
  status: "ok" | "hold";
  holdReasons: string[];
  /** null when the import record was not found. */
  source: AuditSource | null;
  candidates: number;
  excluded: { "not-replay-signature": number };
  /** Always 0 on a hold. */
  ready: number;
  unchanged: number;
  ambiguous: number;
  unverified: number;
  ambiguousReasons: Record<string, number>;
  unverifiedReasons: Record<string, number>;
  /** Only on a hold: rows that would be ready had the source verified. */
  potentialMatches?: number;
  planPath: string | null;
};

/** A hold reports no ready rows and no plan, whatever was classified. */
export function buildSummary(input: {
  date: string;
  holdReasons: string[];
  source: AuditSource | null;
  results: ReplayClassification[];
  planPath: string | null;
}): AuditSummary {
  const counts = summarize(input.results);
  const ok = input.holdReasons.length === 0;
  return {
    tool: AUDIT_TOOL,
    platform: EXPECTED_PLATFORM,
    date: input.date,
    status: ok ? "ok" : "hold",
    holdReasons: input.holdReasons,
    source: input.source,
    candidates: counts.candidates,
    excluded: { "not-replay-signature": counts.excluded },
    ready: ok ? counts.ready : 0,
    unchanged: counts.unchanged,
    ambiguous: counts.ambiguous,
    unverified: counts.unverified,
    ambiguousReasons: counts.ambiguousReasons,
    unverifiedReasons: counts.unverifiedReasons,
    ...(ok ? {} : { potentialMatches: counts.ready }),
    planPath: ok ? input.planPath : null,
  };
}

export type PlanFigures = Omit<ReplayFigures, "peakViewersAtMs"> & {
  peakViewersAt: string | null;
};

export type ReplayPlanEntry = {
  id: string;
  sourceObjectId: string;
  creatorProfileId: string | null;
  platformUserId: string;
  platformVideoId: string;
  partitionDate: string;
  streamBeginsAt: string;
  streamEndsAt: string;
  rowHash: string;
  updatedAt: string;
  before: PlanFigures;
  after: PlanFigures;
};

export type ReplayPlan = {
  schema: "session-replay-plan/v1";
  generatedAt: string;
  date: string;
  platform: typeof EXPECTED_PLATFORM;
  bucket: string;
  key: string;
  source: AuditSource;
  counts: {
    candidates: number;
    ready: number;
    unchanged: number;
    ambiguous: number;
    unverified: number;
    excluded: number;
    reasons: Record<string, number>;
  };
  entries: ReplayPlanEntry[];
  notes: "dry evidence only; nothing applied";
};

export function planFigures(figures: ReplayFigures): PlanFigures {
  const { peakViewersAtMs, ...rest } = figures;
  return {
    ...rest,
    peakViewersAt:
      peakViewersAtMs === null ? null : new Date(peakViewersAtMs).toISOString(),
  };
}

/**
 * Only "ready" rows become entries; everything held appears as counts. For a
 * verified source only: the caller builds no plan on a hold.
 */
export function buildPlan(input: {
  generatedAt: string;
  date: string;
  bucket: string;
  key: string;
  source: AuditSource;
  rows: { stored: StoredReplayRow; result: ReplayClassification }[];
}): ReplayPlan {
  const { excludedReasons, ambiguousReasons, unverifiedReasons, ...totals } =
    summarize(input.rows.map((row) => row.result));
  const entries: ReplayPlanEntry[] = [];
  for (const { stored, result } of input.rows) {
    if (result.status !== "ready") continue;
    entries.push({
      id: stored.id,
      sourceObjectId: stored.sourceObjectId,
      creatorProfileId: stored.creatorProfileId,
      platformUserId: stored.platformUserId,
      platformVideoId: stored.platformVideoId,
      partitionDate: stored.partitionDate,
      streamBeginsAt: new Date(stored.beginsMs).toISOString(),
      streamEndsAt: new Date(stored.endsMs).toISOString(),
      rowHash: stored.rowHash,
      updatedAt: stored.updatedAt,
      before: planFigures(result.before),
      after: planFigures(result.after),
    });
  }
  return {
    schema: "session-replay-plan/v1",
    generatedAt: input.generatedAt,
    date: input.date,
    platform: EXPECTED_PLATFORM,
    bucket: input.bucket,
    key: input.key,
    source: input.source,
    counts: {
      ...totals,
      reasons: {
        ...excludedReasons,
        ...ambiguousReasons,
        ...unverifiedReasons,
      },
    },
    entries,
    notes: "dry evidence only; nothing applied",
  };
}
