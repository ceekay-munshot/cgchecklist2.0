import { describe, expect, it } from "vitest";
import {
  docYear,
  freshnessNote,
  latestDocYear,
  newestDocs,
  parseDocPeriod,
  periodLabel,
  rankDocsByRecency,
} from "./docRecency";

describe("parseDocPeriod", () => {
  it("reads Screener's annual-report labels", () => {
    expect(docYear("Financial Year 2025")).toBe(2025);
    expect(docYear("Financial Year 2024")).toBe(2024);
  });

  it("resolves a fiscal-year RANGE to its ending year", () => {
    // FY2024-25 reports on FY2025 — the ending year is the answer's year.
    expect(docYear("Annual Report 2024-25")).toBe(2025);
    expect(docYear("FY 2024-2025")).toBe(2025);
    expect(docYear("2025-26")).toBe(2026);
    expect(docYear("Annual Report 1999-00")).toBe(2000);
  });

  it("picks the largest plausible standalone year", () => {
    expect(docYear("Integrated Annual Report 2026 (filed 2025)")).toBe(2026);
  });

  it("never mistakes a scrip code or document id for a year", () => {
    expect(docYear("500180.pdf")).toBeNull();
    expect(docYear("68557500180")).toBeNull();
    expect(docYear("financials.pdf")).toBeNull();
  });

  it("reads a month so same-year documents order correctly", () => {
    expect(parseDocPeriod("Nov 2025 Transcript")).toEqual({ year: 2025, month: 11 });
    expect(parseDocPeriod("May 2025 PPT")).toEqual({ year: 2025, month: 5 });
    expect(parseDocPeriod("Financial Year 2025")).toEqual({ year: 2025, month: null });
  });

  it("labels a period for the reader", () => {
    expect(periodLabel("Financial Year 2025")).toBe("FY2025");
    expect(periodLabel("financials.pdf")).toBeNull();
  });
});

describe("rankDocsByRecency", () => {
  it("puts the newest annual report first regardless of harvest order", () => {
    const docs = [
      { name: "Financial Year 2023", createdAt: new Date("2026-01-01") },
      { name: "Financial Year 2026", createdAt: new Date("2026-01-03") },
      { name: "Financial Year 2024", createdAt: new Date("2026-01-02") },
    ];
    expect(rankDocsByRecency(docs).map((d) => d.name)).toEqual([
      "Financial Year 2026",
      "Financial Year 2024",
      "Financial Year 2023",
    ]);
  });

  it("orders same-year documents by month, newest first", () => {
    const docs = [
      { name: "May 2025 Transcript" },
      { name: "Nov 2025 Transcript" },
      { name: "Jan 2025 Transcript" },
    ];
    expect(rankDocsByRecency(docs).map((d) => d.name)).toEqual([
      "Nov 2025 Transcript",
      "May 2025 Transcript",
      "Jan 2025 Transcript",
    ]);
  });

  it("sorts undated documents last — a dated source always wins", () => {
    const docs = [{ name: "uploaded-financials.pdf" }, { name: "Financial Year 2020" }];
    expect(rankDocsByRecency(docs).map((d) => d.name)).toEqual([
      "Financial Year 2020",
      "uploaded-financials.pdf",
    ]);
  });

  it("keeps harvest order for equally-dated documents (stable)", () => {
    const docs = [
      { name: "Financial Year 2025 a", createdAt: new Date("2026-01-01") },
      { name: "Financial Year 2025 b", createdAt: new Date("2026-01-02") },
    ];
    expect(rankDocsByRecency(docs).map((d) => d.name)).toEqual([
      "Financial Year 2025 a",
      "Financial Year 2025 b",
    ]);
  });
});

describe("newestDocs / latestDocYear", () => {
  const docs = [
    { name: "Financial Year 2024" },
    { name: "Financial Year 2026" },
    { name: "Nov 2026 Transcript" },
    { name: "notes.pdf" },
  ];

  it("finds the latest year across the run's documents", () => {
    expect(latestDocYear(docs)).toBe(2026);
  });

  it("returns every document covering that latest year", () => {
    expect(newestDocs(docs).map((d) => d.name)).toEqual([
      "Financial Year 2026",
      "Nov 2026 Transcript",
    ]);
  });

  it("returns nothing when no document is dated, so the caller uses them all", () => {
    expect(newestDocs([{ name: "a.pdf" }, { name: "b.pdf" }])).toEqual([]);
    expect(latestDocYear([{ name: "a.pdf" }])).toBeNull();
  });
});

describe("freshnessNote", () => {
  it("names the year the extractor must answer from", () => {
    const note = freshnessNote([{ name: "Financial Year 2026" }, { name: "Financial Year 2024" }]);
    expect(note).toContain("FY2026");
    expect(note).toMatch(/IGNORE the earlier/i);
  });

  it("is absent when no document is dated (nothing to assert)", () => {
    expect(freshnessNote([{ name: "upload.pdf" }])).toBeNull();
  });
});
