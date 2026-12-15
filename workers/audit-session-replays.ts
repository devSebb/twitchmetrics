/**
 * Read-only audit of "replayed" Twitch basic sightings for ONE date.
 *
 * Repeated upserts (packages/core/src/rollups/facts.ts, DO UPDATE) replaced a
 * sighting's airtime with end - start and its minutesWatched with
 * round(average * span). This tool compares the stored StreamSessionFact rows
 * that carry that signature with the Stream Hatchet export they were imported
 * from, and reports which rows could be restored from that export.
 *
 * It never writes to the database and never applies anything: there is no
 * write mode. The database is read in one short REPEATABLE READ, READ ONLY
 * transaction (one snapshot for both queries) that is closed before the file
 * is opened. The only file it can create is --plan.
 *
 * The import record in the database is not trusted on its own. The date is
 * held unless the local file's MD5 equals the stored single-object S3 ETag and
 * the stored size and row counts match what the file holds. The hashes are
 * taken from the same bytes the parser reads, in one pass.
 *
 * Usage:
 *   npx tsx workers/audit-session-replays.ts \
 *     --date YYYY-MM-DD --file /local/path/basic.csv \
 *     [--plan /new/local/path.json]
 *
 *   --date    the export day (partition date) to audit. Exactly one.
 *   --file    local copy of that day's twitch basic.csv. Nothing is downloaded.
 *   --plan    write the plan here, outside this repository. Created
 *             exclusively (fails if it exists), mode 0600, and only when the
 *             status is "ok".
 *
 * DATABASE_URL must be set in the environment (no env file is loaded) and must
 * be a local URL: a loopback host (localhost, 127.0.0.1, ::1) or an absolute
 * unix-socket directory, with no query parameter other than one `host`.
 *
 * Output: one JSON summary on stdout, progress on stderr.
 * Exit codes: 0 = ok (plan written if --plan), 2 = hold (summary, no plan),
 *             1 = error (one JSON line on stderr, no summary, no plan).
 */

import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { link, lstat, open, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  buildDailySessionKey,
  parseDailySessionCsv,
  type StreamHatchetDailySession,
} from "./lib/streamhatchet-daily-sessions";
import {
  AUDIT_TOOL,
  EXPECTED_PLATFORM,
  REPLAY_MAX_SPAN_MINUTES,
  buildPlan,
  buildSummary,
  classifyReplay,
  isReplaySignature,
  normalizeEtag,
  replayIdentity,
  verifySource,
  type AuditSource,
  type SourceSighting,
  type StoredReplayRow,
} from "@twitchmetrics/core/session-replay-audit";

// Same values as DEFAULT_BUCKET / DEFAULT_PREFIX in ./streamhatchet-ingest,
// which cannot be imported: loading that module starts an import run.
const DEFAULT_BUCKET = "streamhatchet-aggregations";
const DEFAULT_PREFIX = "daily_sessions/summary";
const DB_SETTLE_MS = 5000;

/** Every error this tool reports: a code and a fixed message, nothing else. */
const ERRORS = {
  "invalid-arguments":
    "usage: --date YYYY-MM-DD --file <basic.csv> [--plan <new.json>]",
  "invalid-date": "--date must be a real date in YYYY-MM-DD form",
  "database-url-not-set": "DATABASE_URL is not set",
  "database-url-invalid": "DATABASE_URL is not a valid postgres URL",
  "database-url-not-local":
    "DATABASE_URL must name one loopback host or local socket directory",
  "plan-path-exists": "--plan path already exists",
  "plan-inside-repo": "--plan must be outside the repository",
  "db-connect-failed": "database connection failed",
  "db-read-failed": "database read failed",
  "db-close-failed": "database connection did not close",
  "unexpected-row-shape": "database returned an unexpected row shape",
  "file-not-regular": "--file is not a regular file",
  "file-read-failed": "could not read --file",
  "file-changed": "--file changed while it was being read",
  "plan-write-failed": "could not write the plan file",
  "unexpected-error": "unexpected error",
} as const;

type ErrorCode = keyof typeof ERRORS;

