import { describe, expect, it, vi, beforeEach, type Mock } from "vitest";

vi.mock("@/lib/db", () => ({
  prisma: {
    company: { findMany: vi.fn() },
    analysisRun: { findMany: vi.fn() },
    itemResult: { groupBy: vi.fn() },
  },
}));

import { listCompanyCards } from "./report";
import { prisma } from "@/lib/db";
import { STALLED_AFTER_MINUTES } from "@/lib/analyze/progress";

const asMock = (fn: unknown) => fn as unknown as Mock;

const NOW = new Date("2026-08-16T18:00:00Z");
const minsAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

const COMPANY = {
  id: "c1",
  name: "MPS Limited",
  ticker: "MPSLTD",
  exchange: "NSE",
  sector: "IT",
};

function run(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "r1",
    companyId: "c1",
    status: "QUEUED",
    createdAt: minsAgo(5),
    lastProcessedAt: null,
    itemsTotal: 0,
    summaryJson: null,
    ...over,
  };
}

/** A full committed tally for a run — 90 answered, 13 blank. */
function tally(runId: string) {
  return [
    { runId, flag: "GREEN", _count: { _all: 70 } },
    { runId, flag: "RED", _count: { _all: 5 } },
    { runId, flag: "NEUTRAL", _count: { _all: 15 } },
    { runId, flag: "NOT_AVAILABLE", _count: { _all: 13 } },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  asMock(prisma.company.findMany).mockResolvedValue([COMPANY]);
  asMock(prisma.itemResult.groupBy).mockResolvedValue([]);
});

describe("listCompanyCards — what the dashboard is allowed to show", () => {
  it("hides a run nobody is working on any more", async () => {
    // The MPS Limited case: the analyze-company job died at the D1-seed step, so
    // the run it was dispatched for stayed QUEUED with nothing ever touching it.
    // It used to sit on the dashboard as a permanently "running" card that opened
    // an empty report.
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ createdAt: minsAgo(STALLED_AFTER_MINUTES + 30) }),
    ]);
    expect(await listCompanyCards(NOW)).toEqual([]);
  });

  it("shows a genuinely fresh run as live, with nothing answered yet", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([run({ createdAt: minsAgo(3) })]);
    const [card] = await listCompanyCards(NOW);
    expect(card.status).toBe("QUEUED");
    expect(card.live).toMatchObject({ runId: "r1", status: "QUEUED", answered: 0 });
  });

  it("keeps a paused (PARTIAL) run visible however long it waits for quota", async () => {
    // PARTIAL is paused BY DESIGN until tomorrow's free-tier quota; the hourly
    // resume job owns it, so age is not evidence that it died.
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ status: "PARTIAL", lastProcessedAt: minsAgo(600) }),
    ]);
    asMock(prisma.itemResult.groupBy).mockResolvedValue(tally("r1"));
    const [card] = await listCompanyCards(NOW);
    expect(card.live?.status).toBe("PARTIAL");
    expect(card.live?.answered).toBe(90);
  });

  it("a re-analysis leaves the finished report on the dashboard, marked live", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ id: "r2", status: "PROCESSING", createdAt: minsAgo(4), lastProcessedAt: minsAgo(1) }),
      run({ id: "r1", status: "DONE", createdAt: minsAgo(5000), lastProcessedAt: minsAgo(4990) }),
    ]);
    asMock(prisma.itemResult.groupBy).mockResolvedValue([
      ...tally("r1"),
      { runId: "r2", flag: "GREEN", _count: { _all: 4 } },
    ]);
    const [card] = await listCompanyCards(NOW);
    // The card still shows the FINISHED run's numbers…
    expect(card.runId).toBe("r1");
    expect(card.status).toBe("DONE");
    expect(card.answered).toBe(90);
    // …and reports the newer run as live so the tile can show it is updating.
    expect(card.live).toMatchObject({ runId: "r2", status: "PROCESSING", answered: 4 });
  });

  it("a finished report whose re-analysis died is shown plainly, not as 'updating'", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ id: "r2", status: "QUEUED", createdAt: minsAgo(STALLED_AFTER_MINUTES + 10) }),
      run({ id: "r1", status: "DONE", createdAt: minsAgo(5000), lastProcessedAt: minsAgo(4990) }),
    ]);
    asMock(prisma.itemResult.groupBy).mockResolvedValue(tally("r1"));
    const [card] = await listCompanyCards(NOW);
    expect(card.runId).toBe("r1");
    expect(card.live).toBeNull();
  });

  it("an ERRORed first attempt is dropped entirely", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([run({ status: "ERROR" })]);
    expect(await listCompanyCards(NOW)).toEqual([]);
  });
});
