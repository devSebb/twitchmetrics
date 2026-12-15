import type { Prisma } from "@twitchmetrics/database";

/**
 * One row per Twitch session and export file.
 *
 * A Twitch export can list one session several times: once per category, with
 * the same video id and the same begin and end. Nothing in a single row says
 * whether it is the whole session or one category of it, so that is never
 * guessed from its airtime: the rows of the file are put together here, before
 * anything is written.
 *
 *   one row                        = passed through untouched
 *   the same numbers, other labels = those numbers once, with every game
 *   different numbers              = one row made of all of them, marked
 *                                    CATEGORY_GROUP
 *
 * The result does not depend on the order of the rows. Other platforms, other
 * aggregations and rows without a video id pass through.
 */

type StreamFactInput = Prisma.StreamSessionFactCreateManyInput;

/**
 * StreamSessionFact.aggregation of a row made of several category rows. The
 * export itself only says "basic". It tells the upsert (./facts) that rows of
 * the same day can be a part of the stored row, not a new version of it.
 */
export const CATEGORY_GROUP = "basic:categories";

/** The numbers a sighting reports. */
export const SESSION_METRICS = [
  "airtimeMinutes",
  "minutesWatched",
  "averageViewers",
  "averageViewersGlobal",
  "peakViewers",
  "peakViewersAt",
  "sessionViews",
] as const satisfies readonly (keyof StreamFactInput)[];

/** What is remembered of an exported row: its numbers and labels, no JSON. */
type Part = {
  airtimeMinutes: number;
  minutesWatched: bigint;
  averageViewers: number;
  averageViewersGlobal: number | null;
  peakViewers: number;
  /** Epoch milliseconds. */
  peakViewersAt: number | null;
  sessionViews: bigint | null;
  primaryGameName: string | null;
  games: string[];
  bestRank: number | null;
  averageRank: number | null;
  worstRank: number | null;
  rowHash: string;
};

const time = (value: string | Date) => new Date(value).getTime();

function groupKey(fact: StreamFactInput): string | null {
  if (
    fact.platform !== "twitch" ||
    !fact.platformVideoId ||
    (fact.aggregation ?? "basic") !== "basic"
  ) {
    return null;
  }
  return JSON.stringify([
    fact.source ?? "streamhatchet",
    fact.sourceObjectId,
    time(fact.partitionDate),
    fact.platformUserId,
    fact.platformVideoId,
    time(fact.streamBeginsAt),
    time(fact.streamEndsAt),
  ]);
}

function toPart(fact: StreamFactInput): Part {
  return {
    airtimeMinutes: fact.airtimeMinutes,
    minutesWatched: BigInt(fact.minutesWatched),
    averageViewers: fact.averageViewers,
    averageViewersGlobal: fact.averageViewersGlobal ?? null,
    peakViewers: fact.peakViewers,
    peakViewersAt: fact.peakViewersAt ? time(fact.peakViewersAt) : null,
    sessionViews: fact.sessionViews == null ? null : BigInt(fact.sessionViews),
    primaryGameName: fact.primaryGameName ?? null,
    games: (fact.allGameNames as string[] | undefined) ?? [],
    bestRank: fact.bestRank ?? null,
    averageRank: fact.averageRank ?? null,
    worstRank: fact.worstRank ?? null,
    rowHash: fact.rowHash,
  };
}

const metricsKey = (part: Part) =>
  SESSION_METRICS.map((metric) => String(part[metric])).join("|");

const labelsKey = (part: Part) =>
  JSON.stringify([
    part.primaryGameName,
    part.games,
    part.bestRank,
    part.averageRank,
    part.worstRank,
    part.rowHash,
  ]);

const compare = <T extends number | bigint | string>(a: T, b: T) =>
  a < b ? -1 : a > b ? 1 : 0;

/** Longest first. The rest only makes the order total. */
function byWeight(a: Part, b: Part): number {
  return (
    compare(b.airtimeMinutes, a.airtimeMinutes) ||
    compare(b.minutesWatched, a.minutesWatched) ||
    compare(metricsKey(a), metricsKey(b)) ||
    Number(a.primaryGameName === null) - Number(b.primaryGameName === null) ||
    compare(labelsKey(a), labelsKey(b))
  );
}

const known = <T>(values: (T | null)[]): T[] =>
  values.filter((value): value is T => value !== null);

/**
 * The session's numbers from its category rows, as the upsert merges two
 * sightings: airtime is the span, the average is weighted by the airtime each
 * row reported, watch time follows from both, peak and views are the highest.
 */
function combine(
  parts: Part[],
  fact: StreamFactInput,
): Pick<StreamFactInput, (typeof SESSION_METRICS)[number]> {
  const spanMinutes =
    (time(fact.streamEndsAt) - time(fact.streamBeginsAt)) / 60_000;
  const airtimeMinutes = Math.max(1, Math.round(spanMinutes));

  const weight = parts.reduce((sum, part) => sum + part.airtimeMinutes, 0);
  const averageViewers =
    weight > 0
      ? parts.reduce(
          (sum, part) => sum + part.averageViewers * part.airtimeMinutes,
          0,
        ) / weight
      : Math.max(...parts.map((part) => part.averageViewers));

  const peakViewers = Math.max(...parts.map((part) => part.peakViewers));
  // Two rows can share the peak: the first moment it was reached.
  const peakTimes = known(
    parts
      .filter((part) => part.peakViewers === peakViewers)
      .map((part) => part.peakViewersAt),
  );
  const views = known(parts.map((part) => part.sessionViews));

  return {
    airtimeMinutes,
    minutesWatched: BigInt(Math.round(averageViewers * airtimeMinutes)),
    averageViewers,
    averageViewersGlobal:
      known(parts.map((part) => part.averageViewersGlobal))[0] ?? null,
    peakViewers,
    peakViewersAt:
      peakTimes.length > 0 ? new Date(Math.min(...peakTimes)) : null,
    sessionViews:
      views.length > 0 ? views.reduce((a, b) => (b > a ? b : a)) : null,
  };
}

