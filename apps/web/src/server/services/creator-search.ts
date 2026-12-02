import { Prisma } from "@twitchmetrics/database";

/**
 * How a creator's `searchText` (alias `cp`) is matched against a typed query.
 *
 * A handle is one word ("handofblood") while people type the name with
 * spaces ("hand of blood"), so a spaced query is also tried written together.
 * Without that, on 2026-12-02 "hand of blood" put HandOfBlood (9.5M
 * followers) fourth, behind three small channels that happen to contain the
 * separate words.
 */
export function creatorSearchSql(query: string): {
  /** WHERE condition. */
  matches: Prisma.Sql;
  /** 0..1, higher is closer. */
  relevance: Prisma.Sql;
} {
  const joined = query.replace(/\s+/g, "");
  if (joined === query || joined.length === 0) {
    return {
      matches: Prisma.sql`(
        cp."searchText" % ${query}
        OR cp."searchText" ILIKE '%' || ${query} || '%'
      )`,
      relevance: Prisma.sql`similarity(cp."searchText", ${query})`,
    };
  }
  return {
    matches: Prisma.sql`(
      cp."searchText" % ${query}
      OR cp."searchText" ILIKE '%' || ${query} || '%'
      OR cp."searchText" % ${joined}
      OR cp."searchText" ILIKE '%' || ${joined} || '%'
    )`,
    relevance: Prisma.sql`GREATEST(
      similarity(cp."searchText", ${query}),
      similarity(cp."searchText", ${joined})
    )`,
  };
}
