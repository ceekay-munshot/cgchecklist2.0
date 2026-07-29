import { describe, it, expect } from "vitest";
import type { ScreenerStructuredData } from "@/lib/harvest/types";
import {
  computeNumeric,
  CUSTOM_NUMERIC,
  CUSTOM_SERIES,
  findSeriesRow,
  isFinancialCompany,
  parseScreenerNumber,
  reconcileDebtWithTier1,
} from "./numeric";

const DATA = {
  ticker: "X",
  url: "",
  ratios: {},
  pros: [],
  cons: [],
  capturedAt: "",
  profitLoss: {
    periods: ["FY23", "FY24", "TTM"],
    rows: [
      { label: "Net Profit", values: ["100", "120", "130"] },
      { label: "Operating Profit", values: ["150", "180", "190"] },
      { label: "Depreciation", values: ["10", "12", "13"] },
      { label: "Tax %", values: ["24", "25", "25"] },
    ],
  },
  cashFlow: {
    periods: ["FY23", "FY24"],
    rows: [{ label: "Cash from Operating Activity", values: ["90", "110"] }],
  },
  ratiosTable: {
    periods: ["FY23", "FY24"],
    rows: [{ label: "Debtor Days", values: ["60", "70"] }],
  },
  shareholding: {
    periods: ["Q1", "Q2"],
    rows: [{ label: "Promoters", values: ["72.00", "72.30"] }],
    promoters: ["72.00", "72.30"],
  },
  balanceSheet: {
    periods: ["FY24"],
    rows: [
      { label: "Borrowings", values: ["50"] },
      { label: "Equity Capital", values: ["10"] },
      { label: "Reserves", values: ["490"] },
    ],
  },
} as unknown as ScreenerStructuredData;

describe("computeNumeric — deterministic Tier-1 computations", () => {
  it("CFO/PAT cumulative (A8-01)", () => {
    // (90+110) / (100+120+130) = 200/350
    expect(computeNumeric(DATA, "cfoToPat")?.value).toBe("0.57");
  });
  it("CFO/EBITDA latest (A8-12)", () => {
    expect(computeNumeric(DATA, "cfoToEbitda")?.value).toBe("0.58"); // 110/190
  });
  it("effective tax rate (A8-10)", () => {
    expect(computeNumeric(DATA, "taxRate")?.value).toBe("25%");
  });
  it("debtor days proxy (A8-03)", () => {
    expect(computeNumeric(DATA, "receivableDaysProxy")?.value).toBe("70 days");
  });
  it("cash EPS / accounting EPS (A8-11)", () => {
    expect(computeNumeric(DATA, "cashEpsRatio")?.value).toBe("1.10"); // (130+13)/130
  });
  it("free float = 100 - promoter% (A3-06)", () => {
    expect(computeNumeric(DATA, "freeFloat")?.value).toBe("27.70%");
  });
  it("debt to equity from balance sheet (A14-01)", () => {
    expect(computeNumeric(DATA, "debtToEquity")?.value).toBe("0.10"); // 50/(10+490)
  });
  it("reads an accounting negative written in parentheses", () => {
    // "(1,234)" is how every Indian financial statement writes -1234; read
    // literally it is not a number, so the figure silently left every ratio.
    expect(parseScreenerNumber("(1,234)")).toBe(-1234);
    expect(parseScreenerNumber("(12.5)")).toBe(-12.5);
    expect(parseScreenerNumber("-343")).toBe(-343);
    expect(parseScreenerNumber("1,234")).toBe(1234);
  });
  it("returns null when the series is genuinely absent", () => {
    const empty = { ...DATA, cashFlow: undefined, profitLoss: undefined } as unknown as ScreenerStructuredData;
    expect(computeNumeric(empty, "cfoToPat")).toBeNull();
  });
});

