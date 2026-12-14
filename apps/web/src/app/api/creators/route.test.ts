import { beforeEach, describe, expect, it, vi } from "vitest";

const { listPublicCreators, rateLimitOrResponse } = vi.hoisted(() => ({
  listPublicCreators: vi.fn(),
  rateLimitOrResponse: vi.fn(),
}));
vi.mock("@/app/api/_lib/rateLimit", () => ({ rateLimitOrResponse }));
vi.mock("@/server/services/creator-ranking", () => ({
  resolveGameFilter: async () => null,
}));
vi.mock("@/server/services/creator-list", () => ({
  listPublicCreators,
  ListOffsetOutOfRangeError: class extends Error {},
  maxListPage: () => 1,
}));

import { GET } from "./route";

const get = (q: string) =>
  GET(
    new Request(`http://localhost/api/creators?${new URLSearchParams({ q })}`),
  );

beforeEach(() => {
  listPublicCreators.mockReset().mockResolvedValue({ data: [], meta: {} });
  rateLimitOrResponse.mockReset().mockResolvedValue(null);
});

describe("GET /api/creators q", () => {
  const cut = "a".repeat(100);

  it.each([
    ["trims, then cuts to 100 characters", `   ${cut}bbbb   `, cut],
    ["is null when blank", "   ", null],
  ])("%s", async (_name, q, query) => {
    const response = await get(q);

    expect(response.status).toBe(200);
    expect(listPublicCreators).toHaveBeenCalledWith(
      expect.objectContaining({ query }),
    );
  });

  it("looks nothing up for a rate-limited request", async () => {
    rateLimitOrResponse.mockResolvedValue(new Response(null, { status: 429 }));

    const response = await get("ninja");

    expect(response.status).toBe(429);
    expect(listPublicCreators).not.toHaveBeenCalled();
  });
});
