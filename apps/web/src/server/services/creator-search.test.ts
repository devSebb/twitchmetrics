import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Prisma } from "@twitchmetrics/database";
import {
  creatorSearchSql,
  escapeLike,
  normalizeCreatorQuery,
} from "./creator-search";

const flat = (sql: Prisma.Sql) => sql.sql.replace(/\s+/g, " ");

const LOWER_USERNAME_INDEX_MIGRATION = fileURLToPath(
  new URL(
    "../../../../../packages/database/prisma/migrations/20261214000000_platform_account_lower_username_idx/migration.sql",
    import.meta.url,
  ),
);

describe("creator search", () => {
  it("runs the same search however a handle is typed", () => {
    const plain = normalizeCreatorQuery("testuserabc");
    expect(plain).toEqual({
      norm: "testuserabc",
      joined: "testuserabc",
      alnum: "testuserabc",
      slugs: ["testuserabc"],
      handles: ["testuserabc", "@testuserabc"],
    });

    const sql = creatorSearchSql("testuserabc");
    for (const typed of ["@TestUserABC", "TESTUSERABC", " @@testUserAbc "]) {
      expect(normalizeCreatorQuery(typed)).toEqual(plain);
      expect(creatorSearchSql(typed).matches.values).toEqual(
        sql.matches.values,
      );
      expect(creatorSearchSql(typed).relevance.values).toEqual(
        sql.relevance.values,
      );
    }
  });

  it("reads a spaced name and the name written together as one name", () => {
    const spaced = normalizeCreatorQuery("Hand Of  Blood");
    expect(spaced).toEqual({
      norm: "hand of blood",
      joined: "handofblood",
      alnum: "handofblood",
      slugs: ["hand of blood", "handofblood", "hand-of-blood"],
      handles: [
        "hand of blood",
        "handofblood",
        "@hand of blood",
        "@handofblood",
      ],
    });
    const together = normalizeCreatorQuery("handofblood");
    expect(together.joined).toBe(spaced.joined);
    expect(together.alnum).toBe(spaced.alnum);

    for (const typed of ["Hand Of  Blood", "handofblood"]) {
      expect(creatorSearchSql(typed).relevance.values).toContain("handofblood");
    }
    expect(creatorSearchSql("Hand Of  Blood").matches.values.slice(-4)).toEqual(
      ["hand of blood", "hand of blood", "handofblood", "handofblood"],
    );
  });

  it("matches % and _ as the characters they are", () => {
    expect(escapeLike("50%_off\\")).toBe("50\\%\\_off\\\\");

    // The last two values: the trigram operand, then the ILIKE pattern.
    expect(creatorSearchSql("%").matches.values.slice(-2)).toEqual([
      "%",
      "\\%",
    ]);
    expect(creatorSearchSql("_").matches.values.slice(-2)).toEqual([
      "_",
      "\\_",
    ]);
    expect(creatorSearchSql("a_b c%").matches.values.slice(-4)).toEqual([
      "a_b c%",
      "a\\_b c\\%",
      "a_bc%",
      "a\\_bc\\%",
    ]);
  });

  it("ranks slug, handle, alias, display name, normalized name, then resemblance", () => {
    const { relevance, orderBy } = creatorSearchSql("Hand Of  Blood");
    const text = flat(relevance);
    const arms = [
      "WHEN cp.slug IN (?,?,?) THEN 1.0::real",
      "WHEN cp.id = ANY(ARRAY( SELECT hp.id ",
      ") THEN 0.9::real",
      'WHEN cp.id = ANY(ARRAY( SELECT sp."mergedIntoId" ',
      ") THEN 0.8::real",
      'WHEN lower(cp."displayName") = ? THEN 0.7::real',
      `WHEN regexp_replace(lower(cp."displayName"), '[^a-z0-9]', '', 'g') = ? THEN 0.6::real`,
      'ELSE (0.5 * GREATEST( similarity(cp."searchText", ?), similarity(cp."searchText", ?) ))::real END',
    ];
    const positions = arms.map((arm) => text.indexOf(arm));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(text.match(/\b(WHEN|ELSE)\b/g)).toHaveLength(6);

    expect(relevance.values.slice(-4)).toEqual([
      "hand of blood",
      "handofblood",
      "hand of blood",
      "handofblood",
    ]);
    expect(orderBy.sql).toBe('relevance DESC, cp."totalFollowers" DESC, cp.id');
  });

  it("looks handles up through the lower(platformUsername) index, once", () => {
    const text = flat(creatorSearchSql("testuserabc").matches);
    expect(text).toContain('lower(pa."platformUsername") IN (');
    expect(text).not.toContain("EXISTS");
    expect(text).not.toContain("IN (SELECT");
    // The lookups do not refer to the row being matched.
    expect(text.match(/\bcp\.\S+/g)).toEqual([
      "cp.slug",
      "cp.id",
      "cp.id",
      'cp."searchText"',
      'cp."searchText"',
    ]);

    const migration = readFileSync(LOWER_USERNAME_INDEX_MIGRATION, "utf8");
    expect(migration).toContain(
      'ON "PlatformAccount" (lower("platformUsername"));',
    );
  });

  it("matches nothing when nothing was typed", () => {
    for (const typed of ["@", "  "]) {
      const { matches, relevance } = creatorSearchSql(typed);
      expect(matches.sql).toBe("FALSE");
      expect(matches.values).toEqual([]);
      expect(relevance.sql).toBe("0::real");
    }
  });
});