class AuditError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail: string | null = null,
  ) {
    super(code);
  }
}

/** SQLSTATE or errno of a thrown error, and only if it looks like one. */
function systemCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)
    ? code
    : null;
}

function reportError(err: unknown): void {
  const code = err instanceof AuditError ? err.code : "unexpected-error";
  const detail = err instanceof AuditError ? err.detail : systemCode(err);
  process.stderr.write(
    `${JSON.stringify({ tool: AUDIT_TOOL, status: "error", code, message: ERRORS[code], detail })}\n`,
  );
  process.exitCode = 1;
}

function progress(message: string): void {
  process.stderr.write(`[${AUDIT_TOOL}] ${message}\n`);
}

type Args = { date: string; file: string; plan: string | null };

const FLAGS = new Set(["--date", "--file", "--plan"]);

function parseArgs(argv: string[]): Args {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!FLAGS.has(flag) || values.has(flag) || !value || /^--/.test(value)) {
      throw new AuditError("invalid-arguments");
    }
    values.set(flag, value);
  }

  const date = values.get("--date");
  const file = values.get("--file");
  if (!date || !file) throw new AuditError("invalid-arguments");
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(Date.parse(`${date}T00:00:00.000Z`)) ||
    new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date
  ) {
    throw new AuditError("invalid-date");
  }

  return { date, file, plan: values.get("--plan") ?? null };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * The host as pg reads it (the `host` parameter, else the decoded hostname)
 * must be a loopback name or an absolute socket directory. Any other query
 * parameter, a repeated `host` and a host list are refused, and so are
 * whitespace and a stray "%", which make pg re-encode the URL before parsing.
 */
function localDatabaseUrl(raw: string): string {
  let url: URL;
  let host: string;
  try {
    url = new URL(raw);
    host = url.searchParams.get("host") ?? decodeURIComponent(url.hostname);
  } catch {
    throw new AuditError("database-url-invalid");
  }
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    /\s|%(?![0-9a-f]{2})/i.test(raw)
  ) {
    throw new AuditError("database-url-invalid");
  }
  const keys = [...url.searchParams.keys()];
  if (
    keys.some((key) => key !== "host") ||
    keys.length > 1 ||
    !(LOOPBACK_HOSTS.has(host) || (host.startsWith("/") && !host.includes(",")))
  ) {
    throw new AuditError("database-url-not-local");
  }
  return raw;
}

// Timestamps are `timestamp without time zone` holding UTC and partitionDate
// is `date`: node-pg would turn either into a local-time Date. Both queries
// return them only as text or epoch milliseconds.
const SOURCE_OBJECT_SQL = `
  SELECT id::text, status, dataset, platform, etag, "errorSummary", "rowCount", "importedRows", "skippedRows", "failedRows",
         size::text AS size, to_char("partitionDate", 'YYYY-MM-DD') AS partition_date,
         (EXTRACT(EPOCH FROM "lastImportedAt") * 1000)::bigint::text AS last_imported_ms
  FROM "StreamHatchetSourceObject" WHERE bucket = $1 AND key = $2`;

// Narrowed to the replay signature here; isReplaySignature checks it again.
const CANDIDATES_SQL = `
  SELECT f.id::text, f."sourceObjectId"::text, f."creatorProfileId"::text, f."platformUserId", f."platformVideoId",
         to_char(f."partitionDate", 'YYYY-MM-DD') AS partition_date,
         (EXTRACT(EPOCH FROM f."streamBeginsAt") * 1000)::bigint::text AS begins_ms,
         (EXTRACT(EPOCH FROM f."streamEndsAt") * 1000)::bigint::text AS ends_ms,
         f."airtimeMinutes", f."minutesWatched"::text AS minutes_watched, f."averageViewers", f."averageViewersGlobal",
         f."peakViewers", (EXTRACT(EPOCH FROM f."peakViewersAt") * 1000)::bigint::text AS peak_at_ms,
         f."rowHash", f.aggregation,
         to_char(f."updatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
         (f."sightingsByDay" IS NOT NULL) AS has_sightings_by_day
  FROM "StreamSessionFact" f
  CROSS JOIN LATERAL (
    SELECT ROUND(EXTRACT(EPOCH FROM (f."streamEndsAt" - f."streamBeginsAt")) / 60) AS span
  ) s
  WHERE f.source = 'streamhatchet' AND f.platform = 'twitch'
    AND f."sourceObjectId" = $1::uuid AND f."partitionDate" = $2::date
    AND f.aggregation = 'basic' AND f."sightingsByDay" IS NULL
    AND f."platformVideoId" IS NOT NULL AND f."platformVideoId" <> ''
    AND s.span BETWEEN 1 AND ${REPLAY_MAX_SPAN_MINUTES}
    AND f."airtimeMinutes" = s.span
    AND ABS(f."minutesWatched" - ROUND(f."averageViewers" * s.span)) <= 1
  ORDER BY f.id`;

