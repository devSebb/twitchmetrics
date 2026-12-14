import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const { chart, useQuery } = vi.hoisted(() => ({
  chart: vi.fn((_props: { data: unknown }) => null),
  useQuery: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: { snapshot: { getGrowthData: { useQuery } } },
}));
vi.mock("@/components/charts", () => ({
  FollowerGrowthChart: chart,
  BaseChart: () => null,
}));
vi.mock("@/components/ui/Appearance", () => ({
  useChartPalette: () => ({ platforms: {} }),
}));
vi.mock("@/lib/follower-growth", () => ({
  getGrowthPlatforms: () => ["twitch"],
}));
vi.mock("@/components/dashboard/WidgetCard", () => ({
  EmptyWidgetSentinel: () => null,
}));

import { FollowerGrowthWidget } from "./FollowerGrowthWidget";

describe("FollowerGrowthWidget", () => {
  it("charts each reading under its UTC day, without missing counts", () => {
    useQuery.mockReturnValue({
      data: [
        { snapshotAt: "2026-12-09T23:30:00-05:00", followerCount: 10n },
        { snapshotAt: "2026-12-11T00:30:00+02:00", followerCount: 11n },
        { snapshotAt: "2026-12-12T12:00:00Z", followerCount: null },
      ],
      isLoading: false,
      isError: false,
    });

    renderToStaticMarkup(
      <FollowerGrowthWidget
        profile={
          { id: "c1", platformAccounts: [], primaryPlatform: "twitch" } as never
        }
      />,
    );

    expect(chart.mock.calls[0]?.[0].data).toEqual([
      { date: "2026-12-10", value: "10" },
      { date: "2026-12-10", value: "11" },
    ]);
  });
});
