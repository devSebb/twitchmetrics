import { Prisma } from "@twitchmetrics/database";

export type CreatorQuery = {
  /** Trimmed, leading "@"s dropped, lowercased, whitespace runs as one space. */
  norm: string;
  /** `norm` written together. */
  joined: string;
  /** `norm` with everything but a-z and 0-9 dropped. */
  alnum: string;
  /** Spellings a slug, current or renamed, could have. */
  slugs: string[];
  /** Spellings a stored handle could have, compared in lowercase. */
  handles: string[];
};

const unique = (values: string[]) => [...new Set(values)];

/** `value` as a LIKE pattern that matches it literally (backslash escape). */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * A typed query, in the spellings it is looked up by.
 *
 * Everything here is lowercase, and creatorSearchSql builds its parameters
 * from nothing else: results are cached under the lowercased query, so
 * "TestUserABC" and "testuserabc" have to run the same search.
 *
 * `alnum` is the name with only a-z and 0-9 kept, which is how "hand of
 * blood" and "HandOfBlood" are the same name. ASCII only, because that is
 * the one character class JavaScript and Postgres agree on whatever the
 * database locale; a name with no such character has no `alnum`.
 */
export function normalizeCreatorQuery(query: string): CreatorQuery {
  const norm = query
    .trim()
    .replace(/^@+/, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  const joined = norm.replace(/ /g, "");
  return {
    norm,
    joined,
    alnum: norm.replace(/[^a-z0-9]/g, ""),
    slugs: unique([norm, joined, norm.replace(/ /g, "-")]),
    handles: unique([norm, joined, `@${norm}`, `@${joined}`]),
  };
}

/**
 * Unmerged profiles that own a platform account with the typed handle.
 *
 * `lower(pa."platformUsername")` has to stay written exactly so: it is the
 * expression of PlatformAccount_lower_platformUsername_idx (migration
 * 20261214000000), and without that index every search reads the whole
 * account table.
 */
function handleOwnerIdsSql(q: CreatorQuery): Prisma.Sql {
  return Prisma.sql`ARRAY(
      SELECT hp.id
      FROM "PlatformAccount" pa
      JOIN "CreatorProfile" hp ON hp.id = pa."creatorProfileId"
      WHERE lower(pa."platformUsername") IN (${Prisma.join(q.handles)})
        AND hp."mergedIntoId" IS NULL
    )`;
}

/**
 * Profiles the typed name leads to: it is the slug of a profile merged into
 * them, a slug they were renamed from (SlugRedirect), or a handle left on a
 * profile merged into them. One hop, as resolveCreatorSlug follows it, so a
 * merged name ("zackrawrr") finds its creator ("asmongold").
 */
function aliasIdsSql(q: CreatorQuery): Prisma.Sql {
  const slugs = Prisma.join(q.slugs);
  return Prisma.sql`ARRAY(
      SELECT sp."mergedIntoId"
      FROM "CreatorProfile" sp
      WHERE sp.slug IN (${slugs})
        AND sp."mergedIntoId" IS NOT NULL
      UNION
      SELECT COALESCE(rp."mergedIntoId", rp.id)
      FROM "SlugRedirect" sr
      JOIN "CreatorProfile" rp ON rp.id = sr."creatorProfileId"
      WHERE sr."oldSlug" IN (${slugs})
      UNION
      SELECT hp."mergedIntoId"
      FROM "PlatformAccount" pa
      JOIN "CreatorProfile" hp ON hp.id = pa."creatorProfileId"
      WHERE lower(pa."platformUsername") IN (${Prisma.join(q.handles)})
        AND hp."mergedIntoId" IS NOT NULL
    )`;
}

const ORDER_BY = Prisma.sql`relevance DESC, cp."totalFollowers" DESC, cp.id`;

/**
 * How a creator (alias `cp`) is matched against a typed query.
 *
 * A handle is one word ("handofblood") while people type the name with
 * spaces ("hand of blood"), so a spaced query is also tried written together.
 * Without that, on 2026-12-02 "hand of blood" put HandOfBlood (9.5M
 * followers) fourth, behind three small channels that happen to contain the
 * separate words.
 *
 * `relevance` is the first of these the profile meets:
 *   1.0  the typed name is its slug
 *   0.9  it owns a platform account with that handle
 *   0.8  the name leads to it through a merge or a renamed slug
 *   0.7  the name is its display name
 *   0.6  the same, comparing letters and digits only (see `alnum`)
 *   0.5  at most: half its trigram similarity to the name
 * so the profile at /creator/rubius comes before any other profile named
 * "Rubius", whatever their followers, and both before a resemblance.
 *
 * The two id lists are arrays rather than `IN (SELECT ...)`: the lookups run
 * once, do not refer to `cp`, and `cp.id = ANY(array)` is a primary-key
 * condition that can be OR-ed with the slug and trigram branches. They can
 * hold a stub's id only through a merge chain, and every caller's WHERE
 * drops stubs.
 */
export function creatorSearchSql(query: string): {
  /** WHERE condition. */
  matches: Prisma.Sql;
  /** 0..1, higher is closer: see the list above. */
  relevance: Prisma.Sql;
  /** ORDER BY for a query that selects `relevance` under that name. */
  orderBy: Prisma.Sql;
} {
  const q = normalizeCreatorQuery(query);
  if (q.joined.length === 0) {
    return {
      matches: Prisma.sql`FALSE`,
      relevance: Prisma.sql`0::real`,
      orderBy: ORDER_BY,
    };
  }

  const slugs = Prisma.join(q.slugs);
  const spaced = q.joined !== q.norm;
  const resembles = spaced
    ? Prisma.sql`cp."searchText" % ${q.norm}
        OR cp."searchText" ILIKE '%' || ${escapeLike(q.norm)} || '%'
        OR cp."searchText" % ${q.joined}
        OR cp."searchText" ILIKE '%' || ${escapeLike(q.joined)} || '%'`
    : Prisma.sql`cp."searchText" % ${q.norm}
        OR cp."searchText" ILIKE '%' || ${escapeLike(q.norm)} || '%'`;
  const similarity = spaced
    ? Prisma.sql`GREATEST(
          similarity(cp."searchText", ${q.norm}),
          similarity(cp."searchText", ${q.joined})
        )`
    : Prisma.sql`similarity(cp."searchText", ${q.norm})`;
  const sameLettersAndDigits =
    q.alnum.length > 0
      ? Prisma.sql`WHEN regexp_replace(lower(cp."displayName"), '[^a-z0-9]', '', 'g') = ${q.alnum}
          THEN 0.6::real`
      : Prisma.empty;

  return {
    matches: Prisma.sql`(
        cp.slug IN (${slugs})
        OR cp.id = ANY(${handleOwnerIdsSql(q)})
        OR cp.id = ANY(${aliasIdsSql(q)})
        OR ${resembles}
      )`,
    relevance: Prisma.sql`CASE
        WHEN cp.slug IN (${slugs}) THEN 1.0::real
        WHEN cp.id = ANY(${handleOwnerIdsSql(q)}) THEN 0.9::real
        WHEN cp.id = ANY(${aliasIdsSql(q)}) THEN 0.8::real
        WHEN lower(cp."displayName") = ${q.norm} THEN 0.7::real
        ${sameLettersAndDigits}
        ELSE (0.5 * ${similarity})::real
      END`,
    orderBy: ORDER_BY,
  };
}