type DbRow = Record<string, unknown>;

/** pg can leave query() and end() pending on a dead connection: never wait forever. */
async function settles(promise: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    promise.then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), DB_SETTLE_MS);
    }),
  ]);
  clearTimeout(timer);
  return settled;
}

async function readDatabase(
  connectionString: string,
  key: string,
  date: string,
): Promise<{ sourceRows: DbRow[]; factRows: DbRow[] }> {
  const client = new pg.Client({
    connectionString,
    application_name: "session-replay-audit",
    connectionTimeoutMillis: 10000,
    query_timeout: 30000,
  });
  // An unhandled "error" event would print the driver's message.
  client.on("error", () => {});

  try {
    await client.connect();
  } catch (err) {
    // Not awaited: after a failed connect pg's end() may never resolve.
    client.end().catch(() => {});
    throw new AuditError("db-connect-failed", systemCode(err));
  }

  let result: { sourceRows: DbRow[]; factRows: DbRow[] };
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '20s'");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
    const sourceRows: DbRow[] = (
      await client.query(SOURCE_OBJECT_SQL, [DEFAULT_BUCKET, key])
    ).rows;
    const factRows: DbRow[] =
      sourceRows.length === 1
        ? (await client.query(CANDIDATES_SQL, [sourceRows[0].id, date])).rows
        : [];
    await client.query("COMMIT");
    result = { sourceRows, factRows };
  } catch (err) {
    await settles(client.query("ROLLBACK"));
    await settles(client.end());
    throw new AuditError("db-read-failed", systemCode(err));
  }

  if (!(await settles(client.end()))) throw new AuditError("db-close-failed");
  return result;
}

function shape<T>(value: unknown, ok: (value: unknown) => boolean): T {
  if (!ok(value)) throw new AuditError("unexpected-row-shape");
  return value as T;
}
const text = (value: unknown) =>
  shape<string>(value, (v) => typeof v === "string");
const float = (value: unknown) => shape<number>(value, Number.isFinite);
const int = (value: unknown) => shape<number>(value, Number.isSafeInteger);
const bool = (value: unknown) =>
  shape<boolean>(value, (v) => typeof v === "boolean");
const intText = (value: unknown) =>
  int(/^-?\d+$/.test(text(value)) ? Number(value) : NaN);
const orNull = <T>(value: unknown, read: (value: unknown) => T): T | null =>
  value === null ? null : read(value);

function toStoredSource(row: DbRow) {
  return {
    id: text(row.id),
    status: text(row.status),
    dataset: text(row.dataset),
    platform: orNull(row.platform, text),
    storedEtag: orNull(row.etag, text),
    errorSummary: orNull(row.errorSummary, text),
    rowCount: orNull(row.rowCount, int),
    importedRows: int(row.importedRows),
    skippedRows: int(row.skippedRows),
    failedRows: int(row.failedRows),
    storedSizeBytes: orNull(row.size, intText),
    partitionDate: orNull(row.partition_date, text),
    lastImportedAtMs: orNull(row.last_imported_ms, intText),
  };
}

