import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { createLogger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const log = createLogger("cron-revalidate");

/**
 * Pages built from the daily imports, marked stale once the imports are done.
 *
 * Creator pages are kept for an hour and game pages for 30 minutes, and Next
 * serves the kept copy to the first visitor after that while it rebuilds. So
 * after quiet hours the first visitor saw yesterday's page: Rubius's header
 * read "Last streamed 3d ago" while Recent Streams listed yesterday's stream
 * (QA 2026-12-03). Marked stale here, every page is built afresh on its next
 * visit.
 *
 * Called by Vercel Cron (vercel.json, after the daily session import and the
 * 7/30/90-day import usually finish: 07:30-08:47 and 08:46-09:11 UTC in the
 * week to 2026-12-03), which sends `Authorization: Bearer $CRON_SECRET`.
 */
const PAGES: { path: string; type?: "page" | "layout" }[] = [
  // Typed paths must match the App Router's cache tags, including route
  // groups. Only a concrete URL (such as /creators) omits the group.
  { path: "/(public)/creator/[slug]", type: "page" },
  { path: "/(public)/creator/[slug]/clips", type: "page" },
  { path: "/(public)/game/[slug]", type: "page" },
  { path: "/creators" },
  { path: "/(public)/rankings", type: "layout" },
];

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  for (const page of PAGES) revalidatePath(page.path, page.type);
  log.info({ paths: PAGES.map((p) => p.path) }, "Pages marked stale");
  return NextResponse.json({ revalidated: PAGES.map((p) => p.path) });
}
