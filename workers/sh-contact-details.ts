/**
 * Creator details from Stream Hatchet's contacts, and the channel a header
 * shows per platform.
 *
 * WHY (BI check of 2026-12-04, 23 creators side by side): Stream Hatchet's
 * social export carries each creator's name, country, language and gender
 * (public.contacts), and BI's creator header shows them. Of 708,600 listed
 * creators linked to a contact, our page showed another name on 111,588
 * (the platform login "caseoh_" where BI says "CaseOh"), no country on
 * 41,823 although the contact has one, and no language on 496,786. 9,391
 * YouTube channels showed their channel id ("@UCSJ4gk...") as the handle,
 * though the export has it ("@lofigirl"). And a few creators showed a small
 * channel of theirs as the platform's main one: HasanAbi's YouTube was
 * "@msvaleriechaostoo" (119 subscribers) next to the 2.06M of @hasanabi.
 *
 * WHAT, per listed creator whose channels belong to exactly one contact:
 *  - name: the contact's name, unless the creator claimed the profile
 *    (BI's header shows the contact's name: "Auron" for auronplay,
 *    "elrubiusOMG" for rubius; 12 of 65 sampled names differed 2026-12-06);
 *  - country, language, gender: the contact's, where ours is empty. Also
 *    for a contact whose channels sit on several profiles (a second channel
 *    kept as its own profile, a split creator): the profile the 7/30/90-day
 *    file links the contact to, the one whose tiles show the contact's
 *    numbers (BI check 2026-12-06: asmongold, jynxzi, lofigirl had no
 *    language this way; 6 of 57 sampled languages);
 *  - YouTube handle: the export's @handle where ours is a channel id;
 *  - with --fix-channels: when the contact's biggest channel on a platform
 *    is 10x the one we show (and 100K+), the shown one has not streamed in
 *    30 days and no other profile holds the big one, the big one becomes the
 *    profile's channel and the small one moves to a hidden duplicate merged
 *    into the creator (how merges keep a second channel: its streams still
 *    count). Every other case is only reported.
 *
 * Dry run by default; --write backs up every row it changes (JSON in the
 * work dir) before changing it. Needs sp.parquet and contacts.parquet from
 * streamhatchet-ingest-social-profiles.ts in --work-dir.
 *
 * Usage:
 *   tsx workers/sh-contact-details.ts --work-dir <dir>
 *   tsx workers/sh-contact-details.ts --work-dir <dir> --write [--fix-channels]
 */
import { execFileSync } from "node:child_process";
import {
  closeSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { Prisma, PrismaClient, type Platform } from "@prisma/client";
import { recomputeCreatorAggregatesMany } from "@twitchmetrics/core/creator-aggregates";

const args = process.argv.slice(2);
const WRITE = args.includes("--write");
const FIX_CHANNELS = args.includes("--fix-channels");
/** Leave names alone (a contact name is often the person's real name). */
const SKIP_NAMES = args.includes("--skip-names");
const workDirIndex = args.indexOf("--work-dir");
const WORK = workDirIndex >= 0 ? args[workDirIndex + 1] : undefined;
if (!WORK) throw new Error("--work-dir is required");
const BATCH = 1000;

// The direct host with one connection, like sh-twitch-followers.ts: the run
// waits minutes on DuckDB between queries, and a pooled connection left idle
// that long hung the first local run (2026-12-04).
const directUrl = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
const prisma = directUrl
  ? new PrismaClient({
      datasources: {
        db: {
          url: `${directUrl}${directUrl.includes("?") ? "&" : "?"}connection_limit=1`,
        },
      },
    })
  : new PrismaClient();

/** A dropped connection is retried (it happened on the first run). */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !/Server has closed the connection|Can't reach database server|Timed out fetching|connection pool|ECONNRESET/i.test(
          message,
        ) ||
        attempt > 5
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

