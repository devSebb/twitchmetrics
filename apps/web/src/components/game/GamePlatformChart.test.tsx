import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real BaseChart decides between a chart and "No data available"; only
// the canvas under it is a stand-in.
const { echart } = vi.hoisted(() => ({
  echart: vi.fn((_props: { option: { series: { data: unknown[] }[] } }) => (
    <div>echart</div>
  )),
}));
vi.mock("echarts-for-react", () => ({ default: echart }));

import { GamePlatformChart, type GameSeriesData } from "./GamePlatformChart";

const SUMMARY_ONLY = "Only summary figures are available for this period.";

const data = (
  series: Partial<GameSeriesData["series"]>,
  avg: number,
  peak: number,
): GameSeriesData => ({
  series: { slots: [], viewers: {}, channels: {}, ...series },
  summary: {
    avgViewers: { rows: [], total: avg },
    avgChannels: { rows: [], total: 0 },
    peakViewers24h: { rows: [], total: 0 },
    peakViewers: peak,
  },
});

const render = (initialData: GameSeriesData) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <GamePlatformChart
        slug="bgmi"
        metric="viewers"
        until="2026-12-14T15:00:00.000Z"
        initialData={initialData}
      />
    </QueryClientProvider>,
  );

beforeEach(() => {
  echart.mockClear();
});

describe("GamePlatformChart", () => {
  it("does not report a zero peak when only the average is available", () => {
    const html = render(data({}, 10, 0));
    expect(html).toContain("7d avg 10");
    expect(html).not.toContain("peak 0");
    expect(html).toContain(SUMMARY_ONLY);
  });

  it("shows a measured peak without chart points, and draws nothing", () => {
    const html = render(data({}, 0, 33_041));

    expect(html).toContain("7d peak 33K");
    expect(html).not.toContain("7d avg");
    expect(html).toContain(SUMMARY_ONLY);
    expect(html).not.toContain("No data available");
    expect(echart).not.toHaveBeenCalled();
  });

  it("says no data when there is neither a figure nor a point", () => {
    const html = render(data({}, 0, 0));

    expect(html).toContain("No data available");
    expect(html).not.toContain(SUMMARY_ONLY);
    expect(html).not.toContain("7d peak");
  });

  it("draws the readings of a normal series", () => {
    const html = render(
      data(
        {
          slots: ["2026-12-14T14:30:00.000Z", "2026-12-14T15:00:00.000Z"],
          viewers: { twitch: [100, 200] },
        },
        150,
        200,
      ),
    );

    expect(html).toContain("7d avg 150 · peak 200");
    expect(html).toContain("echart");
    expect(html).not.toContain(SUMMARY_ONLY);
    expect(echart.mock.calls[0]?.[0].option.series[0]?.data).toHaveLength(2);
  });
});
