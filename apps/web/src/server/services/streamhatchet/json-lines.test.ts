import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { insertJsonLines, readLines } from "./json-lines";

/**
 * The scratch files workers/streamhatchet-profile-game.ts inserts inside the
 * transaction that replaces a day: a missing one must fail the day (the
 * transaction rolls back and the old day stays), not count as no rows.
 */
describe("insertJsonLines", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "json-lines-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a missing file fails, and nothing is inserted", async () => {
    const insert = vi.fn(async (rows: unknown[]) => ({ count: rows.length }));
    await expect(
      insertJsonLines(join(dir, "cd.json"), (row) => row, insert, 2),
    ).rejects.toThrow(/ENOENT/);
    expect(insert).not.toHaveBeenCalled();
  });

  it("an empty export (DuckDB writes an empty file for no rows) is zero rows", async () => {
    writeFileSync(join(dir, "empty.json"), "");
    const insert = vi.fn(async (rows: unknown[]) => ({ count: rows.length }));
    await expect(
      insertJsonLines(join(dir, "empty.json"), (row) => row, insert, 2),
    ).resolves.toBe(0);
    expect(insert).not.toHaveBeenCalled();
  });

  it("inserts every line in batches", async () => {
    writeFileSync(
      join(dir, "rows.json"),
      ['{"a":1}', '{"a":2}', "", '{"a":3}'].join("\n"),
    );
    const insert = vi.fn(async (rows: unknown[]) => ({ count: rows.length }));
    await expect(
      insertJsonLines(join(dir, "rows.json"), (row) => row, insert, 2),
    ).resolves.toBe(3);
    expect(insert.mock.calls).toEqual([[[{ a: 1 }, { a: 2 }]], [[{ a: 3 }]]]);
  });
});

describe("readLines", () => {
  it("joins a line read in many chunks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "json-lines-"));
    try {
      // Far longer than a read chunk (64 KiB).
      const long = "x".repeat(300_000);
      writeFileSync(join(dir, "long.json"), `${long}\nshort\n${long}`);
      const lines: string[] = [];
      for await (const line of readLines(join(dir, "long.json"))) {
        lines.push(line);
      }
      expect(lines.map((line) => line.length)).toEqual([300_000, 5, 300_000]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
