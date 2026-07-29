import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";

vi.mock("@/lib/usage", () => ({
  recordProviderUsage: vi.fn(),
  getProviderUsage: vi.fn(async () => ({ requests: 0 })),
}));
vi.mock("@/lib/llm", () => {
  const mk = (id: string) => ({ id, complete: vi.fn(), completeJSON: vi.fn(), isConfigured: () => true });
  return {
    llm: { reasoning: mk("mistral"), bulkClassify: mk("groq"), longContext: mk("gemini"), fallback: mk("nvidia") },
  };
});

import { assignFlag } from "./flag";
import { resetQuotaState } from "./quota";
import { llm } from "@/lib/llm";
import type { Analysis, EngineItem } from "./types";

const asMock = (fn: unknown) => fn as unknown as Mock;

function item(p: Partial<EngineItem> & { id: string }): EngineItem {
  return {
    sectionCode: p.id.split("-")[0],
    item: p.item ?? "Item",
    description: null,
    outputFormat: p.outputFormat ?? null,
    greenFlag: p.greenFlag ?? null,
    redFlag: p.redFlag ?? null,
    sourceHint: null,
    isNonNegotiable: p.isNonNegotiable ?? false,
    ...p,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetQuotaState();
});

describe("assignFlag", () => {
  it("numeric: classifies deterministically with NO LLM call", async () => {
    const a: Analysis = { value: "0.09", confidence: "high" };
    const r = await assignFlag(
      item({ id: "A14-01", outputFormat: "D/E ratio", greenFlag: "<0.5–1.0", redFlag: ">2 / rising" }),
      a,
    );
    expect(r.flag).toBe("GREEN");
    expect(asMock(llm.reasoning.completeJSON)).not.toHaveBeenCalled();
  });

  it("numeric item with an unparseable value falls through to the judge (no 'could not parse' dead-end)", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({
      flag: "GREEN",
      reason: "Every director attended all board meetings.",
    });
    const r = await assignFlag(
      item({ id: "A99-01", outputFormat: "Count", greenFlag: "100%", redFlag: "<75%" }),
      { value: "Full attendance", confidence: "medium" },
    );
    expect(r.flag).toBe("GREEN");
    expect(r.reason).not.toMatch(/could not parse/i);
    expect(asMock(llm.reasoning.completeJSON)).toHaveBeenCalled();
  });

  it("maps a 'not available' value to NOT_AVAILABLE", async () => {
    const r = await assignFlag(item({ id: "A4-01", outputFormat: "Yes/No" }), { value: "not available", confidence: "low" });
    expect(r.flag).toBe("NOT_AVAILABLE");
    expect(asMock(llm.reasoning.completeJSON)).not.toHaveBeenCalled();
  });

  it("allows a web-sourced RED to STAND when a second model confirms it, tagged web/low-confidence", async () => {
    // Promoter-track-record-elsewhere lives in news/market data — a web red is
    // allowed but must clear the same two-model cross-check as any other red.
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Promoter's earlier firm collapsed amid loan defaults." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Cross-check agrees — documented default." });
    const r = await assignFlag(
      item({ id: "A9-04", outputFormat: "Text", greenFlag: "Clean", redFlag: "Past defaults/frauds elsewhere" }),
      { value: "promoter's earlier venture Zenith Infra wound up amid defaults", confidence: "low" },
      { web: true },
    );
    expect(r.flag).toBe("RED");
    expect(r.reason).toMatch(/web-sourced/i);
    expect(asMock(llm.bulkClassify.completeJSON)).toHaveBeenCalledTimes(1); // cross-checked
  });

  it("downgrades a web-sourced RED to NEUTRAL when the cross-check model disagrees (unconfirmed rumour)", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "A forum post alleges a problem." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "NEUTRAL", reason: "Unsubstantiated — no primary source." });
    const r = await assignFlag(
      item({ id: "A9-04", outputFormat: "Text", greenFlag: "Clean", redFlag: "Past defaults/frauds elsewhere" }),
      { value: "unverified allegation", confidence: "low" },
      { web: true },
    );
    expect(r.flag).toBe("NEUTRAL");
    expect(r.needsReview).toBe(true);
  });

  it("allows a filing RED when a different model CONFIRMS it on cross-check", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Qualified opinion in the audit report." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Cross-check agrees — qualified." });
    const r = await assignFlag(
      item({ id: "A7-09", outputFormat: "Text", greenFlag: "Clean", redFlag: "Adverse" }),
      { value: "something material", confidence: "high" },
      { web: false },
    );
    expect(r.flag).toBe("RED");
    expect(asMock(llm.bulkClassify.completeJSON)).toHaveBeenCalledTimes(1); // cross-checked
  });

  it("downgrades a one-off filing RED to NEUTRAL when the cross-check model disagrees", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Misread 'restatement' as adverse." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "GREEN", reason: "Restatement is for comparability — fine." });
    const r = await assignFlag(
      item({ id: "A7-05", outputFormat: "Text", greenFlag: "Consistent", redFlag: "Contradictory" }),
      { value: "restatement for consistency and comparability", confidence: "medium" },
      { web: false },
    );
    expect(r.flag).toBe("NEUTRAL");
    expect(r.needsReview).toBe(true);
  });

  it("INTEGRITY ABSENCE: 'no adverse record found' on A9-04 is NEUTRAL, not a false GREEN", async () => {
    // The AFCOM miss: research found nothing on the promoter → judge greens the
    // "nil" finding → false all-clear. The guard downgrades it to NEUTRAL.
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({
      flag: "GREEN",
      reason: "The finding indicates no adverse record, which satisfies the green condition.",
    });
    const r = await assignFlag(
      item({ id: "A9-04", outputFormat: "Text", greenFlag: "Clean", redFlag: "Past defaults/frauds elsewhere" }),
      { value: "Promoters have no verified external track record elsewhere", confidence: "low" },
      { web: true },
    );
    expect(r.flag).toBe("NEUTRAL");
    expect(r.reason).toMatch(/corroborate/i);
    // The NEUTRAL note must EXPLAIN the flag, never echo the judge's GREEN reasoning
    // (that self-contradiction — a NEUTRAL flag whose verdict says "satisfies the
    // green condition" — was the reported report bug).
    expect(r.reason).toMatch(/held neutral \(not green\)/i);
    expect(r.reason).not.toMatch(/satisfies the green condition/i);
  });

  it("INTEGRITY ABSENCE: a REAL adverse finding on A9-04 still fires RED (guard only touches absence)", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Promoter's prior firm defaulted in 2016." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Cross-check agrees." });
    const r = await assignFlag(
      item({ id: "A9-04", outputFormat: "Text", greenFlag: "Clean", redFlag: "Past defaults/frauds elsewhere" }),
      { value: "Promoter's earlier company Zenith Infra defaulted and wound up in 2016", confidence: "low" },
      { web: true },
    );
    expect(r.flag).toBe("RED");
  });

  it("INTEGRITY ABSENCE: a non-integrity item's 'Nil' is unaffected (still GREEN)", async () => {
    // A9-01 (SEBI actions) is public-record — a genuine 'Nil' stays GREEN.
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "GREEN", reason: "No SEBI action — clean." });
    const r = await assignFlag(
      item({ id: "A9-01", outputFormat: "Count", greenFlag: "None", redFlag: "Orders/penalties" }),
      { value: "Nil", confidence: "low" },
      { web: true },
    );
    expect(r.flag).toBe("GREEN");
  });

  it("qualitative: an LLM judge decides the flag", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "GREEN", reason: "Reputed Big Four auditor." });
    const r = await assignFlag(
      item({ id: "A4-01", outputFormat: "Yes/No", greenFlag: "Reputed firm, compliant", redFlag: "Obscure firm / rotation avoidance" }),
      { value: "Audited by Deloitte (Big Four)", confidence: "medium" },
    );
    expect(r.flag).toBe("GREEN");
    expect(r.providerUsed).toBe("mistral");
  });

  it("NUMERIC SANITY: A14-02 debt level is GREEN from Tier-1 D/E (deterministic, no LLM, never a false red)", async () => {
    // "Text" by output_format, but anchored on Tier-1 D/E so it can't contradict A14-01.
    const r = await assignFlag(
      item({ id: "A14-02", outputFormat: "Text", greenFlag: "Modest", redFlag: "High debt + large advances out" }),
      { value: "0.11", confidence: "high" },
    );
    expect(r.flag).toBe("GREEN");
    expect(asMock(llm.reasoning.completeJSON)).not.toHaveBeenCalled();
  });

  it("amount item (A7a-03): classified by MATERIALITY vs company size, no LLM", async () => {
    const r = await assignFlag(
      item({ id: "A7a-03", outputFormat: "₹ / % NW", greenFlag: "Small, mostly winnable", redFlag: "Large / repeated losses" }),
      { value: "Income-tax disputes ~Rs 1,234 cr", confidence: "medium" },
      { scale: { netWorth: 95_000, revenue: 240_000, pat: 49_000 } },
    );
    expect(r.flag).toBe("GREEN"); // ₹1,234cr ≈ 1.3% of net worth → immaterial
    expect(asMock(llm.reasoning.completeJSON)).not.toHaveBeenCalled();
  });
});