function toStoredRow(row: DbRow): StoredReplayRow {
  return {
    id: text(row.id),
    sourceObjectId: text(row.sourceObjectId),
    creatorProfileId: orNull(row.creatorProfileId, text),
    platformUserId: text(row.platformUserId),
    platformVideoId: text(row.platformVideoId),
    partitionDate: text(row.partition_date),
    beginsMs: intText(row.begins_ms),
    endsMs: intText(row.ends_ms),
    airtimeMinutes: int(row.airtimeMinutes),
    minutesWatched: text(row.minutes_watched),
    averageViewers: float(row.averageViewers),
    averageViewersGlobal: orNull(row.averageViewersGlobal, float),
    peakViewers: int(row.peakViewers),
    peakViewersAtMs: orNull(row.peak_at_ms, intText),
    aggregation: text(row.aggregation),
    rowHash: text(row.rowHash),
    updatedAt: text(row.updated_at),
    hasSightingsByDay: bool(row.has_sightings_by_day),
  };
}

function toSighting(
  session: StreamHatchetDailySession,
  platformVideoId: string,
): SourceSighting {
  return {
    platformUserId: session.platformUserId,
    platformVideoId,
    beginsMs: session.streamBeginsAt.getTime(),
    endsMs: session.streamEndsAt.getTime(),
    airtimeMinutes: session.airtimeMinutes,
    minutesWatched: session.minutesWatched.toString(),
    averageViewers: session.averageViewers,
    averageViewersGlobal: session.averageViewersGlobal,
    peakViewers: session.peakViewers,
    peakViewersAtMs: session.peakViewersAt?.getTime() ?? null,
    aggregation: session.aggregation,
    rowHash: session.rowHash,
  };
}

/** The file is the one first seen: same device, inode, size and mtime. */
async function assertSameFile(file: string, first: Stats): Promise<void> {
  const now = await stat(file);
  if (
    now.dev !== first.dev ||
    now.ino !== first.ino ||
    now.size !== first.size ||
    now.mtimeMs !== first.mtimeMs
  ) {
    throw new AuditError("file-changed");
  }
}

async function readFileEvidence(args: Args, storedRows: StoredReplayRow[]) {
  // Only the streams under audit are kept in memory, not the whole export.
  const sightings = new Map<string, SourceSighting[]>();
  for (const row of storedRows) {
    if (isReplaySignature(row)) sightings.set(replayIdentity(row), []);
  }

  try {
    const first = await stat(args.file);
    if (!first.isFile()) throw new AuditError("file-not-regular");

    progress("hashing and parsing file");
    const sha256 = createHash("sha256");
    const md5 = createHash("md5");
    let hashedBytes = 0;
    const counts = await parseDailySessionCsv({
      filePath: args.file,
      platform: EXPECTED_PLATFORM,
      partitionDate: new Date(`${args.date}T00:00:00.000Z`),
      onChunk: (chunk) => {
        sha256.update(chunk);
        md5.update(chunk);
        hashedBytes += chunk.length;
      },
      onSession: (session) => {
        const { platformUserId, platformVideoId } = session;
        if (!platformVideoId) return;
        sightings
          .get(replayIdentity({ platformUserId, platformVideoId }))
          ?.push(toSighting(session, platformVideoId));
      },
    });
    if (hashedBytes !== first.size) throw new AuditError("file-changed");
    await assertSameFile(args.file, first);

    return {
      fileBytes: first.size,
      fileMd5: md5.digest("hex"),
      fileSha256: sha256.digest("hex"),
      ...counts,
      sightings,
    };
  } catch (err) {
    if (err instanceof AuditError) throw err;
    throw new AuditError("file-read-failed", systemCode(err));
  }
}

/**
 * The plan's path under its realpath'd parent (which must exist), refused when
 * that directory is the repository or inside it. The root is the parent of
 * this script's workers/ directory; comparing by dev and inode catches aliases.
 */
async function planTarget(plan: string): Promise<string> {
  const absolute = path.resolve(plan);
  try {
    const parent = await realpath(path.dirname(absolute));
    const script = await realpath(fileURLToPath(import.meta.url));
    const root = await stat(path.dirname(path.dirname(script)));
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const { dev, ino } = await stat(dir);
      if (dev === root.dev && ino === root.ino) {
        throw new AuditError("plan-inside-repo");
      }
      if (dir === path.dirname(dir)) break;
    }
    return path.join(parent, path.basename(absolute));
  } catch (err) {
    if (err instanceof AuditError) throw err;
    throw new AuditError("plan-write-failed", systemCode(err));
  }
}