describe("CUSTOM_NUMERIC — classifiers for textual-band items", () => {
  it("A8-10 tax rate: near statutory green, extreme red", () => {
    expect(CUSTOM_NUMERIC["A8-10"](25).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A8-10"](8).flag).toBe("RED");
    expect(CUSTOM_NUMERIC["A8-10"](50).flag).toBe("RED");
    expect(CUSTOM_NUMERIC["A8-10"](40).flag).toBe("NEUTRAL");
  });
  it("A8-03 debtor days proxy: fast green, slow red", () => {
    expect(CUSTOM_NUMERIC["A8-03"](30).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A8-03"](70).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A8-03"](200).flag).toBe("RED");
    expect(CUSTOM_NUMERIC["A8-03"](200, "200 days").flag).toBe("RED");
  });
  it("A8-03 reads a % of receivables as a %, not as days", () => {
    // The annual report's ageing schedule answers in PERCENT; the Screener
    // fallback answers in DAYS. Mistaking one for the other inverts the flag —
    // 30% of receivables over 6 months is a RED, but "30 days" is a GREEN.
    expect(CUSTOM_NUMERIC["A8-03"](30, "30% of receivables outstanding beyond 6 months").flag).toBe("RED");
    expect(CUSTOM_NUMERIC["A8-03"](4, "4% of trade receivables are over 6 months old").flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A8-03"](15, "15% outstanding for more than 6 months").flag).toBe("NEUTRAL");
    // "60 days (12% of receivables)" is still a days figure — days wins.
    expect(CUSTOM_NUMERIC["A8-03"](60, "60 days (12% of receivables)").flag).toBe("NEUTRAL");
  });
  it("A8-11 cash-vs-accounting EPS: close green, wide red", () => {
    expect(CUSTOM_NUMERIC["A8-11"](1.1).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A8-11"](1.6).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A8-11"](2.5).flag).toBe("RED");
  });
  it("A6-05 CEO-to-median pay: reasonable green, only extreme red", () => {
    expect(CUSTOM_NUMERIC["A6-05"](20).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A6-05"](80).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A6-05"](150).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A6-05"](250).flag).toBe("RED");
  });
  it("A8-05 other income % of PBT: small green, large red, lenient middle", () => {
    expect(CUSTOM_NUMERIC["A8-05"](10).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A8-05"](30).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A8-05"](50).flag).toBe("RED");
  });
  it("A1-04 independence concerns: none green, one neutral, several red", () => {
    expect(CUSTOM_NUMERIC["A1-04"](0).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A1-04"](1).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A1-04"](3).flag).toBe("RED");
  });
  it("A1-08 skills matrix: clean green, one gap neutral, boilerplate/gaps red", () => {
    expect(CUSTOM_NUMERIC["A1-08"](0).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A1-08"](1).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A1-08"](2).flag).toBe("RED");
  });
});

const SDATA = {
  ticker: "X", url: "", ratios: {}, pros: [], cons: [], capturedAt: "",
  profitLoss: {
    periods: ["FY23", "FY24"],
    rows: [
      { label: "Other Income", values: ["8", "12"] },
      { label: "Profit before tax", values: ["100", "120"] },
    ],
  },
  ratiosTable: {
    periods: ["FY22", "FY23", "FY24"],
    rows: [
      { label: "Working Capital Days", values: ["40", "45", "62"] },
      { label: "Dividend Payout %", values: ["30", "32", "0"] },
    ],
  },
} as unknown as ScreenerStructuredData;

describe("Screener wins — other income, series rows, trend classifiers", () => {
  it("otherIncomePctPbt (A8-05): latest OI ÷ PBT", () => {
    expect(computeNumeric(SDATA, "otherIncomePctPbt")?.value).toContain("10%"); // 12/120
  });
  it("findSeriesRow scans the period tables", () => {
    expect(findSeriesRow(SDATA, /working capital days/i)?.values).toEqual(["40", "45", "62"]);
    expect(findSeriesRow(SDATA, /dividend payout/i)?.values).toEqual(["30", "32", "0"]);
    expect(findSeriesRow(SDATA, /nonexistent row/i)).toBeNull();
  });
  it("A8-02 working-capital days trend: sharp rise red, stable green", () => {
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["40", "45", "62"] }).flag).toBe("RED"); // +55%
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["45", "46", "47"] }).flag).toBe("GREEN"); // ~+4%
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["40", "50", "55"] }).flag).toBe("NEUTRAL"); // +37%
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["60", "50", "40"] }).flag).toBe("GREEN"); // improving
  });
  it("A8-02 negative working-capital days are favourable, never a false red (TRENT case)", () => {
    // Negative WC days = supplier/customer-float funded. −15→−2 is NOT "+87% worse".
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["-15", "-8", "-2"] }).flag).toBe("GREEN");
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["-2", "-10", "-20"] }).flag).toBe("GREEN"); // still negative
    // A near-zero/negative base: judge the absolute day move, not a % off a tiny base.
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["-5", "5", "8"] }).flag).toBe("GREEN"); // +13 days, still low
    expect(CUSTOM_SERIES["A8-02"]({ periods: [], values: ["2", "40", "60"] }).flag).toBe("RED"); // +58 days off a tiny base
  });
  it("A10-01 dividend consistency: consistent green, erratic/nil neutral (never a false red)", () => {
    expect(CUSTOM_SERIES["A10-01"]({ periods: [], values: ["30", "32", "35"] }).flag).toBe("GREEN");
    expect(CUSTOM_SERIES["A10-01"]({ periods: [], values: ["30", "32", "0"] }).flag).toBe("NEUTRAL"); // erratic
    expect(CUSTOM_SERIES["A10-01"]({ periods: [], values: ["0", "0", "0"] }).flag).toBe("NEUTRAL"); // nil
    expect(CUSTOM_SERIES["A10-01"]({ periods: [], values: [] }).flag).toBe("NEUTRAL");
    // Guarantee: this rule can never produce a RED.
    for (const vals of [["0", "0"], ["30", "0", "0"], ["10", "20", "0", "5"]]) {
      expect(CUSTOM_SERIES["A10-01"]({ periods: [], values: vals }).flag).not.toBe("RED");
    }
  });
  it("A14-02 debt level anchored on Tier-1 D/E: never red when debt-free", () => {
    // D/E 0.11 (TCS) -> GREEN, never RED — can't contradict A14-01.
    expect(CUSTOM_NUMERIC["A14-02"](0.11).flag).toBe("GREEN");
    expect(CUSTOM_NUMERIC["A14-02"](1.5).flag).toBe("NEUTRAL");
    expect(CUSTOM_NUMERIC["A14-02"](3).flag).toBe("RED");
  });
});