const TCS_SCALE = { netWorth: 95_000, revenue: 240_000, pat: 49_000 };

describe("materiality — amount-based reds fire only when material (Phase 8)", () => {
  it("A7a-06: an immaterial ₹226cr subsidiary guarantee is GREEN, not RED — no LLM", async () => {
    const r = await assignFlag(
      item({ id: "A7a-06", outputFormat: "% net worth", greenFlag: "Nil/minimal", redFlag: "Large guarantees" }),
      { value: "Corporate guarantees given: $25 million (equivalent to Rs 226 crore)", confidence: "medium" },
      { scale: TCS_SCALE },
    );
    expect(r.flag).toBe("GREEN"); // 226 / 95,000 ≈ 0.24%
    expect(asMock(llm.reasoning.completeJSON)).not.toHaveBeenCalled();
  });

  it("A5-02: royalty at ~0.15% of revenue is GREEN, not RED", async () => {
    const r = await assignFlag(
      item({ id: "A5-02", outputFormat: "% of sales", greenFlag: "Nil or <1%", redFlag: ">2–3% sales" }),
      { value: "Royalty/brand fees of Rs 368 crore for FY2026", confidence: "medium" },
      { scale: TCS_SCALE },
    );
    expect(r.flag).toBe("GREEN"); // 368 / 240,000 ≈ 0.15%
  });

  it("A7a-06: a genuinely MATERIAL guarantee (>25% NW) still fires RED", async () => {
    const r = await assignFlag(
      item({ id: "A7a-06", outputFormat: "% net worth", greenFlag: "Nil/minimal", redFlag: "Large guarantees" }),
      { value: "Corporate guarantees given: Rs 40,000 crore", confidence: "medium" },
      { scale: TCS_SCALE },
    );
    expect(r.flag).toBe("RED"); // 40,000 / 95,000 ≈ 42% ≥ 25%
  });

  it("A5-04 SANITY: an implausibly large RPT figure is distrusted → NEUTRAL, never a red", async () => {
    const r = await assignFlag(
      item({ id: "A5-04", outputFormat: "%", greenFlag: "Minimal", redFlag: "Significant promoter routing" }),
      { value: "Promoter-vendor purchases of Rs 500,000 crore", confidence: "medium" },
      { scale: TCS_SCALE },
    );
    expect(r.flag).toBe("NEUTRAL"); // 500,000cr > 1.5× revenue → mis-extraction
  });

  it("without company scale, an amount item cannot confirm materiality → NEUTRAL (never a confident red)", async () => {
    const r = await assignFlag(
      item({ id: "A7a-06", outputFormat: "% net worth", greenFlag: "Nil/minimal", redFlag: "Large guarantees" }),
      { value: "Corporate guarantees given: Rs 226 crore", confidence: "medium" },
    );
    expect(r.flag).toBe("NEUTRAL");
  });

  it("guard: a trend item (A7a-13) judged RED on an immaterial figure is downgraded to NEUTRAL", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Rising additions." });
    const r = await assignFlag(
      item({ id: "A7a-13", outputFormat: "Trend", greenFlag: "Reversed/favourable", redFlag: "Rising additions" }),
      { value: "A corporate guarantee of Rs 226 crore was added", confidence: "medium" },
      { scale: TCS_SCALE },
    );
    expect(r.flag).toBe("NEUTRAL"); // 226cr ≈ 0.24% NW → immaterial → not a material movement
  });
});

