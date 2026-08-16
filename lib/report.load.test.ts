import { describe, expect, it, vi, beforeEach, type Mock } from "vitest";

vi.mock("@/lib/db", () => ({
  prisma: {
    company: { findFirst: vi.fn() },
    analysisRun: { findUnique: vi.fn(), findMany: vi.fn() },
    itemResult: { groupBy: vi.fn(), findMany: vi.fn() },
    checklistItem: { findMany: vi.fn() },
    checklistSection: { findMany: vi.fn() },
    sourceDoc: { findMany: vi.fn() },
  },
}));

import { loadReport } from "./report";
import { prisma } from "@/lib/db";
import { STALLED_AFTER_MINUTES } from "@/lib/analyze/progress";

const asMock = (fn: unknown) => fn as unknown as Mock;

const NOW = new Date("2026-08-16T18:00:00Z");
const minsAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

const COMPANY = { id: "c1", name: "MPS Limited", ticker: "MPSLTD", exchange: "NSE", sector: "IT" };

const ITEMS = [
  { id: "A1-01", sectionCode: "A1", orderIndex: 0, item: "Board independence", description: null, outputFormat: null, greenFlag: null, redFlag: null, sourceHint: null, isNonNegotiable: false },
  { id: "A1-02", sectionCode: "A1", orderIndex: 1, item: "Board size", description: null, outputFormat: null, greenFlag: null, redFlag: null, sourceHint: null, isNonNegotiable: false },
];
const SECTIONS = [{ code: "A1", name: "Board", orderIndex: 0 }];

function run(over: Record<string, unknown> = {}) {
  return {
    id: "r1",
    companyId: "c1",
    company: COMPANY,
    status: "DONE",
    createdAt: minsAgo(5000),
    lastProcessedAt: minsAgo(4990),
    itemsTotal: 2,
    summaryJson: null,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  asMock(prisma.analysisRun.findUnique).mockResolvedValue(null); // looked up by ticker, not runId
  asMock(prisma.company.findFirst).mockResolvedValue(COMPANY);
  asMock(prisma.checklistItem.findMany).mockResolvedValue(ITEMS);
  asMock(prisma.checklistSection.findMany).mockResolvedValue(SECTIONS);
  asMock(prisma.sourceDoc.findMany).mockResolvedValue([]);
  asMock(prisma.itemResult.findMany).mockResolvedValue([]);
  asMock(prisma.itemResult.groupBy).mockResolvedValue([]);
});

describe("loadReport — which run the reader is served", () => {
  it("serves the finished report while a re-analysis is running, not the empty new run", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ id: "r2", status: "PROCESSING", createdAt: minsAgo(3), lastProcessedAt: minsAgo(1), itemsTotal: 0 }),
      run({ id: "r1" }),
    ]);
    asMock(prisma.itemResult.groupBy).mockResolvedValue([
      { runId: "r1", flag: "GREEN", _count: { _all: 2 } },
    ]);
    asMock(prisma.itemResult.findMany).mockResolvedValue([
      { itemId: "A1-01", status: "DONE", flag: "GREEN", value: "8 of 12", verdict: "Majority independent", confidence: 0.9, providerUsed: "openai", isNonNegotiable: false, evidenceQuote: "…", sourcePage: 42, sourceUrl: null, sourceDocId: null },
      { itemId: "A1-02", status: "DONE", flag: "GREEN", value: "12", verdict: "Adequate", confidence: 0.9, providerUsed: "openai", isNonNegotiable: false, evidenceQuote: "…", sourcePage: 42, sourceUrl: null, sourceDocId: null },
    ]);

    const report = await loadReport("MPSLTD", NOW);
    expect(report?.runId).toBe("r1");
    expect(report?.status).toBe("DONE");
    expect(report?.committed).toBe(2);
    expect(report?.answered).toBe(2);
    // …and the page still learns that a newer run is in flight.
    expect(report?.live).toMatchObject({ runId: "r2", status: "PROCESSING" });
    // The rows come from the run being displayed, not the empty one.
    expect(asMock(prisma.itemResult.findMany).mock.calls[0][0]).toMatchObject({ where: { runId: "r1" } });
  });

  it("does NOT present a PARTIAL run as a finished report, even with items answered", async () => {
    // The exact MPS Limited complaint: a run mid-pipeline had 64/103 answered and
    // the page rendered it as a report. loadReport must report status=PARTIAL (so
    // the page shows progress, not the report) and expose it as the live run.
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ id: "r1", status: "PARTIAL", createdAt: minsAgo(20), lastProcessedAt: minsAgo(1), itemsTotal: 103 }),
    ]);
    asMock(prisma.itemResult.groupBy).mockResolvedValue([
      { runId: "r1", flag: "GREEN", _count: { _all: 39 } },
      { runId: "r1", flag: "NEUTRAL", _count: { _all: 15 } },
      { runId: "r1", flag: "RED", _count: { _all: 10 } },
      { runId: "r1", flag: "NOT_AVAILABLE", _count: { _all: 20 } },
    ]);
    const report = await loadReport("MPSLTD", NOW);
    expect(report?.status).toBe("PARTIAL"); // page gates ReportView on status === "DONE"
    expect(report?.live).toMatchObject({ runId: "r1", status: "PARTIAL", answered: 64 });
  });

  it("reports a first-ever run that has committed nothing as empty + live", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ id: "r1", status: "QUEUED", createdAt: minsAgo(2), lastProcessedAt: null, itemsTotal: 0 }),
    ]);
    const report = await loadReport("MPSLTD", NOW);
    // committed === 0 is the page's signal to show a progress bar instead of a
    // report made entirely of blank rows.
    expect(report?.committed).toBe(0);
    expect(report?.live).toMatchObject({ runId: "r1", status: "QUEUED" });
  });

  it("reports an abandoned run as empty with NO live run, so the page offers a retry", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([
      run({ id: "r1", status: "QUEUED", createdAt: minsAgo(STALLED_AFTER_MINUTES + 30), lastProcessedAt: null, itemsTotal: 0 }),
    ]);
    const report = await loadReport("MPSLTD", NOW);
    expect(report?.committed).toBe(0);
    expect(report?.live).toBeNull();
  });

  it("honours an explicitly requested runId over the newest one", async () => {
    const older = run({ id: "r0", status: "DONE", createdAt: minsAgo(9000) });
    asMock(prisma.analysisRun.findUnique).mockResolvedValue(older);
    asMock(prisma.analysisRun.findMany).mockResolvedValue([run({ id: "r1" }), older]);
    const report = await loadReport("r0", NOW);
    expect(report?.runId).toBe("r0");
  });

  it("returns null when the company has no runs at all", async () => {
    asMock(prisma.analysisRun.findMany).mockResolvedValue([]);
    expect(await loadReport("MPSLTD", NOW)).toBeNull();
  });
});
