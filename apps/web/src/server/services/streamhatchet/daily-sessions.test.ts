import { Readable } from "node:stream";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { upsertStreamSessionFacts } from "@twitchmetrics/core/rollups";
import { prisma } from "@twitchmetrics/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestStreamHatchetDailySessionObject } from "./daily-sessions";

vi.mock("@twitchmetrics/database", () => ({
  Prisma: { JsonNull: null },
  prisma: {
    platformAccount: { findMany: vi.fn() },
    streamSessionFact: { deleteMany: vi.fn() },
    streamHatchetSourceObject: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
    },
  },
}));

// Real grouping; the writes are only observed.
vi.mock("@twitchmetrics/core/rollups", async () => {
  const { assertCompleteTwitchFile, collectTwitchSessions } =
    await vi.importActual<
      typeof import("../../../../../../packages/core/src/rollups/twitch-sessions")
    >("../../../../../../packages/core/src/rollups/twitch-sessions");
  return {
    assertCompleteTwitchFile,
    collectTwitchSessions,
    upsertStreamSessionFacts: vi.fn(),
    recomputeRollups: vi.fn(),
    recomputeCreatorRollups: vi.fn(),
  };
});

const HEADER =
  "user_id,username,video_id,stream_begins,stream_ends,minutes_watched,airtime_minutes,average_viewers,peak_viewers,primary_game,session_title\n";
const row = (game: string) =>
  `1,streamer,v1,1760000000,1760003600,600,60,10,20,${game},"Pokémon, ""live"""\n`;
const VALID = HEADER + row("Chess") + row("Art");

function serve(
  csv: string,
  { contentLength = Buffer.byteLength(csv), getError }: ServeOptions = {},
) {
  vi.spyOn(S3Client.prototype, "send").mockImplementation((async (
    command: unknown,
  ) => {
    if (!(command instanceof GetObjectCommand)) {
      return { ETag: '"new"', ContentLength: contentLength };
    }
    expect(command.input.IfMatch).toBe('"new"');
    if (getError) throw getError;
    return {
      ContentLength: contentLength,
      Body: Readable.from(csv ? [Buffer.from(csv)] : []),
    };
  }) as never);
}

type ServeOptions = { contentLength?: number; getError?: Error };

const run = (options: { force?: boolean; matchedOnly?: boolean } = {}) =>
  ingestStreamHatchetDailySessionObject({
    bucket: "test-bucket",
    prefix: "test-prefix",
    platform: "twitch",
    date: new Date("2026-10-09T00:00:00Z"),
    matchedOnly: false,
    skipRollups: true,
    ...options,
  });

const sourceUpdates = () =>
  vi
    .mocked(prisma.streamHatchetSourceObject.update)
    .mock.calls.map(([args]) => args.data);

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(prisma.platformAccount.findMany).mockResolvedValue([]);
  vi.mocked(prisma.streamHatchetSourceObject.findUnique).mockResolvedValue({
    id: "source-1",
    etag: "old",
    status: "completed",
    lastImportedAt: new Date("2026-10-10T00:00:00Z"),
    importedRows: 1,
    rowCount: 2,
    metadata: { importMode: "full" },
  } as never);
  vi.mocked(prisma.streamHatchetSourceObject.upsert).mockResolvedValue({
    id: "source-1",
  } as never);
  vi.mocked(upsertStreamSessionFacts).mockResolvedValue({
    inserted: 1,
    updated: 0,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ingestStreamHatchetDailySessionObject — restated Twitch file", () => {
  it.each<[string, string, ServeOptions]>([
    ["the GET fails", VALID, { getError: new Error("GET failed") }],
    ["the final quoted field is truncated", `${VALID}2,other,"v2`, {}],
    ["a row is malformed", `${VALID}2,other,v2\n`, {}],
    ["the file is empty", "", {}],
    ["a valid file has lost rows since last time", HEADER + row("Chess"), {}],
    [
      "the body is shorter than its known size",
      VALID,
      { contentLength: Buffer.byteLength(VALID) + 1 },
    ],
  ])(
    "keeps stored facts and stays retryable when %s",
    async (_case, csv, options) => {
      serve(csv, options);

      await expect(run({ force: true })).rejects.toThrow();
      await expect(run()).rejects.toThrow();

      expect(prisma.streamSessionFact.deleteMany).not.toHaveBeenCalled();
      expect(upsertStreamSessionFacts).not.toHaveBeenCalled();
      expect(sourceUpdates()).toEqual([
        expect.objectContaining({ status: "failed" }),
        expect.objectContaining({ status: "failed" }),
      ]);
      expect(sourceUpdates()[0]).not.toHaveProperty("lastImportedAt");
    },
  );

  it("upserts a session's two rows as one complete file without deleting", async () => {
    serve(VALID);

    await expect(run()).resolves.toMatchObject({
      scanned: 2,
      written: 1,
      updated: 1,
      skipped: 0,
      failed: 0,
    });

    expect(prisma.streamSessionFact.deleteMany).not.toHaveBeenCalled();
    expect(upsertStreamSessionFacts).toHaveBeenCalledExactlyOnceWith(
      prisma,
      [
        expect.objectContaining({
          platformVideoId: "v1",
          sessionTitle: 'Pokémon, "live"',
          allGameNames: ["Art", "Chess"],
        }),
      ],
      { completeFile: true },
    );
    expect(sourceUpdates()).toEqual([
      expect.objectContaining({
        status: "running",
        skippedRows: 0,
        lastImportedAt: expect.any(Date),
      }),
    ]);
  });

  it.each([
    ["matched", true],
    ["unmatched", false],
  ])(
    "keeps a user %s for the whole file when the account changes between batches",
    async (_case, matchedFirst) => {
      const account = {
        platformUserId: "1",
        platformUsername: "streamer",
        creatorProfile: { id: "creator-1", mergedIntoId: null },
      } as never;
      vi.mocked(prisma.platformAccount.findMany)
        .mockResolvedValueOnce(matchedFirst ? [account] : [])
        .mockResolvedValue(matchedFirst ? [] : [account]);
      // 1,000 rows fill a batch, so the session's second row is in the next.
      const others = Array.from({ length: 999 }, (_, i) =>
        row("Chess").replace("1,streamer,v1", `${i + 2},other${i},v${i + 2}`),
      );
      serve(HEADER + row("Chess") + others.join("") + row("Art"));

      await expect(run({ matchedOnly: true })).resolves.toMatchObject({
        scanned: 1001,
        matched: matchedFirst ? 2 : 0,
        written: matchedFirst ? 1 : 0,
      });

      expect(
        vi.mocked(upsertStreamSessionFacts).mock.calls.map(([, rows]) => rows),
      ).toEqual(
        matchedFirst
          ? [
              [
                expect.objectContaining({
                  creatorProfileId: "creator-1",
                  allGameNames: ["Art", "Chess"],
                }),
              ],
            ]
          : [],
      );
    },
  );

  it("deletes the object's previous facts only when forced", async () => {
    serve(VALID);

    await run({ force: true });

    expect(prisma.streamSessionFact.deleteMany).toHaveBeenCalledExactlyOnceWith(
      {
        where: { sourceObjectId: "source-1" },
      },
    );
    expect(upsertStreamSessionFacts).toHaveBeenCalledOnce();
  });
});