describe("categorical compliance — A2-01 audit committee (Phase 8)", () => {
  it("a SEBI-compliant committee (75% independent, 3 of 4) is GREEN, not RED — no LLM", async () => {
    const r = await assignFlag(
      item({ id: "A2-01", outputFormat: "Yes/No + count", greenFlag: "100% independent, ≥4 meetings", redFlag: "Non-independent members / <4 meetings" }),
      { value: "Audit Committee independence: 75% (3 out of 4 members)", confidence: "medium" },
    );
    expect(r.flag).toBe("GREEN"); // ≥2/3 independent
    expect(asMock(llm.reasoning.completeJSON)).not.toHaveBeenCalled();
  });

  it("a non-compliant committee (1 of 4 independent) is RED", async () => {
    const r = await assignFlag(
      item({ id: "A2-01", outputFormat: "Yes/No + count", greenFlag: "100% independent", redFlag: "Non-independent members" }),
      { value: "Audit committee has 1 of 4 independent members", confidence: "medium" },
    );
    expect(r.flag).toBe("RED"); // not majority-independent
  });
});

describe("non-negotiable gate", () => {
  const nn = (over: Partial<EngineItem> = {}) =>
    item({ id: "X1-01", outputFormat: "Yes/No", greenFlag: "clean", redFlag: "linked to fraud", isNonNegotiable: true, ...over });

  it("sets gatePass=true on a GREEN, with no cross-check", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "GREEN", reason: "Clean record." });
    const r = await assignFlag(nn(), { value: "clean record", confidence: "high" });
    expect(r.flag).toBe("GREEN");
    expect(r.gatePass).toBe(true);
    expect(asMock(llm.bulkClassify.completeJSON)).not.toHaveBeenCalled();
  });

  it("confirms RED only when the cross-check agrees (gatePass=false)", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Linked to a past fraud." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Agreed — fraud link." });
    const r = await assignFlag(nn(), { value: "Promoter linked to a past default", confidence: "medium" });
    expect(r.flag).toBe("RED");
    expect(r.gatePass).toBe(false);
    expect(r.needsReview).toBe(false);
    expect(asMock(llm.bulkClassify.completeJSON)).toHaveBeenCalledTimes(1);
  });

  it("downgrades a non-negotiable RED to NEUTRAL + needs review when models disagree", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValueOnce({ flag: "RED", reason: "Possible fraud link." });
    asMock(llm.bulkClassify.completeJSON).mockResolvedValueOnce({ flag: "NEUTRAL", reason: "Evidence insufficient." });
    const r = await assignFlag(nn(), { value: "ambiguous", confidence: "low" });
    expect(r.flag).toBe("NEUTRAL");
    expect(r.needsReview).toBe(true);
    expect(r.gatePass).toBeNull();
  });
});