function log(msg: string, data?: unknown) {
  console.log(
    `[${new Date().toISOString()}] [sh-contact-details] ${msg}${
      data === undefined
        ? ""
        : ` ${JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`
    }`,
  );
}

function duckdb(sql: string) {
  execFileSync("duckdb", ["-c", sql], {
    stdio: ["ignore", "ignore", "inherit"],
  });
}

/** Rows of a CSV file; quoted fields may hold commas, quotes and line breaks. */
function readCsv(path: string): Record<string, string>[] {
  const text = readFileSync(path, "utf8");
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cur);
      cur = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((c) => c !== "")) rows.push(row);
  const header = rows[0] ?? [];
  return rows
    .slice(1)
    .map((cells) =>
      Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])),
    );
}

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** ISO 639-2 (Stream Hatchet) to the 639-1 code languageLabel reads. */
const LANG_2: Record<string, string> = {
  eng: "en",
  spa: "es",
  por: "pt",
  rus: "ru",
  fra: "fr",
  fre: "fr",
  deu: "de",
  ger: "de",
  ita: "it",
  jpn: "ja",
  kor: "ko",
  zho: "zh",
  chi: "zh",
  ara: "ar",
  tur: "tr",
  pol: "pl",
  nld: "nl",
  dut: "nl",
  ind: "id",
  tha: "th",
  vie: "vi",
  hin: "hi",
  ukr: "uk",
  swe: "sv",
  ces: "cs",
  cze: "cs",
  ron: "ro",
  rum: "ro",
  hun: "hu",
  ell: "el",
  gre: "el",
  heb: "he",
  fin: "fi",
  dan: "da",
  nor: "no",
  nob: "nb",
  msa: "ms",
  may: "ms",
  fil: "fil",
  tgl: "tl",
  cat: "ca",
  bul: "bg",
  srp: "sr",
  hrv: "hr",
  slk: "sk",
  slo: "sk",
  lit: "lt",
  lav: "lv",
  est: "et",
  fas: "fa",
  per: "fa",
  urd: "ur",
  ben: "bn",
  tam: "ta",
  tel: "te",
  mar: "mr",
  // Added 2026-12-05 (5,294 contacts had a code missing here). Codes that
  // look like language-detection noise are left out on purpose: sun
  // (Sundanese, 237,840 contacts, mostly without a country), war, min, che,
  // ceb, und, zxx; and hbs (Serbo-Croatian), which Intl names "Serbian
  // (Latin)" whatever the creator's country.
  cmn: "zh",
  yue: "zh",
  aze: "az",
  kaz: "kk",
  swa: "sw",
  uzb: "uz",
  sqi: "sq",
  alb: "sq",
  pus: "ps",
  mal: "ml",
  pan: "pa",
  pnb: "pa",
  glg: "gl",
  kir: "ky",
  hye: "hy",
  arm: "hy",
  guj: "gu",
  slv: "sl",
  mkd: "mk",
  mac: "mk",
  mon: "mn",
  jav: "jv",
  nep: "ne",
  kan: "kn",
  kat: "ka",
  geo: "ka",
  som: "so",
  afr: "af",
  sin: "si",
  tgk: "tg",
  eus: "eu",
  baq: "eu",
  isl: "is",
  ice: "is",
  bel: "be",
  khm: "km",
  mya: "my",
  bur: "my",
  amh: "am",
  cym: "cy",
  wel: "cy",
  gle: "ga",
  mlt: "mt",
  lao: "lo",
  ltz: "lb",
  fao: "fo",
  kur: "ku",
  tat: "tt",
  bak: "ba",
  ori: "or",
  asm: "as",
  zul: "zu",
  hau: "ha",
  yor: "yo",
  kin: "rw",
  tir: "ti",
  wol: "wo",
  lin: "ln",
  mri: "mi",
  bre: "br",
  fry: "fy",
  oci: "oc",
  hat: "ht",
  mlg: "mg",
  lat: "la",
  epo: "eo",
};

/** Written batch by batch: all ~3M accounts as one string came to 448M
 * characters (2026-12-05), close to Node's 536.9M string limit. */
