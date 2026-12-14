import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { revalidatePath } = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath }));

import { GET } from "./route";

const call = (authorization?: string) =>
  GET(
    new Request("http://localhost/api/cron/revalidate", {
      headers: authorization ? { authorization } : {},
    }),
  );

beforeEach(() => {
  revalidatePath.mockReset();
  vi.stubEnv("CRON_SECRET", "test-secret");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/cron/revalidate", () => {
  it.each([
    ["no header", undefined],
    ["a wrong secret", "Bearer wrong"],
    ["the secret without Bearer", "test-secret"],
  ])("answers 401 and marks nothing for %s", async (_name, header) => {
    const response = await call(header);

    expect(response.status).toBe(401);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["unset", undefined, "Bearer undefined"],
    ["empty", "", "Bearer "],
  ])("fails closed when CRON_SECRET is %s", async (_name, secret, header) => {
    vi.stubEnv("CRON_SECRET", secret);

    const response = await call(header);

    expect(response.status).toBe(401);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  // Next 15 tags a dynamic route by its file path, route group included; a
  // typed path without the group matches nothing and fails silently.
  it("marks the grouped route patterns and the concrete /creators", async () => {
    const response = await call("Bearer test-secret");

    expect(response.status).toBe(200);
    expect(revalidatePath.mock.calls).toEqual([
      ["/(public)/creator/[slug]", "page"],
      ["/(public)/creator/[slug]/clips", "page"],
      ["/(public)/game/[slug]", "page"],
      ["/creators", undefined],
      ["/(public)/rankings", "layout"],
    ]);
  });
});