/** The one row made of all the rows a file has for a session. */
function toSession(fact: StreamFactInput, rows: Part[]): StreamFactInput {
  const parts = [...rows].sort(byWeight);
  const distinct = parts.filter(
    (part, index) =>
      index === 0 || metricsKey(part) !== metricsKey(parts[index - 1]!),
  );
  const best = known(parts.map((part) => part.bestRank));
  const worst = known(parts.map((part) => part.worstRank));

  return {
    ...fact,
    ...(distinct.length > 1
      ? { ...combine(distinct, fact), aggregation: CATEGORY_GROUP }
      : {}),
    primaryGameName:
      known(parts.map((part) => part.primaryGameName))[0] ?? null,
    allGameNames: [
      ...new Set(
        parts.flatMap((part) => [
          ...known([part.primaryGameName]),
          ...part.games,
        ]),
      ),
    ].sort(),
    bestRank: best.length > 0 ? Math.min(...best) : null,
    averageRank: known(parts.map((part) => part.averageRank))[0] ?? null,
    worstRank: worst.length > 0 ? Math.max(...worst) : null,
    rowHash: parts[0]!.rowHash,
  };
}

/**
 * Collects the rows of one file and returns each Twitch session once. An
 * importer adds the whole file before it writes anything: only then is it
 * known that a session has no more rows.
 *
 * One full row is kept per session, its longest, for the title, names, logo
 * and JSON columns; of any other row only the numbers and labels.
 */
export function collectTwitchSessions() {
  const sessions: { fact: StreamFactInput; parts: Part[] | null }[] = [];
  const byKey = new Map<string, (typeof sessions)[number]>();
  let rowCount = 0;

  return {
    add(fact: StreamFactInput): void {
      rowCount++;
      const key = groupKey(fact);
      const session = key === null ? undefined : byKey.get(key);
      if (!session) {
        const added = { fact, parts: null };
        sessions.push(added);
        if (key !== null) byKey.set(key, added);
        return;
      }
      const part = toPart(fact);
      const longest = toPart(session.fact);
      session.parts ??= [longest];
      session.parts.push(part);
      if (byWeight(part, longest) < 0) session.fact = fact;
    },
    /** Rows added, of which a session can have several. */
    rowCount: () => rowCount,
    sessions: (): StreamFactInput[] =>
      sessions.map(({ fact, parts }) =>
        parts ? toSession(fact, parts) : fact,
      ),
  };
}

/**
 * A re-export under this share of the rows last imported from the same object
 * is a truncation, not a correction: Stream Hatchet replaced full Twitch days
 * (~85k rows) with ~14k-row files on 2026-10-07 and 10-16.
 */
export const REGENERATED_MIN_ROW_SHARE = 0.95;

/**
 * A Twitch session's rows only add up when none is missing, and they replace
 * what is stored. Throws unless the file read is the object S3 described, read
 * to its end with every row accepted, and not much smaller than the last
 * import of it.
 */
export function assertCompleteTwitchFile(input: {
  key: string;
  /** The object's size from HEAD (must be known), then from GET if given. */
  sizes: (number | bigint | null | undefined)[];
  /** The object's ETag from HEAD and from GET, where both are known. */
  etags?: (string | null | undefined)[];
  bytesRead: number;
  rowsScanned: number;
  rowsRejected: number;
  /** Rows S3 counted in the object, if it could. */
  expectedRows?: number | null | undefined;
  /** Rows last imported from the object; null skips that comparison. */
  previousRows?: number | null | undefined;
}): void {
  const { sizes, etags = [], bytesRead, rowsScanned } = input;
  const read = BigInt(bytesRead);
  const problems = [
    (sizes[0] == null ||
      sizes.some((size) => size != null && BigInt(size) !== read)) &&
      `read ${bytesRead} bytes of ${sizes.map((size) => size ?? "an unknown size").join(" / ")}`,
    etags[0] && etags[1] && etags[0] !== etags[1] && "ETag changed",
    rowsScanned === 0 && "no rows",
    input.rowsRejected > 0 && `${input.rowsRejected} rows rejected`,
    input.expectedRows != null &&
      input.expectedRows !== rowsScanned &&
      `${rowsScanned} rows read of ${input.expectedRows}`,
    input.previousRows != null &&
      input.previousRows > 0 &&
      rowsScanned < input.previousRows * REGENERATED_MIN_ROW_SHARE &&
      `${rowsScanned} rows, last import had ${input.previousRows}`,
  ].filter(Boolean);
  if (problems.length > 0) {
    throw new Error(
      `Incomplete Twitch file ${input.key}, no facts changed: ${problems.join("; ")}`,
    );
  }
}