async function exportAccounts(path: string) {
  const fd = openSync(path, "w");
  writeSync(
    fd,
    "account_id,platform,user_id,username,profile_id,canonical,follower_count,other_count",
  );
  let exported = 0;
  let cursor: string | null = null;
  for (;;) {
    const rows: {
      id: string;
      platform: string;
      platformUserId: string;
      platformUsername: string;
      creatorProfileId: string;
      canonical: string;
      followerCount: bigint | null;
      otherChannelsFollowerCount: bigint | null;
    }[] = await withRetry(() =>
      prisma.$queryRaw(Prisma.sql`
      SELECT a.id::text AS id, a.platform::text AS platform, a."platformUserId",
             a."platformUsername", a."creatorProfileId"::text AS "creatorProfileId",
             coalesce(p."mergedIntoId", p.id)::text AS canonical,
             a."followerCount", a."otherChannelsFollowerCount"
      FROM "PlatformAccount" a JOIN "CreatorProfile" p ON p.id = a."creatorProfileId"
      ${cursor ? Prisma.sql`WHERE a.id > ${cursor}::uuid` : Prisma.empty}
      ORDER BY a.id LIMIT 50000`),
    );
    if (rows.length === 0) break;
    const batch = rows.map((r) =>
      [
        r.id,
        r.platform,
        r.platformUserId,
        r.platformUsername,
        r.creatorProfileId,
        r.canonical,
        r.followerCount ?? "",
        r.otherChannelsFollowerCount ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
    writeSync(fd, "\n" + batch.join("\n"));
    exported += rows.length;
    cursor = rows[rows.length - 1]!.id;
  }
  closeSync(fd);
  log("Accounts exported", { rows: exported });
}

/** Contact -> profile links of the newest 7/30/90-day file (ShLiveMetric). */
async function exportLiveContacts(path: string) {
  const fd = openSync(path, "w");
  writeSync(fd, "canonical,contact_id");
  let cursor: string | null = null;
  let exported = 0;
  for (;;) {
    const rows: { id: string; canonical: string; contact_id: string }[] =
      await withRetry(() =>
        prisma.$queryRaw(Prisma.sql`
        SELECT id::text AS id, "creatorProfileId"::text AS canonical, "contactId"::text AS contact_id
        FROM "ShLiveMetric"
        WHERE level = 'creator'
          AND date = (SELECT max(date) FROM "ShLiveMetric" WHERE level = 'creator')
          ${cursor ? Prisma.sql`AND id > ${cursor}::uuid` : Prisma.empty}
        ORDER BY id LIMIT 50000`),
      );
    if (rows.length === 0) break;
    writeSync(
      fd,
      "\n" + rows.map((r) => `${r.canonical},${r.contact_id}`).join("\n"),
    );
    exported += rows.length;
    cursor = rows[rows.length - 1]!.id;
  }
  closeSync(fd);
  log("Live contact links exported", { rows: exported });
}

async function main() {
  const acc = `${WORK}/cd-accounts.csv`;
  await exportAccounts(acc);
  const liveCsv = `${WORK}/cd-live.csv`;
  await exportLiveContacts(liveCsv);
  const sp = `read_parquet('${WORK}/sp.parquet')`;
  const contacts = `read_parquet('${WORK}/contacts.parquet')`;
  const accounts = `read_csv('${acc}', header=true, all_varchar=true)`;

  // Contact -> the one canonical profile it maps to (and that profile maps
  // back to that contact only), with the contact's details: via 'unique'.
  // Then, for contacts and profiles not matched that way, the profile the
  // 7/30/90-day file links the contact to: via 'live' (details only, never
  // names or channels).
  duckdb(`COPY (
    WITH s AS (SELECT DISTINCT contact_id, platform, user_id FROM ${sp} WHERE contact_id IS NOT NULL),
    m AS (SELECT s.contact_id, a.canonical FROM s JOIN ${accounts} a ON a.platform = s.platform AND a.user_id = s.user_id GROUP BY 1, 2),
    one AS (SELECT contact_id, any_value(canonical) AS canonical FROM m GROUP BY 1 HAVING count(DISTINCT canonical) = 1),
    uniq AS (SELECT contact_id, canonical, 'unique' AS via FROM one WHERE canonical IN (SELECT canonical FROM one GROUP BY 1 HAVING count(*) = 1)),
    live AS (SELECT canonical, any_value(CAST(contact_id AS BIGINT)) AS contact_id FROM read_csv('${liveCsv}', header=true, all_varchar=true) GROUP BY 1 HAVING count(DISTINCT contact_id) = 1),
    extra AS (SELECT contact_id, canonical, 'live' AS via FROM live
              WHERE canonical NOT IN (SELECT canonical FROM uniq) AND contact_id NOT IN (SELECT contact_id FROM uniq)),
    pick AS (SELECT * FROM uniq UNION ALL SELECT * FROM extra),
    c AS (SELECT contact_id, any_value(name) AS name, any_value(country) AS country, any_value(lang) AS lang, any_value(gender) AS gender FROM ${contacts} GROUP BY 1)
    SELECT pick.canonical, pick.contact_id, pick.via, c.name, c.country, c.lang, c.gender FROM pick JOIN c USING (contact_id)
  ) TO '${WORK}/cd-details.csv' (HEADER);`);

  // YouTube accounts showing a channel id or a channel title where the
  // export has the @handle, which is what BI's header lists ("@caedrel";
  // 196,691 showed a title on 2026-12-05).
  duckdb(`COPY (
    SELECT a.account_id, a.username AS current, any_value(s.username) AS handle
    FROM ${accounts} a JOIN ${sp} s ON s.platform = 'youtube' AND s.user_id = a.user_id
    WHERE a.platform = 'youtube' AND a.username NOT LIKE '@%'
      AND s.username LIKE '@%'
    GROUP BY 1, 2
  ) TO '${WORK}/cd-handles.csv' (HEADER);`);

  // Profiles showing a small channel while the contact has a far bigger one.
  // Candidates first, then where else the big channel sits (scanning every
  // account per candidate took 23 minutes).
  duckdb(`COPY (
    WITH d AS (SELECT * FROM read_csv('${WORK}/cd-details.csv', header=true, all_varchar=true) WHERE via = 'unique'),
    s AS (SELECT contact_id, platform, user_id, any_value(username) AS username, any_value(raw_url) AS raw_url, max(reach) AS reach FROM ${sp} WHERE contact_id IS NOT NULL GROUP BY 1, 2, 3),
    big AS (SELECT * FROM (SELECT s.*, row_number() OVER (PARTITION BY contact_id, platform ORDER BY reach DESC NULLS LAST) AS rk FROM s) WHERE rk = 1),
    own AS (SELECT a.* FROM ${accounts} a WHERE a.profile_id = a.canonical),
    cand AS (
      SELECT own.account_id, own.canonical, own.platform, own.user_id AS shown_id, own.username AS shown_name,
             own.follower_count AS shown_count, own.other_count, big.user_id AS big_id, big.username AS big_name,
             big.raw_url AS big_url, big.reach AS big_reach
      FROM own JOIN d ON d.canonical = own.canonical
      JOIN big ON big.contact_id = CAST(d.contact_id AS BIGINT) AND big.platform = own.platform
      WHERE big.user_id <> own.user_id AND big.reach >= 100000
        AND big.reach >= 10 * coalesce(TRY_CAST(own.follower_count AS BIGINT), 0)
    ),
    x AS (SELECT a.* FROM ${accounts} a JOIN (SELECT DISTINCT platform, big_id FROM cand) k ON k.platform = a.platform AND k.big_id = a.user_id)
    SELECT cand.*,
           (SELECT count(*) FROM x WHERE x.platform = cand.platform AND x.user_id = cand.big_id
              AND x.canonical <> cand.canonical) AS big_held,
           (SELECT any_value(x.account_id) FROM x WHERE x.platform = cand.platform AND x.user_id = cand.big_id
              AND x.canonical = cand.canonical AND x.profile_id <> x.canonical) AS big_own_account,
           (SELECT any_value(x.follower_count) FROM x WHERE x.platform = cand.platform AND x.user_id = cand.big_id
              AND x.canonical = cand.canonical AND x.profile_id <> x.canonical) AS big_own_count
    FROM cand
  ) TO '${WORK}/cd-channels.csv' (HEADER);`);

  const details = readCsv(`${WORK}/cd-details.csv`);
  const handles = readCsv(`${WORK}/cd-handles.csv`);
  const channels = readCsv(`${WORK}/cd-channels.csv`);
  log("Plans built", {
    contacts: details.length,
    contactsViaLiveFile: details.filter((d) => d.via === "live").length,
    handles: handles.length,
    channelCandidates: channels.length,
  });

  // ── Details ────────────────────────────────────────────────────────────
  type Prof = {
    id: string;
    slug: string;
    displayName: string;
    country: string | null;
    language: string | null;
    gender: string | null;
    state: string;
    userId: string | null;
  };
  const updates: {
    id: string;
    slug: string;
    via: string;
    before: Partial<Prof>;
    set: Record<string, string>;
  }[] = [];
  for (let i = 0; i < details.length; i += BATCH) {
    const chunk = details.slice(i, i + BATCH);
    const profiles = await withRetry(() =>
      prisma.$queryRaw<Prof[]>(Prisma.sql`
      SELECT id::text AS id, slug, "displayName", country, language, gender, state::text AS state, "userId"::text AS "userId"
      FROM "CreatorProfile"
      WHERE id = ANY(${chunk.map((d) => d.canonical)}::uuid[]) AND listed AND "mergedIntoId" IS NULL`),
    );
    const byId = new Map(profiles.map((p) => [p.id, p]));
    for (const d of chunk) {
      const p = byId.get(d.canonical!);
      if (!p) continue;
      const set: Record<string, string> = {};
      const name = (d.name ?? "").trim();
      const claimed =
        p.userId != null || p.state === "claimed" || p.state === "premium";
      if (
        name &&
        !SKIP_NAMES &&
        name.length <= 80 &&
        !name.includes("@") &&
        name !== p.displayName &&
        !claimed
      )
        set.displayName = name;
      const country = (d.country ?? "").trim().toUpperCase();
      // BI's header shows the contact's country and language even where we
      // had another (bluey: GB here, Australia in BI); a claimed creator's
      // own value stays.
      if (
        /^[A-Z]{2}$/.test(country) &&
        country !== p.country &&
        (!p.country || !claimed)
      )
        set.country = country;
      const lang = (d.lang ?? "").trim().toLowerCase();
      const lang2 = LANG_2[lang] ?? (/^[a-z]{2}$/.test(lang) ? lang : "");
      if (lang2 && lang2 !== p.language && (!p.language || !claimed))
        set.language = lang2;
      const gender = (d.gender ?? "").trim().toLowerCase();
      if (!p.gender && (gender === "male" || gender === "female"))
        set.gender = gender;
      if (Object.keys(set).length > 0) {
        updates.push({
          id: p.id,
          slug: p.slug,
          via: d.via ?? "unique",
          before: {
            displayName: p.displayName,
            country: p.country,
            language: p.language,
            gender: p.gender,
          },
          set,
        });
      }
    }
  }
  const countBy = (k: string) => updates.filter((u) => k in u.set).length;
  log("Detail changes", {
    profiles: updates.length,
    viaLiveFile: updates.filter((u) => u.via === "live").length,
    names: countBy("displayName"),
    countries: countBy("country"),
    languages: countBy("language"),
    genders: countBy("gender"),
    examples: updates
      .filter((u) => u.set.displayName)
      .slice(0, 8)
      .map(
        (u) => `${u.slug}: "${u.before.displayName}" -> "${u.set.displayName}"`,
      ),
  });

  // ── Channels ───────────────────────────────────────────────────────────
  const shPlatform: Record<string, string> = {
    twitch: "twitch",
    youtube: "yt",
    kick: "kick",
  };
  const fixable: typeof channels = [];
  const reportOnly: string[] = [];
  for (const c of channels) {
    const code = shPlatform[c.platform!];
    let streamed = false;
    if (code) {
      const days = Array.from({ length: 30 }, (_, i) =>
        new Date(Date.now() - (i + 1) * 86_400_000).toISOString().slice(0, 10),
      );
      const r = await withRetry(() =>
        prisma.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        SELECT count(*) AS n FROM "ShChannelDaily"
        WHERE platform = ${code} AND date = ANY(${days}::date[]) AND "platformUserId" = ${c.shown_id} AND "airtimeMinutes" > 0`),
      );
      streamed = Number(r[0]?.n ?? 0) > 0;
    }
    const line = `${c.platform} shown ${c.shown_name} (${c.shown_count}) vs ${c.big_name} (${c.big_reach})`;
    // Stream Hatchet's contacts sometimes hold another person's account
    // ("I'kea Turner" next to @ikea): the big channel must carry the
    // creator's own name, whole (slug without its hash, or display name).
    const owner = await withRetry(() =>
      prisma.creatorProfile.findUnique({
        where: { id: c.canonical! },
        select: {
          slug: true,
          displayName: true,
          listed: true,
          mergedIntoId: true,
        },
      }),
    );
    const norm = (s: string | null | undefined) =>
      (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const big = norm(c.big_name);
    const ownNames = [
      norm(owner?.slug.replace(/-[0-9a-f]{8,}$/, "")),
      norm(owner?.displayName),
    ].filter((n) => n.length >= 4);
    const named = ownNames.some((n) => big === n || big.includes(n));
    // The big channel already on one of the creator's own merged copies
    // (kreekcraft: @kreekcraft 17.4M on a stub, "Kreek" 679K on the header,
    // 63 such cases on 2026-12-05) only swaps places: both channels already
    // feed the creator's stats, so the "streamed" rule does not apply.
    const onOwnCopy = Boolean(c.big_own_account);
    if (!owner?.listed || owner.mergedIntoId)
      reportOnly.push(`${line}: creator not listed`);
    else if (Number(c.big_held) > 0)
      reportOnly.push(`${line}: big channel held by another profile`);
    else if (streamed && !onOwnCopy)
      reportOnly.push(`${line}: shown channel streamed in the last 30 days`);
    else if (!named)
      reportOnly.push(`${line}: big channel does not carry the creator's name`);
    else fixable.push(c);
  }
  log("Channel candidates", {
    fixable: fixable.length,
    reportOnly: reportOnly.length,
    fixableExamples: fixable
      .slice(0, 10)
      .map(
        (c) =>
          `${c.platform}: ${c.shown_name} (${c.shown_count}) -> ${c.big_name} (${c.big_reach})`,
      ),
    reportOnlyList: reportOnly,
  });

  if (!WRITE) {
    log(
      "Dry run — pass --write to apply" +
        (FIX_CHANNELS ? "" : " (and --fix-channels for the channel swaps)"),
    );
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  writeFileSync(
    `${WORK}/cd-backup-${stamp}.json`,
    JSON.stringify(
      { details: updates, handles, channels: FIX_CHANNELS ? fixable : [] },
      null,
      1,
    ),
  );
  log("Backup written", { file: `${WORK}/cd-backup-${stamp}.json` });

  for (const field of [
    "displayName",
    "country",
    "language",
    "gender",
  ] as const) {
    const rows = updates.filter((u) => u.set[field] !== undefined);
    for (let i = 0; i < rows.length; i += BATCH) {
      const tuples = Prisma.join(
        rows
          .slice(i, i + BATCH)
          .map((u) => Prisma.sql`(${u.id}::uuid, ${u.set[field]})`),
      );
      await withRetry(() =>
        prisma.$executeRaw(Prisma.sql`
        UPDATE "CreatorProfile" AS p SET ${Prisma.raw(`"${field}"`)} = v.val, "updatedAt" = now()
        ${
          // Search finds a creator by name: the new name joins the search
          // text (the old one, usually the login, stays as a username).
          field === "displayName"
            ? Prisma.sql`, "searchText" = CASE
                WHEN strpos(coalesce(p."searchText", ''), lower(v.val)) > 0 THEN p."searchText"
                ELSE btrim(coalesce(p."searchText", '') || ' ' || lower(v.val)) END`
            : Prisma.empty
        }
        FROM (VALUES ${tuples}) AS v(id, val) WHERE p.id = v.id`),
      );
    }
    log("Updated", { field, rows: rows.length });
  }

  for (let i = 0; i < handles.length; i += BATCH) {
    const tuples = Prisma.join(
      handles
        .slice(i, i + BATCH)
        .map((h) => Prisma.sql`(${h.account_id}::uuid, ${h.handle})`),
    );
    await withRetry(() =>
      prisma.$executeRaw(Prisma.sql`
      UPDATE "PlatformAccount" AS a SET "platformUsername" = v.handle, "updatedAt" = now()
      FROM (VALUES ${tuples}) AS v(id, handle) WHERE a.id = v.id`),
    );
  }
  log("Updated", { field: "youtube handle", rows: handles.length });

  if (FIX_CHANNELS) {
    const touched: string[] = [];
    for (const c of fixable) {
      const canonical = await prisma.creatorProfile.findUnique({
        where: { id: c.canonical! },
        select: { slug: true },
      });
      if (!canonical) continue;
      await prisma.$transaction(async (tx) => {
        const stub = await tx.creatorProfile.create({
          data: {
            displayName: c.shown_name || c.shown_id!,
            slug: `${canonical.slug}-${c.platform}-${c
              .shown_id!.slice(-8)
              .toLowerCase()
              .replace(/[^a-z0-9]/g, "")}`,
            primaryPlatform: c.platform as Platform,
            listed: false,
            catalogSource: "streamhatchet",
            mergedIntoId: c.canonical!,
          },
          select: { id: true },
        });
        // The platform total (shown + other channels) stays the same; it
        // now sits on the big channel.
        await tx.platformAccount.update({
          where: { id: c.account_id! },
          data: { creatorProfileId: stub.id, otherChannelsFollowerCount: null },
        });
        // Follower readings are stored per profile and platform, so the
        // small channel's go with it. Left behind, they were read as the big
        // channel's history (2026-12-04 swaps: HasanAbi's YouTube chart
        // jumped from 119 to 2.06M until 3,919 readings were moved).
        const platform = c.platform as Platform;
        await tx.metricSnapshot.updateMany({
          where: { creatorProfileId: c.canonical!, platform },
          data: { creatorProfileId: stub.id },
        });
        const shownCount = Number(c.shown_count || 0);
        if (c.big_own_account) {
          const bigAccount = await tx.platformAccount.findUniqueOrThrow({
            where: { id: c.big_own_account },
            select: { creatorProfileId: true },
          });
          await tx.metricSnapshot.updateMany({
            where: { creatorProfileId: bigAccount.creatorProfileId, platform },
            data: { creatorProfileId: c.canonical! },
          });
          // Keep its own count: it is refreshed from the platform, fresher
          // than the export's reach.
          const bigCount = Number(c.big_own_count || c.big_reach);
          await tx.platformAccount.update({
            where: { id: c.big_own_account },
            data: {
              creatorProfileId: c.canonical!,
              otherChannelsFollowerCount: BigInt(
                Math.max(0, Number(c.other_count || 0) + shownCount - bigCount),
              ),
            },
          });
        } else {
          const other = Math.max(
            0,
            Number(c.other_count || 0) + shownCount - Number(c.big_reach),
          );
          await tx.platformAccount.create({
            data: {
              creatorProfileId: c.canonical!,
              platform: c.platform as Platform,
              platformUserId: c.big_id!,
              platformUsername: c.big_name || c.big_id!,
              platformUrl: c.big_url || null,
              followerCount: BigInt(c.big_reach!),
              otherChannelsFollowerCount: BigInt(other),
              lastSyncedAt: new Date(),
            },
          });
        }
      });
      touched.push(c.canonical!);
      log("Channel replaced", {
        platform: c.platform,
        from: c.shown_name,
        to: c.big_name,
      });
    }
    for (let i = 0; i < touched.length; i += BATCH) {
      await recomputeCreatorAggregatesMany(touched.slice(i, i + BATCH), {
        db: prisma,
      });
    }
  }
  log("Done");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