/**
 * A private temp file beside the target, hard-linked into place (link() fails
 * with EEXIST rather than overwrite), then removed either way.
 */
async function writePlan(target: string, contents: string): Promise<void> {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(temp, "wx", 0o600).catch((err: unknown) => {
    throw new AuditError("plan-write-failed", systemCode(err));
  });
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await link(temp, target);
  } catch (err) {
    const code = systemCode(err);
    throw new AuditError(
      code === "EEXIST" ? "plan-path-exists" : "plan-write-failed",
      code,
    );
  } finally {
    await unlink(temp).catch(() =>
      progress("could not remove the temporary plan file"),
    );
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new AuditError("database-url-not-set");
  const connectionString = localDatabaseUrl(databaseUrl);
  // Fail before the database is touched; the exclusive link below still decides.
  const planExists =
    args.plan !== null &&
    (await lstat(args.plan).then(
      () => true,
      () => false,
    ));
  if (planExists) throw new AuditError("plan-path-exists");
  const planFile = args.plan === null ? null : await planTarget(args.plan);

  const key = buildDailySessionKey(
    DEFAULT_PREFIX,
    new Date(`${args.date}T00:00:00.000Z`),
    EXPECTED_PLATFORM,
  );

  progress(`reading database for ${args.date}`);
  const db = await readDatabase(connectionString, key, args.date);
  progress(
    `database closed: ${db.sourceRows.length} source object(s), ${db.factRows.length} stored row(s)`,
  );

  const stored =
    db.sourceRows.length === 1 ? toStoredSource(db.sourceRows[0]) : null;
  const storedRows = db.factRows.map(toStoredRow);
  const file = stored ? await readFileEvidence(args, storedRows) : null;

  const rows = storedRows.map((row) => ({
    stored: row,
    result: classifyReplay(row, file?.sightings.get(replayIdentity(row)) ?? []),
  }));

  let holdReasons = [
    db.sourceRows.length === 0
      ? "source-object-not-found"
      : "source-object-not-unique",
  ];
  let source: AuditSource | null = null;
  if (stored && file) {
    holdReasons = verifySource({
      ...stored,
      ...file,
      date: args.date,
    }).holdReasons;
    source = {
      sourceObjectId: stored.id,
      status: stored.status,
      dataset: stored.dataset,
      etag: normalizeEtag(stored.storedEtag),
      rowCount: stored.rowCount,
      importedRows: stored.importedRows,
      skippedRows: stored.skippedRows,
      failedRows: stored.failedRows,
      storedSizeBytes: stored.storedSizeBytes,
      fileBytes: file.fileBytes,
      fileMd5: file.fileMd5,
      fileSha256: file.fileSha256,
      rowsScanned: file.rowsScanned,
      rowsAccepted: file.rowsAccepted,
      rowsRejected: file.rowsRejected,
      lastImportedAt:
        stored.lastImportedAtMs === null
          ? null
          : new Date(stored.lastImportedAtMs).toISOString(),
    };
  }

  let planPath: string | null = null;
  if (holdReasons.length === 0 && source && planFile) {
    const plan = buildPlan({
      generatedAt: new Date().toISOString(),
      date: args.date,
      bucket: DEFAULT_BUCKET,
      key,
      source,
      rows,
    });
    await writePlan(planFile, `${JSON.stringify(plan, null, 2)}\n`);
    planPath = args.plan;
    progress(`plan written: ${plan.entries.length} entries`);
  }

  const summary = buildSummary({
    date: args.date,
    holdReasons,
    source,
    results: rows.map((row) => row.result),
    planPath,
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exitCode = summary.status === "ok" ? 0 : 2;
}

// Fail closed: anything that ends the process early exits 1.
process.exitCode = 1;
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err: unknown) => {
    reportError(err);
    process.exit(1);
  });
}
main().catch(reportError);
