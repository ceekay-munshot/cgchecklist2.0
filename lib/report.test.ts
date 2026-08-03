import { describe, expect, it } from "vitest";
import { describeSource, reportReadiness } from "./report";

/**
 * A half-finished run must never render as a report or leave as a spreadsheet:
 * mid-run, unanswered items are work-in-progress, but on the page they look
 * exactly like "no data was found" findings. The report page and the Excel
 * route both gate on this, so it has to agree with the RunStatus enum.
 */
describe("reportReadiness", () => {
  it("treats ONLY a fully committed run as shareable", () => {
    expect(reportReadiness("DONE")).toBe("ready");
  });

  it("holds back every in-flight stage, including a quota-paused PARTIAL", () => {
    // PARTIAL is the subtle one: the run succeeded so far and may sit here for
    // days waiting for the next day's quota — but the report is still missing
    // items, so it is not shareable.
    for (const s of ["QUEUED", "HARVESTING", "HARVESTED", "PROCESSING", "PARTIAL"]) {
      expect(reportReadiness(s)).toBe("working");
    }
  });

  it("distinguishes a failed run from an in-flight one", () => {
    expect(reportReadiness("ERROR")).toBe("failed");
  });

  it("fails CLOSED on an unknown or missing status", () => {
    // A status this build doesn't recognise must never unlock the export.
    expect(reportReadiness(undefined)).toBe("working");
    expect(reportReadiness(null)).toBe("working");
    expect(reportReadiness("SOME_FUTURE_STATUS")).toBe("working");
  });
});

describe("describeSource", () => {
  it("names the document and page when the answer came from a filing", () => {
    const s = describeSource({
      doc: "Financial Year 2026",
      page: 142,
      url: "https://www.bseindia.com/bseplus/AnnualReport/500180/ar.pdf",
      provider: "openai",
    });
    expect(s.kind).toBe("document");
    expect(s.label).toBe("Financial Year 2026 · p.142");
    expect(s.url).toBe("https://www.bseindia.com/bseplus/AnnualReport/500180/ar.pdf");
  });

  it("still names the document when there is no link at all", () => {
    const s = describeSource({ doc: "Financial Year 2026", page: 88, url: null, provider: "openai" });
    expect(s.url).toBeNull();
    expect(s.label).toBe("Financial Year 2026 · p.88");
    expect(s.kind).toBe("document");
  });

  it("never offers an internal locator as a clickable link", () => {
    // Uploaded / derived documents carry a non-web locator; rendering it as a
    // link gives the reader a dead anchor.
    for (const url of ["upload://Annual%20Report.pdf", "derived://uploaded-financials"]) {
      const s = describeSource({ doc: "Annual Report.pdf", page: 3, url, provider: "openai" });
      expect(s.url).toBeNull();
      expect(s.label).toBe("Annual Report.pdf · p.3");
    }
  });

  it("falls back to the host when only a web link is known", () => {
    const s = describeSource({
      doc: null,
      page: null,
      url: "https://www.moneycontrol.com/news/business/some-story.html",
      provider: "muns+openai",
    });
    expect(s.kind).toBe("web");
    expect(s.label).toBe("moneycontrol.com");
  });

  it("says how a web-researched answer was established when it has no citable page", () => {
    const s = describeSource({ doc: null, page: null, url: null, provider: "muns+mistral" });
    expect(s.kind).toBe("research");
    expect(s.label).toMatch(/web research/i);
  });

  it("attributes a deterministic Tier-1 answer to the financial data", () => {
    const s = describeSource({ doc: null, page: null, url: null, provider: "deterministic" });
    expect(s.kind).toBe("screener");
    expect(s.label).toBe("Screener financial data");
  });

  it("reports an genuinely unrecorded source as such, not as a blank", () => {
    const s = describeSource({ doc: null, page: null, url: null, provider: null });
    expect(s.kind).toBe("none");
    expect(s.label).toBe("Source not recorded");
  });
});
