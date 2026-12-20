import { createReadStream } from "node:fs";

/**
 * The lines of a scratch file DuckDB wrote (one JSON row per line), for
 * workers/streamhatchet-profile-game.ts. A missing file is an error, not
 * zero rows: the day it feeds is replaced whole, and an empty replacement
 * would publish a day without its rows. An empty file is zero rows.
 */
export async function* readLines(path: string): AsyncGenerator<string> {
  // A line split over chunks is kept in pieces and joined once.
  let pending: string[] = [];
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    const text = chunk as string;
    let start = 0;
    for (
      let end = text.indexOf("\n");
      end !== -1;
      end = text.indexOf("\n", start)
    ) {
      pending.push(text.slice(start, end));
      const line = pending.join("");
      pending = [];
      if (line.trim()) yield line;
      start = end + 1;
    }
    pending.push(text.slice(start));
  }
  const last = pending.join("");
  if (last.trim()) yield last;
}

/** Streams path, maps each line to a row, inserts in batches. */
export async function insertJsonLines<Row, Data>(
  path: string,
  map: (row: Row) => Data,
  insert: (data: Data[]) => Promise<{ count: number }>,
  batchSize: number,
): Promise<number> {
  let batch: Data[] = [];
  let written = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const data = batch;
    batch = [];
    written += (await insert(data)).count;
  };
  for await (const line of readLines(path)) {
    batch.push(map(JSON.parse(line) as Row));
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  return written;
}