describe("inapplicable bands — the number is real, the comparison is not", () => {
  const nbfc = item({ id: "A14-01", outputFormat: "D/E ratio", greenFlag: "<0.5–1.0", redFlag: ">2 / rising" });

  it("does not red-flag a lender for being levered", async () => {
    // D/E 3.75 is ordinary for an NBFC and squarely inside the checklist's red
    // band — which was written for a manufacturer. Left alone this condemns
    // every bank, NBFC and HFC in the country.
    const r = await assignFlag(nbfc, { value: "3.75", confidence: "high" }, {
      notMeaningful: "borrowing IS the business model of a bank/NBFC",
    });
    expect(r.flag).toBe("NEUTRAL");
    expect(r.reason).toContain("3.75"); // the figure is still reported
    expect(r.reason).toMatch(/business model/i);
    expect(llm.reasoning.completeJSON).not.toHaveBeenCalled(); // deterministic
  });

  it("still fires the red when the band DOES apply", async () => {
    const r = await assignFlag(nbfc, { value: "3.75", confidence: "high" }, {});
    expect(r.flag).toBe("RED");
  });

  it("does not resurrect an item that had no evidence at all", async () => {
    const r = await assignFlag(nbfc, { value: "not available", confidence: "low" }, {
      notMeaningful: "borrowing IS the business model of a bank/NBFC",
    });
    expect(r.flag).toBe("NOT_AVAILABLE");
  });

  it("clears the promoter-holding red for a company that never had a promoter", async () => {
    const a3 = item({
      id: "A3-01",
      outputFormat: "% + trend",
      greenFlag: "Stable/rising, >50%",
      redFlag: "Steady decline / sharp drops / <26%",
    });
    const r = await assignFlag(a3, { value: "0.00 as of Sep 2025 (stable)", confidence: "high" }, {
      notMeaningful: "the company has no identified promoter (professionally managed and widely held)",
    });
    expect(r.flag).toBe("NEUTRAL");
    expect(r.reason).toMatch(/no identified promoter/i);
  });
});