describe("reconcileDebtWithTier1 — numeric sanity cross-check", () => {
  it("distrusts a high-debt document figure when Tier-1 D/E says debt-free", () => {
    expect(reconcileDebtWithTier1(true, 0.11)).toBe("use_tier1");
  });
  it("trusts the document when Tier-1 agrees (or is unknown)", () => {
    expect(reconcileDebtWithTier1(true, 3)).toBe("trust_doc");
    expect(reconcileDebtWithTier1(false, 0.11)).toBe("trust_doc");
    expect(reconcileDebtWithTier1(true, null)).toBe("trust_doc");
  });
});

describe("sector awareness — a lender is not a manufacturer", () => {
  // Screener gives a bank/NBFC a Deposits row and "Financing Profit" lines; no
  // manufacturer has either. Detecting from the company's OWN statements means
  // this holds for any lender without a hardcoded name or sector list.
  const bank = {
    ...DATA,
    balanceSheet: {
      periods: ["Mar 2025", "Mar 2026"],
      rows: [
        { label: "Equity Capital", values: ["765", "765"] },
        { label: "Reserves", values: ["440000", "500000"] },
        { label: "Deposits", values: ["2300000", "2700000"] },
        { label: "Borrowings", values: ["600000", "660000"] },
      ],
    },
    cashFlow: {
      periods: ["Mar 2025", "Mar 2026"],
      rows: [{ label: "Cash from Operating Activity", values: ["-120000", "-90000"] }],
    },
    profitLoss: {
      periods: ["Mar 2025", "Mar 2026"],
      rows: [
        { label: "Net Profit", values: ["60000", "70000"] },
        { label: "Financing Profit", values: ["90000", "100000"] },
        { label: "Operating Profit", values: ["95000", "105000"] },
      ],
    },
  } as unknown as ScreenerStructuredData;

  it("identifies a lender from its own financial statements", () => {
    expect(isFinancialCompany(bank)).toBe(true);
    expect(isFinancialCompany(DATA as unknown as ScreenerStructuredData)).toBe(false);
  });

  it("still computes leverage but marks the band inapplicable", () => {
    // Borrowing IS the business model — the checklist's ">2 is red" band would
    // condemn every bank, NBFC and HFC in the country.
    const de = computeNumeric(bank, "debtToEquity");
    expect(de?.value).toBeTruthy();
    expect(de?.notMeaningful).toMatch(/business model/i);
  });

  it("does not let a growing loan book read as a cash-flow failure", () => {
    // A healthy lender's operating cash flow goes NEGATIVE precisely when it
    // grows — under the raw band that is a red for doing well.
    expect(computeNumeric(bank, "cfoToPat")?.notMeaningful).toMatch(/loan book/i);
    expect(computeNumeric(bank, "cfoToEbitda")?.notMeaningful).toBeTruthy();
  });

  it("leaves a non-financial company's metrics untouched", () => {
    expect(computeNumeric(DATA as unknown as ScreenerStructuredData, "cfoToPat")?.notMeaningful).toBeUndefined();
  });
});