describe("no promoter is reported as a concern — on the item where it is TRUE", () => {
  const a13 = item({
    id: "A13-01",
    outputFormat: "Text",
    greenFlag: "Capable professional / strong promoter",
    redFlag: "Weak promoter-dependence, no bench",
  });

  it("reds A13-01 with the skin-in-the-game reason, not a fake sell-down", async () => {
    const r = await assignFlag(a13, { value: "Professionally managed, no promoter group", confidence: "medium" }, {
      noPromoter: true,
    });
    expect(r.flag).toBe("RED");
    expect(r.reason).toMatch(/skin in the game/i);
    expect(r.reason).toMatch(/agency risk|holding them to account/i);
    // Never claims a promoter reduced their stake — that is the false sentence
    // A3-01's band would have produced.
    expect(r.reason).not.toMatch(/decline|sold down|sharp drop/i);
    expect(llm.reasoning.completeJSON).not.toHaveBeenCalled(); // deterministic
  });

  it("does NOT touch A3-01, whose red band would assert a sell-down that never happened", async () => {
    const a3 = item({
      id: "A3-01",
      outputFormat: "% + trend",
      greenFlag: "Stable/rising, >50%",
      redFlag: "Steady decline / sharp drops / <26%",
    });
    const r = await assignFlag(
      a3,
      { value: "0% promoter holding", confidence: "high", evidenceQuote: "no promoter group; professionally managed" },
      { noPromoter: true },
    );
    expect(r.flag).toBe("NEUTRAL");
  });

  it("leaves a promoter-held company's A13-01 to the normal judgement", async () => {
    asMock(llm.reasoning.completeJSON).mockResolvedValue({ flag: "GREEN", reason: "Capable professional team." });
    const r = await assignFlag(a13, { value: "Professional CEO with deep bench", confidence: "medium" }, {
      noPromoter: false,
    });
    expect(r.flag).toBe("GREEN");
  });
});
