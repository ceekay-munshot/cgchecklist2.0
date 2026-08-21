import pLimit from "p-limit";
import type { Company, SourceDoc } from "@prisma/client";
import type { SourceDocType } from "@/lib/db-enums";
import { prisma } from "@/lib/db";
import { webResearcher } from "@/lib/scrape";
// From its own module, not the barrel — so a test that mocks "@/lib/scrape"
// still sees the REAL munsTools (unconfigured there, so the news sweep is
// simply skipped). Same convention as `openai` in lib/engine/llm.ts.
import { munsTools } from "@/lib/scrape/munsTools";
import { callJSON } from "./llm";
import type { ScreenerStructuredData } from "@/lib/harvest/types";
import { computeNumeric, findRatio, findSeriesRow, getShareholdingSeries } from "./numeric";
import { companyScaleFrom, type CompanyScale } from "./materiality";
import {
  freshnessNote,
  latestDocYear,
  newestDocs,
  rankDocsByRecency,
} from "./docRecency";
import {
  kindOf,
  type EngineItem,
  type Evidence,
  type EvidenceCitation,
  type EvidencePassage,
  type EvidenceStrategy,
  type ItemKind,
} from "./types";

// ---------------------------------------------------------------------------
// Routing — which source answers which item
// ---------------------------------------------------------------------------

/**
 * Per-item evidence strategies. Routing is by item, not purely by kind, because
 * some NUMERIC items (e.g. board independence) come from a document, and many
 * NUMERIC items are COMPUTED from the Tier-1 financials (no LLM).
 */
/**
 * Schedule III AGEING SCHEDULES — the notes-to-accounts tables that say how long
 * a due has actually been outstanding ("less than 6 months", "more than 3
 * years"), for both trade receivables and trade payables, plus the MSME
 * disclosure. These are among the most analytically useful tables in an Indian
 * annual report and no financial-database row substitutes for them, so any item
 * about receivable/payable quality reads them directly.
 */
const AGEING_SECTIONS = [
  "trade receivables ageing schedule",
  "trade receivables ageing",
  "ageing schedule",
  "ageing of trade receivables",
  "ageing of trade payables",
  "trade payables ageing schedule",
  "outstanding for following periods from due date of payment",
  "outstanding for the following periods",
  "trade receivables",
  "trade payables",
  "undisputed trade receivables",
  "disputed trade receivables",
  "micro, small and medium enterprises",
  "dues to micro and small enterprises",
];

const AGEING_KEYWORDS = [
  "ageing",
  "aging",
  "outstanding for",
  "less than 6 months",
  "6 months - 1 year",
  "1-2 years",
  "2-3 years",
  "more than 3 years",
  "due date of payment",
  "undisputed",
  "disputed",
  "considered good",
  "credit impaired",
  "expected credit loss",
  "provision for doubtful",
  "msme",
];

/**
 * Items that are inherently about a PATTERN OR EVENT HISTORY rather than the
 * current position — an auditor who resigned two years ago, a run of
 * independent-director exits, a change in accounting policy, a multi-year trend.
 *
 * Reading only the newest annual report is right for "how independent is the
 * board TODAY", but wrong here: this year's report simply doesn't restate an
 * event from two years ago, so the newest-first pass silently DROPS a finding
 * the run genuinely holds. (Auditor resignation went from a real finding to "no
 * data" for exactly this reason.) These items read every year's filings.
 */
const HISTORY_ITEMS = new Set<string>([
  "A1-09", // independent-director resignation pattern
  "A1-10", // reappointment / removal patterns
  "A4-01", // auditor identity & ROTATION (the rotation happened in an earlier year)
  "A4-03", // auditor tenure
  "A4-04", // auditor resignation & reasons
  "A7a-02", // contingent-liability trend over time
  "A8-07", // policy / estimate / year-end changes
  "A8-08", // depreciation-rate consistency
  "A8-09", // provisioning adequacy (write-backs show up across years)
  "A10-01", // dividend-policy consistency
]);

const STRATEGY_BY_ID: Record<string, EvidenceStrategy> = {
  // Tier-1 numeric — read or computed from structuredData (no LLM)
  "A14-01": { from: "screener", screenerFields: [{ kind: "debtToEquity", label: "Debt to equity" }] },
  "A14-02": { from: "screener", screenerFields: [{ kind: "debtToEquity", label: "Debt to equity" }] },
  "A3-02": { from: "screener", screenerFields: [{ kind: "shareholding", series: "pledged", label: "Pledged %" }] },
  "A3-01": { from: "screener", screenerFields: [{ kind: "shareholding", series: "promoters", label: "Promoter holding %" }] },
  "A3-06": { from: "screener", screenerFields: [{ kind: "freeFloat", label: "Free float" }] },
  "A8-01": { from: "screener", screenerFields: [{ kind: "cfoToPat", label: "CFO/PAT (cumulative)" }] },
  "A8-12": { from: "screener", screenerFields: [{ kind: "cfoToEbitda", label: "CFO/EBITDA" }] },
  "A8-10": { from: "screener", screenerFields: [{ kind: "taxRate", label: "Effective tax rate" }] },
  // Receivables >6 months: the ACTUAL answer is the Schedule III ageing table
  // (a % of receivables outstanding beyond 6 months); the Screener debtor-days
  // proxy is only a stand-in when the filing has no ageing schedule.
  "A8-03": {
    from: "screener",
    screenerFields: [{ kind: "receivableDaysProxy", label: "Debtor days" }],
    docTypes: ["ANNUAL_REPORT"],
    sections: AGEING_SECTIONS,
    keywords: AGEING_KEYWORDS,
    useGeminiNote: true,
  },
  "A8-11": { from: "screener", screenerFields: [{ kind: "cashEpsRatio", label: "Cash EPS / EPS" }] },
  // Screener wins (Tier-1, deterministic) — previously fell through to docs/MUNS.
  // Each also carries a NOTES-TO-ACCOUNTS fallback: Schedule III mandates ageing
  // schedules for trade receivables and trade payables ("outstanding for the
  // following periods … less than 6 months / 6 months–1 year / 1–2 / 2–3 / more
  // than 3 years"), which is the real answer to "how long have these dues been
  // outstanding". Screener carries no such row, so without this the item could
  // only ever be a coarse days proxy — or nothing.
  "A8-02": {
    from: "screener",
    screenerFields: [{ kind: "seriesRow", match: /working capital days/i, label: "Working capital days" }],
    docTypes: ["ANNUAL_REPORT"],
    sections: [...AGEING_SECTIONS, "working capital", "trade payables", "trade payables ageing schedule"],
    keywords: [...AGEING_KEYWORDS, "creditor days", "payable days", "working capital"],
    useGeminiNote: true,
  },
  "A8-05": { from: "screener", screenerFields: [{ kind: "otherIncomePctPbt", label: "Other income % of PBT" }] },
  "A10-01": {
    from: "screener",
    screenerFields: [{ kind: "seriesRow", match: /dividend payout/i, label: "Dividend payout %" }],
    // Filing fallback if Screener has no payout row — the AR discloses dividends.
    docTypes: ["ANNUAL_REPORT"],
    sections: ["dividend distribution policy", "dividend", "directors' report"],
    keywords: ["dividend", "payout", "per equity share", "final dividend", "interim dividend", "dividend declared"],
  },
  // A1-02 / A1-03 — the chairman's and MD/CEO's identity. The board-composition
  // table names both with their categories ("Part-time Chairman, Non-Executive";
  // "Managing Director & CEO"), which is what the name-comparing extractor needs;
  // generic "board of directors" prose describes only one of them and invites a
  // confidently wrong answer about whether the roles are split.
  "A1-02": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "composition of the board",
      "composition and category of directors",
      "board of directors and their category",
      "category of directors",
      "chairman and managing director",
      "board composition",
      "corporate governance",
      "board of directors",
    ],
    keywords: [
      "chairman",
      "chairperson",
      "managing director",
      "md & ceo",
      "chief executive officer",
      "non-executive",
      "executive director",
      "part-time chairman",
      "category",
    ],
    useGeminiNote: true,
  },
  "A1-03": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "composition of the board",
      "composition and category of directors",
      "category of directors",
      "board composition",
      "chairman",
      "corporate governance",
      "board of directors",
    ],
    keywords: [
      "chairman",
      "chairperson",
      "non-executive",
      "independent",
      "part-time chairman",
      "executive chairman",
      "category",
      "promoter",
    ],
    useGeminiNote: true,
  },
  // Numeric-from-document (keyword retrieval — already validated correct)
  "A1-01": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    keywords: [
      "independent director",
      "composition of the board",
      "board of directors",
      "non-executive",
      "executive director",
      "woman director",
    ],
  },
  // Qualitative-from-document (keyword retrieval — already validated correct)
  "A4-01": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    keywords: [
      "statutory auditor",
      "auditor's report",
      "chartered accountants",
      "appointed as auditors",
      "re-appointment of auditor",
      "rotation of auditor",
    ],
  },
  // ---- Bucket A: deep note/section retrieval for items whose data IS in the
  // harvested docs (AR notes / concall transcripts / credit ratings) but a
  // shallow keyword search missed. All previously NA; no regression to others.
  // Auditor remuneration / non-audit fees — the "Payments to the auditor" note.
  "A4-06": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["payments to the auditor", "payment to auditors", "auditor's remuneration", "remuneration to auditors", "payment to statutory auditor"],
    keywords: ["audit fee", "statutory audit", "tax audit", "other services", "reimbursement of expenses", "limited review"],
    useGeminiNote: true,
    figuresNote: true,
  },
  "A4-07": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["payments to the auditor", "payment to auditors", "auditor's remuneration", "remuneration to auditors", "payment to statutory auditor"],
    keywords: ["audit fee", "statutory audit", "remuneration", "fees", "other services"],
    useGeminiNote: true,
    figuresNote: true,
  },
  // Inter-corporate loans / Sec-186 — loans, guarantees & investments note.
  "A11-03": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["loans, guarantees and investments", "particulars of loans", "loans given", "section 186", "investments made during the year"],
    keywords: ["loan", "inter-corporate", "section 186", "guarantee", "investment in", "deposits placed"],
    useGeminiNote: true,
    figuresNote: true,
  },
  // Share-capital note: one-vote ordinary shares (A3-04) / no preferential or
  // discounted insider issuance (A3-05) → read the rights & changes-in-capital text.
  "A3-04": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["rights, preferences and restrictions", "terms/rights attached to equity shares", "rights attached to equity shares", "equity share capital", "share capital"],
    keywords: ["one vote", "per share", "voting rights", "equity shares of", "ordinary shares", "differential voting"],
  },
  "A3-05": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["share capital", "changes in equity share capital", "reconciliation of the number of shares", "preferential issue", "employee stock"],
    keywords: ["preferential allotment", "warrants", "at a discount", "bonus issue", "rights issue", "preferential basis", "employee stock option"],
  },
  // A6-05 CEO-to-median pay ratio. The number lives in the Section 197 / Rule 5(1)
  // disclosure in the Directors'-Report annexure ("ratio of the remuneration of
  // each director to the median remuneration of the employees") — NOT the generic
  // remuneration policy note (which is A12-02). Target that specific table so the
  // numeric ratio is extracted and the deterministic A6-05 band can read it.
  "A6-05": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "ratio of the remuneration of each director to the median remuneration",
      "ratio of remuneration of each director to the median",
      "the ratio of the remuneration of each director",
      "median remuneration of employees",
      "percentage increase in the median remuneration",
      "particulars of employees",
      "remuneration of directors",
    ],
    keywords: [
      "median remuneration",
      "ratio of the remuneration",
      "ratio to median",
      "median employee",
      "percentage increase in remuneration",
      "managing director",
      "times the median",
    ],
    webFallback: true,
    webQuery: "CEO managing director remuneration to median employee ratio section 197",
  },
  // Employee stock options / share-based payments note (TCS has none → GREEN).
  "A6-04": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["employee stock option", "share-based payment", "employee share-based", "stock options"],
    keywords: ["stock option", "esop", "rsu", "share-based payment", "grant", "exercise price", "dilution"],
  },
  "A12-03": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["employee stock option", "share-based payment", "stock options"],
    keywords: ["stock option", "esop", "rsu", "share-based payment", "option pool"],
  },
  // Concall candor & guidance — read the harvested earnings-call transcripts.
  "A7-04": {
    from: "document",
    docTypes: ["EARNINGS_PDF", "ANNUAL_REPORT"],
    keywords: ["guidance", "outlook", "demand", "margin", "deal", "commentary", "we expect", "management"],
  },
  // (A9-05 rating actions intentionally NOT routed to the harvested ICRA doc —
  // that rationale lists OTHER companies and produced a false red; honest NA
  // until a TCS-specific rating source is harvested.)
  // True independence — read the governance report + director profiles +
  // director-wise remuneration (tenure, fees, ties) for a per-director check.
  "A1-04": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "corporate governance",
      "brief profile of the directors",
      "profile of directors",
      "board of directors",
      "composition of the board",
      "remuneration of directors",
      "sitting fees",
    ],
    keywords: ["independent director", "tenure", "date of appointment", "sitting fees", "commission", "former employee", "related party", "years"],
    useGeminiNote: true,
    webFallback: true,
    webQuery: "independent directors true independence tenure ex-employee promoter ties",
  },
  // Overboarding — the "directorships in other companies" table IS in the
  // corporate-governance report (SEBI-mandated). Read it there (per-director
  // extractor), web only as enrichment/fallback.
  "A1-06": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "directorships in other companies",
      "number of directorships",
      "other directorships",
      "directorship in other listed",
      "directorships held in other",
      "composition of the board",
      "board of directors",
    ],
    keywords: ["directorship", "other companies", "committee membership", "other listed entities", "director", "chairperson"],
    useGeminiNote: true,
    webFallback: true,
    webQuery: "directors number of other listed company board seats overboarding",
  },
  // Board skills/competence matrix — the SEBI-mandated skills chart in the
  // corporate-governance report.
  "A1-08": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "skills / expertise / competencies",
      "chart of the skills",
      "matrix of skills",
      "core skills",
      "skills and competencies",
      "list of core skills",
      "skills, expertise and competencies",
    ],
    keywords: ["skill", "competenc", "expertise", "matrix", "identified by the board", "chart"],
    useGeminiNote: true,
  },
  // Board-meeting attendance IS disclosed in the corporate-governance report's
  // attendance table (SEBI LODR Sch. V) — read it there first, web only as a
  // fallback. The heading wording varies a lot between issuers (and banks label
  // it differently again), so cover the real-world phrasings broadly: a missed
  // heading is exactly what turns a disclosed table into a false "no data".
  "A1-07": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "attendance of directors",
      "attendance at board meetings",
      "board meeting attendance",
      "number of board meetings and attendance",
      "attendance of each director",
      "director attendance record",
      "attendance of the directors",
      "attendance record of directors",
      "meetings of the board and attendance",
      "board meetings and attendance",
      "details of board meetings",
      "dates of the board meetings",
      "number of meetings held and attended",
      "meetings held and attended",
      "attendance at the meetings",
      "attendance particulars",
      "composition, meetings and attendance",
      "composition and attendance",
      "attendance of directors at the board meetings and the last annual general meeting",
      "no. of board meetings attended",
    ],
    keywords: [
      "attendance",
      "board meetings held",
      "meetings attended",
      "meetings held during the year",
      "held and attended",
      "director",
      "last annual general meeting",
      "no. of board meetings",
      "attended out of",
      "% of attendance",
    ],
    useGeminiNote: true,
    webFallback: true,
    webQuery: "board meeting attendance record of directors",
  },
  // Reappointment / removal patterns live in the AGM notice + the Directors'
  // Report ("directors seeking appointment/re-appointment"), NOT in the generic
  // "board of directors" prose the section profile would otherwise grab — and
  // the AGM notice for the CURRENT year is the one that matters.
  "A1-10": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "directors seeking appointment",
      "director seeking re-appointment",
      "appointment and re-appointment of directors",
      "re-appointment of directors",
      "directors liable to retire by rotation",
      "retire by rotation",
      "notice of the annual general meeting",
      "special business",
      "changes in directors and key managerial personnel",
      "board of directors and key managerial personnel",
      "directors and key managerial personnel",
    ],
    keywords: [
      "re-appointment",
      "reappointment",
      "retire by rotation",
      "eligible for re-appointment",
      "appointed as",
      "ceased to be a director",
      "resigned",
      "special resolution",
      "term of five",
      "second term",
      "permanent invitee",
    ],
    useGeminiNote: true,
  },
  // CSR spend: the statutory "Annual Report on CSR Activities" annexure carries
  // the 2%-of-average-net-profit obligation, the amount spent and any unspent
  // balance. Target that annexure so the % is read from the filing (with a real
  // page citation) instead of guessed from the web.
  "A2-03": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "annual report on csr activities",
      "annual report on corporate social responsibility",
      "corporate social responsibility",
      "csr committee",
      "amount spent on csr",
      "average net profit of the company",
      "details of csr amount spent",
      "unspent corporate social responsibility",
      "csr policy",
    ],
    keywords: [
      "csr",
      "corporate social responsibility",
      "two per cent",
      "2% of the average net profit",
      "amount spent",
      "unspent",
      "prescribed csr expenditure",
      "average net profit",
      "section 135",
      "ongoing project",
    ],
    useGeminiNote: true,
  },
  // "Substance vs paper" is about MEETING CADENCE + agenda depth — the number of
  // board meetings held and the gap between them, plus what the board actually
  // considered. Point it at the meetings disclosure rather than letting the A2
  // committee profile answer it with committee composition.
  "A2-04": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "board meetings",
      "meetings of the board",
      "number of board meetings",
      "details of board meetings held",
      "dates of the board meetings",
      "information placed before the board",
      "matters placed before the board",
      "board procedure",
      "agenda",
      "familiarisation programme",
    ],
    keywords: [
      "board meetings were held",
      "meetings of the board were held",
      "gap between two",
      "not more than one hundred and twenty days",
      "agenda",
      "information placed before the board",
      "minutes",
      "board evaluation",
      "meetings held during the year",
    ],
    useGeminiNote: true,
  },
  // Holding-structure complexity: the AOC-1 subsidiary statement / "subsidiaries,
  // associates and joint ventures" list is the authoritative layer map. Without
  // this the item fell through to the generic A11 profile and often came back
  // with no citable source at all.
  "A11-01": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: [
      "statement containing salient features of the financial statement of subsidiaries",
      "form aoc-1",
      "subsidiaries, associates and joint ventures",
      "list of subsidiaries",
      "subsidiary companies",
      "names of companies which have become or ceased to be",
      "group structure",
      "holding company",
      "step-down subsidiaries",
    ],
    keywords: [
      "subsidiary",
      "subsidiaries",
      "step-down",
      "wholly owned",
      "associate",
      "joint venture",
      "holding company",
      "% of shareholding",
      "aoc-1",
    ],
    useGeminiNote: true,
  },
  // Audit-committee composition lives in a table in the corporate-governance
  // report — give it a large note window so the dedicated A2-01 extractor can
  // reconstruct independent/total members + meetings from the flattened table.
  "A2-01": {
    from: "document",
    docTypes: ["ANNUAL_REPORT"],
    sections: ["audit committee", "composition of the audit committee", "audit committee comprises", "audit committee of the board"],
    keywords: ["audit committee", "independent director", "met", "meetings", "attendance", "chairperson", "members"],
    useGeminiNote: true,
  },
  // Qualitative; document first, web fallback, else not available
  "A13-02": {
    from: "document",
    docTypes: ["EARNINGS_PDF", "ANNUAL_REPORT"],
    keywords: ["managing director", "chief executive", "capital allocation", "md & ceo", "return on capital"],
    webFallback: true,
    webQuery: "CEO capital allocation track record",
  },
};

/**
 * Per-SECTION note/section headings + synonym keywords for document items, so
 * every item in a section gets note-aware retrieval (locate the right note first)
 * and terminology coverage — not just shallow single-keyword search.
 */
const SECTION_PROFILE: Record<
  string,
  {
    sections?: string[];
    keywords?: string[];
    docTypes?: SourceDocType[];
    useGeminiNote?: boolean;
    /** The section's answers are ₹-figures statements — judge them in prose. */
    figuresNote?: boolean;
  }
> = {
  A2: {
    sections: ["audit committee", "nomination and remuneration committee", "stakeholders relationship committee", "corporate social responsibility committee", "risk management committee", "composition of the committees"],
    keywords: ["committee", "independent", "meetings held", "attendance", "chairperson", "constituted"],
  },
  A3: {
    sections: ["share capital", "equity share capital", "rights, preferences and restrictions"],
    keywords: ["one vote", "differential voting", "equity shares", "per share", "voting rights", "face value"],
  },
  A5: {
    sections: ["related party transactions", "related party disclosures", "transactions with related parties"],
    keywords: ["related party", "related parties", "arm's length", "key managerial personnel", "ordinary course of business", "subsidiaries"],
    useGeminiNote: true, // table-heavy RPT note — Gemini reads the figures
    figuresNote: true, // answers are ₹ amounts, not the band's ratio
  },
  A6: {
    sections: ["nomination and remuneration policy", "remuneration of directors", "managerial remuneration", "remuneration to key managerial"],
    keywords: ["remuneration", "commission", "variable pay", "performance linked", "perquisites", "sitting fees"],
  },
  A7a: {
    sections: [
      "contingent liabilities and commitments",
      "commitments and contingencies",
      "contingent liabilities",
      "claims against the company not acknowledged as debt",
      "contingencies",
      "contingent liability",
      "commitments",
    ],
    keywords: ["contingent", "guarantee", "claims not acknowledged as debt", "commitments", "contingencies", "disputed", "demand", "litigation"],
    useGeminiNote: true, // table-heavy CL note — Gemini reads the figures
    figuresNote: true, // answers are ₹ amounts, not the band's ratio
  },
  A8: {
    sections: [
      "material accounting policies",
      "significant accounting policies",
      "property, plant and equipment",
      "intangible assets",
      "revenue recognition",
      // Notes-to-accounts tables that carry the forensic detail the policy prose
      // never does — ageing, provisions and impairment allowances.
      ...AGEING_SECTIONS,
      "provisions",
      "impairment",
      "allowance for expected credit loss",
      "changes in accounting policies and estimates",
    ],
    keywords: [
      "capitalis",
      "capitaliz",
      "accounting policy",
      "amortis",
      "depreciation",
      "revenue is recognised",
      ...AGEING_KEYWORDS,
      "written back",
      "impairment loss",
      "change in estimate",
      "useful life",
    ],
  },
  A11: {
    sections: ["investment in subsidiaries", "subsidiaries", "cash and cash equivalents", "investments"],
    keywords: ["subsidiary", "subsidiaries", "dividend received", "cash and bank", "investment in", "step-down"],
  },
  A13: {
    sections: ["board of directors", "directors' report", "management discussion and analysis"],
    keywords: ["promoter", "family", "succession", "managing director", "founder", "chairman"],
  },
};

/**
 * Items generally absent from filings — they live in web / market data
 * (overboarding, board attendance, employee attrition, analyst/research
 * coverage, marquee-investor entry/exit, SEBI enforcement history). They try the
 * document then a web fallback; a NA here is EXPECTED and labelled as such, not a
 * silent retrieval failure.
 */
export const WEB_ONLY_ITEMS: Record<string, string> = {
  "A12-01": "employee attrition rate",
  "A15-03": "analyst research coverage brokerages",
  "A3-07": "marquee institutional investor stake entry exit",
  "A9-01": "SEBI order penalty consent order insider trading",
  // Audit-firm calibre: the statutory auditor's name is in the filing, but its
  // STANDING (Big-4 / top-national vs small local firm) isn't — so research the
  // firm's reputation on the web, then fall back to the filing for the name.
  "A4-02": "statutory auditor audit firm name reputation Big Four top national vs small local firm standing",
  // Promoter / management quality (A13) and reputation (A9-04) live in news and
  // market data, not in the annual report — they get a tailored web query and an
  // EXPECTED-NA label when web research is unavailable (no search key) or empty.
  "A9-04": "promoter group track record other listed companies governance record",
  "A13-01": "CEO professional management versus promoter-run company",
  // Look BEYOND the current company: the promoter's earlier ventures / other
  // businesses and how they fared (incl. failures / wound-up companies), not just
  // this company's listing history.
  "A13-03": "promoter founder background history vintage earlier ventures other businesses track record beyond this company including any failed or wound-up companies",
  "A13-04": "senior management leadership team tenure experience",
  "A13-05": "second line management bench strength key executives",
  "A13-06": "promoter family dispute succession feud shareholding",
  "A13-07": "promoter other businesses group companies interests",
  "A13-08": "company government dealings sensitive regulatory contracts",
  "A13-09": "promoter political connections affiliations",
  // Director reputation: google EACH board member (especially independent directors)
  // by NAME for any legal case / fraud / regulatory action elsewhere — the filing
  // only lists their seats, never their baggage (e.g. an independent director named
  // in an SBI-loan case). Web-primary + person-name search (see below).
  "A1-05": "independent director board member background legal case fraud SEBI CBI arrest bail controversy at other companies",
};

/**
 * PERSON-history items: they look at a named PERSON's conduct at OTHER entities —
 * a promoter's track record elsewhere (A9-04), earlier/other ventures (A13-03),
 * other material businesses (A13-07), the CEO's credibility (A13-02), and each
 * DIRECTOR's reputation (A1-05, e.g. an independent director named in a loan-fraud
 * case). The relevant web hit is about a DIFFERENT company linked by the person, so
 * the subject-company relevance filter would wrongly drop exactly the signal we want
 * ("the director was arrested in the SBI case" — never names this company). For
 * these we skip that filter, search each person BY NAME, and tell the extractor it
 * MAY report facts about the person's other entities. Web-sourced → low confidence
 * and cross-checked before any RED. (Kept as one exported set for the routing +
 * grounding + name-search paths that all key off it.)
 */
export const PROMOTER_ELSEWHERE_ITEMS = new Set<string>(["A1-05", "A9-04", "A13-02", "A13-03", "A13-07"]);

function defaultDocTypesForSection(sectionCode: string): SourceDocType[] {
  if (sectionCode === "A13") return ["EARNINGS_PDF", "ANNUAL_REPORT"];
  if (sectionCode === "A7") return ["EARNINGS_PDF", "ANNUAL_REPORT"];
  if (sectionCode === "A9") return ["ANNOUNCEMENT", "ANNUAL_REPORT"];
  return ["ANNUAL_REPORT"];
}

function keywordsFromItem(item: EngineItem): string[] {
  const base = `${item.item} ${item.sourceHint ?? ""}`.toLowerCase();
  const words = base.split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  return Array.from(new Set(words)).slice(0, 8);
}

function defaultStrategy(item: EngineItem): EvidenceStrategy {
  // Items in a profiled section read from the annual-report notes/sections —
  // even NUMERIC ones, because their figures live in the AR notes (contingent
  // liabilities, RPT, committees), not in the Tier-1 Screener page.
  const profile = SECTION_PROFILE[item.sectionCode];
  if (profile) {
    return {
      from: "document",
      docTypes: profile.docTypes ?? defaultDocTypesForSection(item.sectionCode),
      sections: profile.sections,
      keywords: Array.from(new Set([...(profile.keywords ?? []), ...keywordsFromItem(item)])).slice(0, 12),
      useGeminiNote: profile.useGeminiNote,
      figuresNote: profile.figuresNote,
      readAllYears: HISTORY_ITEMS.has(item.id),
    };
  }
  if (kindOf(item) === "NUMERIC") {
    const longest = item.item
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)[0];
    return {
      from: "screener",
      screenerFields: longest ? [{ kind: "ratio", match: new RegExp(longest, "i"), label: item.item }] : [],
    };
  }
  return {
    from: "document",
    docTypes: defaultDocTypesForSection(item.sectionCode),
    keywords: keywordsFromItem(item),
  };
}

/** Pure routing function — pick where an item's evidence comes from. */
export function evidenceStrategyFor(item: EngineItem): EvidenceStrategy {
  const explicit = STRATEGY_BY_ID[item.id];
  // History items read every year regardless of which strategy defines them, so
  // the exemption can't be forgotten when an explicit strategy is added later.
  const base = explicit
    ? { ...explicit, readAllYears: explicit.readAllYears ?? HISTORY_ITEMS.has(item.id) }
    : defaultStrategy(item);
  // Web/market-data items: try the document, then web; an empty result is an
  // EXPECTED NA (honest gap), not a failure.
  const webQuery = WEB_ONLY_ITEMS[item.id];
  if (webQuery && !base.expectedNa) {
    return { ...base, webFallback: true, webQuery: base.webQuery ?? webQuery, expectedNa: true };
  }
  return base;
}

// ---------------------------------------------------------------------------
// getEvidence
// ---------------------------------------------------------------------------

export async function getEvidence(item: EngineItem, runId: string): Promise<Evidence> {
  const ev = await getEvidenceInner(item, runId);
  // Anchor the extractor to the subject company so it can't drift to a namesake
  // (a real failure mode: "Nora Enterprises" → "De Nora India"; "Trent" → "Severn
  // Trent"). Attached on every path; the analyzer refuses evidence about anyone else.
  if (ev.companyName == null) {
    const c = await loadCompany(runId);
    if (c?.name) ev.companyName = c.name;
  }
  // Promoter-track-record-elsewhere items assess a DIFFERENT company linked by the
  // promoter — flag it so the extractor relaxes its subject-only grounding.
  if (PROMOTER_ELSEWHERE_ITEMS.has(item.id)) ev.crossEntity = true;
  return ev;
}

async function getEvidenceInner(item: EngineItem, runId: string): Promise<Evidence> {
  const kind = kindOf(item);
  const strategy = evidenceStrategyFor(item);

  if (strategy.from === "screener") {
    const s = await getScreenerEvidence(runId, strategy, kind);
    if (s.status === "found") return s;
    // Screener didn't carry the row/field → fall back to the filing when the
    // strategy configured one (so a missing Screener label doesn't blank the item).
    if (strategy.sections?.length || strategy.keywords?.length) {
      const doc = await getDocumentEvidence(runId, strategy, kind);
      if (doc.status === "found") return doc;
    }
    return s;
  }

  // Web-PRIMARY items (designated web/market-data: promoter vintage/family/
  // political, SEBI history, attrition, analyst coverage, marquee investors).
  // The filing rarely covers these, and a loosely-related section (e.g. "board
  // of directors") would otherwise pre-empt the web and yield a NA — so search
  // the WEB FIRST, then fall back to the document, then an honest Expected-NA.
  if (strategy.expectedNa && strategy.webFallback) {
    // For a PRIVATE company the uploaded due-diligence report / financials are
    // authoritative and the web is mostly namesake noise — read the documents FIRST
    // so a stray web hit about a same-named public company can't pre-empt them.
    if (await isUnlistedRun(runId)) {
      const docFirst = await getDocumentEvidence(runId, strategy, kind);
      if (docFirst.status === "found") return docFirst;
    }
    const company = await loadCompany(runId);
    // Person-track-record items get the promoter/director NAMES so the researcher
    // can google the actual person (loaded once per run; empty for other items).
    const people = PROMOTER_ELSEWHERE_ITEMS.has(item.id) ? await loadSubjectPeople(runId) : [];
    const web = await getWebEvidence(item, company, strategy, kind, people);
    if (web.status === "found") return web;
    const docFb = await getDocumentEvidence(runId, strategy, kind);
    if (docFb.status === "found") return docFb;
    return { status: "not_available", from: "web", kind, note: web.note ?? docFb.note };
  }

  // Filing-PRIMARY items: document first, then an optional web fallback.
  const doc = await getDocumentEvidence(runId, strategy, kind);
  if (doc.status === "found") return doc;

  if (strategy.webFallback) {
    const company = await loadCompany(runId);
    const people = PROMOTER_ELSEWHERE_ITEMS.has(item.id) ? await loadSubjectPeople(runId) : [];
    const web = await getWebEvidence(item, company, strategy, kind, people);
    if (web.status === "found") return web;
    return { status: "not_available", from: "web", kind, note: web.note ?? doc.note };
  }
  return { status: "not_available", from: strategy.from, kind, note: doc.note };
}

async function loadCompany(runId: string): Promise<Company | null> {
  const run = await prisma.analysisRun.findUnique({ where: { id: runId }, include: { company: true } });
  return run?.company ?? null;
}

// Is this run for an UNLISTED company (no ticker)? Memoised per run — it drives
// item applicability (listed-only items are N/A for unlisted companies).
const unlistedCache = new Map<string, Promise<boolean>>();

/** Reset the per-run unlisted cache (tests). */
export function resetUnlistedCache(): void {
  unlistedCache.clear();
}

export function isUnlistedRun(runId: string): Promise<boolean> {
  const cached = unlistedCache.get(runId);
  if (cached) return cached;
  const p = loadCompany(runId).then((c) => !!c && !c.ticker);
  unlistedCache.set(runId, p);
  return p;
}

// The run's HARVESTED SOURCE, read ONCE per run.
//
// Every item used to re-read these rows for itself, and the rows are the heavy
// ones: a document carries the whole annual report in `extractedText` (megabytes)
// and the Screener page carries the full Tier-1 `structuredData` blob. A 106-item
// pass therefore dragged the same tens of megabytes across the Cloudflare D1 HTTP
// API a hundred times over. That is what produced the mid-run
// "Request timed out: POST …/d1/…/raw" failures in the INDIAMART re-run — two
// `sourceDoc.findMany` calls blew the whole retry budget and cost ~5 minutes each.
// Neither the document set nor the Tier-1 page changes while a run is analysed
// (a re-harvest starts a new process), so read each once and filter in memory.
const runDocsCache = new Map<string, Promise<SourceDoc[]>>();
const screenerPageCache = new Map<string, Promise<SourceDoc | null>>();

/** Reset the per-run harvested-source caches (tests). */
export function resetRunDocsCache(): void {
  runDocsCache.clear();
  screenerPageCache.clear();
}

/** Memoise a per-run read, evicting the entry if it fails so a blip isn't sticky. */
function memoRun<T>(cache: Map<string, Promise<T>>, runId: string, read: () => Promise<T>): Promise<T> {
  const cached = cache.get(runId);
  if (cached) return cached;
  const p = read().catch((e) => {
    // A transient D1 failure must not poison the rest of the run with a rejected
    // promise — drop it so the next item retries the read.
    cache.delete(runId);
    throw e;
  });
  cache.set(runId, p);
  return p;
}

/** Every OK, text-bearing SourceDoc for a run (all types) — one read per run. */
function loadRunDocs(runId: string): Promise<SourceDoc[]> {
  return memoRun(runDocsCache, runId, () =>
    prisma.sourceDoc.findMany({
      where: { runId, fetchStatus: "OK", extractedText: { not: null } },
      orderBy: { createdAt: "asc" }, // harvester stores most-recent first
    }),
  );
}

/** The run's Tier-1 Screener page (with `structuredData`) — one read per run. */
function loadScreenerPage(runId: string): Promise<SourceDoc | null> {
  return memoRun(screenerPageCache, runId, async () =>
    (await prisma.sourceDoc.findFirst({
      where: { runId, type: "SCREENER_PAGE", fetchStatus: "OK" },
      orderBy: { updatedAt: "desc" },
    })) ?? null,
  );
}

// Promoter / director NAMES for this run — so the researcher can google the actual
// PERSON (how you find a promoter's OTHER-company history that never names this
// company). Extracted once from the harvested board/promoter section, memoised.
// Best-effort: any failure (no docs, no LLM quota) returns [] and the researcher
// simply falls back to company-anchored search — never breaks evidence.
const peopleCache = new Map<string, Promise<string[]>>();

/** Reset the per-run subject-people cache (tests). */
export function resetSubjectPeopleCache(): void {
  peopleCache.clear();
}

const NAMES_SCHEMA = {
  type: "object",
  properties: { names: { type: "array", items: { type: "string" } } },
  required: ["names"],
  additionalProperties: false,
} as const;

/** Clean a raw name list: strip honorifics, keep two-word person names, de-dupe. */
function cleanNames(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const n = (r ?? "").replace(/^(mr|ms|mrs|dr|capt|shri|smt|prof)\.?\s+/i, "").trim();
    if (n.length >= 4 && /\s/.test(n) && !seen.has(n.toLowerCase())) {
      seen.add(n.toLowerCase());
      out.push(n);
    }
  }
  return out;
}

/** Promoter/director names from the harvested annual-report board/promoter section. */
async function boardNamesFromFilings(runId: string, companyName: string): Promise<string[]> {
  try {
    const docs = (await loadRunDocs(runId)).filter((d) => d.type !== "SCREENER_PAGE");
    if (!docs.length) return [];
    // Newest filing first: the board named in last year's report may already
    // have changed, and it is the CURRENT directors we have to vet.
    const passages = extractSectionPassages(
      rankDocsByRecency(docs),
      ["board of directors", "promoter", "promoters", "directors", "shareholding pattern"],
      6000,
      3000,
    );
    if (!passages.length) return [];
    const prompt =
      `From these annual-report excerpts for ${companyName}, list the FULL NAMES of the PROMOTERS and BOARD ` +
      `DIRECTORS — individual PEOPLE only (never company / entity names). Return a JSON array "names".\n\n` +
      passages.map((x) => x.text).join("\n---\n").slice(0, 8000);
    const { data } = await callJSON<{ names: string[] }>("bulkClassify", { prompt, temperature: 0 }, NAMES_SCHEMA);
    return data.names ?? [];
  } catch {
    return [];
  }
}

/**
 * The CURRENT board from the web. The latest published annual report LAGS — a
 * director appointed after it (a freshly-inducted independent director) won't be in
 * the filing at all, so relying on the AR alone silently skips exactly the person
 * who might carry a live legal issue. A quick web lookup recovers the current board.
 */
async function currentBoardFromWeb(company: Company | null): Promise<string[]> {
  try {
    if (!company?.name && !company?.ticker) return [];
    const query = buildWebQuery(company, "current board of directors independent directors");
    const res = await webResearcher.search(query);
    if (res.status !== "ok" || !res.results.length) return [];
    const text = res.results
      .slice(0, 5)
      .map((h) => `${h.title ?? ""} ${h.snippet ?? ""}`)
      .join("\n")
      .slice(0, 4000);
    if (!text.trim()) return [];
    const { data } = await callJSON<{ names: string[] }>(
      "bulkClassify",
      {
        prompt:
          `From these web snippets about ${company?.name ?? "the company"}'s board, list the FULL NAMES of the ` +
          `CURRENT board directors — individual PEOPLE only. Return a JSON array "names".\n\n${text}`,
        temperature: 0,
      },
      NAMES_SCHEMA,
    );
    return data.names ?? [];
  } catch {
    return [];
  }
}

export function loadSubjectPeople(runId: string): Promise<string[]> {
  const cached = peopleCache.get(runId);
  if (cached) return cached;
  const p = (async () => {
    const company = await loadCompany(runId).catch(() => null);
    // Current board (web) FIRST so recent appointees rank ahead of the stale AR list,
    // then the annual-report names. Both best-effort — either empty → the other still
    // works; both empty → company-anchored search (no regression).
    const [webNames, filingNames] = await Promise.all([
      currentBoardFromWeb(company),
      boardNamesFromFilings(runId, company?.name ?? "the company"),
    ]);
    // Cover the WHOLE board, not a sample: the one director carrying a legal
    // issue is not reliably in the first few names. Bounded by the same knob the
    // research sweep uses, so the cap is set in one place.
    return cleanNames([...webNames, ...filingNames]).slice(0, maxResearchPeople());
  })();
  peopleCache.set(runId, p);
  return p;
}

// Company size (₹ crore) for materiality scaling — read once per run from the
// Tier-1 SCREENER_PAGE and memoised (it does not change within a run).
const scaleCache = new Map<string, Promise<CompanyScale | null>>();

/** Reset the per-run company-scale cache (tests). */
export function resetCompanyScaleCache(): void {
  scaleCache.clear();
}

// Whether this company has NO identified promoter — read once per run from the
// Tier-1 shareholding series and memoised. Kept as run-level context rather than
// inferred from a finding's wording, so the judgement is the same no matter
// which source answered a given item.
const noPromoterCache = new Map<string, Promise<boolean>>();

/** Reset the per-run no-promoter cache (tests). */
export function resetNoPromoterCache(): void {
  noPromoterCache.clear();
}

/**
 * Does the Tier-1 shareholding show a company with no promoter at all?
 *
 * Authoritative and source-independent: the shareholding series says so
 * directly, whereas a web-researched finding only sometimes mentions it. False
 * when there is no Tier-1 data to read (never assert a governance fact we
 * haven't seen).
 */
export function loadNoPromoter(runId: string): Promise<boolean> {
  const cached = noPromoterCache.get(runId);
  if (cached) return cached;
  const p = (async () => {
    try {
      const page = await loadScreenerPage(runId);
      if (!page?.structuredData) return false;
      const data = page.structuredData as unknown as ScreenerStructuredData;
      const series = getShareholdingSeries(data, "promoters");
      return series ? hasNoPromoter(series.values) : false;
    } catch {
      return false;
    }
  })();
  noPromoterCache.set(runId, p);
  return p;
}

/** The company's net worth / revenue / PAT from Tier-1 structuredData, or null. */
export function loadCompanyScale(runId: string): Promise<CompanyScale | null> {
  const cached = scaleCache.get(runId);
  if (cached) return cached;
  const p = (async () => {
    const page = await loadScreenerPage(runId);
    if (!page?.structuredData) return null;
    return companyScaleFrom(page.structuredData as unknown as ScreenerStructuredData);
  })();
  scaleCache.set(runId, p);
  return p;
}

// ---------------------------------------------------------------------------
// Tier-1: structured Screener evidence (read or computed; no LLM)
// ---------------------------------------------------------------------------

function latestNonNull(values: Array<string | null>): string | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (v != null && v.trim() !== "") return v.trim();
  }
  return null;
}

async function getScreenerEvidence(
  runId: string,
  strategy: EvidenceStrategy,
  kind: ItemKind,
): Promise<Evidence> {
  const page = await loadScreenerPage(runId);
  if (!page?.structuredData) {
    return { status: "not_available", from: "screener", kind, note: "no SCREENER_PAGE structuredData" };
  }
  const data = page.structuredData as unknown as ScreenerStructuredData;
  const citation: EvidenceCitation = {
    sourceDocId: page.id,
    sourceUrl: page.sourceUrl,
    docType: "SCREENER_PAGE",
    docName: page.name,
    page: null,
  };

  const structured: Record<string, string> = {};
  let series: Evidence["series"];
  const notes: string[] = [];
  // Set when the figure is real but its checklist band does not apply to this
  // kind of company — the flag engine then reports NEUTRAL with the reason
  // rather than a confidently wrong red.
  let notMeaningful: string | undefined;
  // When the Screener page was scraped. A re-analysis does NOT re-harvest, so a
  // Tier-1 figure can silently be months old (the "is this pledging number
  // current?" question). Surface it instead of leaving the reader to guess.
  const capturedAt = typeof data.capturedAt === "string" ? data.capturedAt : null;

  for (const field of strategy.screenerFields ?? []) {
    if (field.kind === "ratio") {
      const v = findRatio(data, field.match);
      if (v != null) structured[field.label] = v;
    } else if (field.kind === "shareholding") {
      const s = getShareholdingSeries(data, field.series);
      if (s) {
        const latest = latestNonNull(s.values);
        if (latest != null) structured[field.label] = latest;
        series = { label: field.label, periods: s.periods, values: s.values };
        // A company that NEVER had a promoter reads as "0% promoter holding",
        // which the checklist's "<26% is a red" band condemns as a collapsing
        // promoter stake. See hasNoPromoter().
        if (field.series === "promoters" && hasNoPromoter(s.values)) {
          notMeaningful = NO_PROMOTER_REASON;
        }
      }
    } else if (field.kind === "seriesRow") {
      // A whole financial-table row read as a multi-year series (trend items).
      const row = findSeriesRow(data, field.match);
      if (row) {
        const latest = latestNonNull(row.values);
        if (latest != null) structured[field.label] = latest;
        series = { label: field.label, periods: row.periods, values: row.values };
      }
    } else {
      // computed-from-financials numeric kind
      const c = computeNumeric(data, field.kind);
      if (c) {
        structured[field.label] = c.value;
        if (c.note) notes.push(c.note);
        if (c.notMeaningful) notMeaningful = c.notMeaningful;
      }
    }
  }

  if (Object.keys(structured).length === 0) {
    return { status: "not_available", from: "screener", kind, note: "structured field(s) not present on the Screener page" };
  }
  const staleness = tier1StalenessNote(capturedAt);
  if (staleness) notes.push(staleness);
  return {
    status: "found",
    from: "screener",
    kind,
    structured,
    series,
    citation,
    sourceYear: series ? periodYear(latestPeriodOf(series)) : null,
    notMeaningful,
    note: notes.join("; ") || undefined,
  };
}

/** Explanation attached to a promoter-holding item at a company with no promoter. */
export const NO_PROMOTER_REASON =
  "the company has no identified promoter (professionally managed and widely held), " +
  "so a promoter-shareholding band does not apply";

/**
 * Does this promoter-holding series mean "there has never been a promoter",
 * rather than "the promoter sold down"?
 *
 * The distinction decides the flag. A widely-held, professionally-managed
 * company — HDFC Bank, ICICI, ITC, L&T, Infosys — reports 0% promoter holding
 * throughout, and reading that against the checklist's "<26% is a red" band
 * accuses it of a collapsing promoter stake it never had. But a promoter who
 * ACTUALLY exited (40% → 0%) is a genuine red, so we require the holding to be
 * ~zero across the WHOLE series, not just at the end. Pure + exported for tests.
 */
export function hasNoPromoter(values: Array<string | null>): boolean {
  const nums = values
    .map((v) => (v == null || v.trim() === "" ? null : Number(v.replace(/[,%\s]/g, ""))))
    .filter((n): n is number => n != null && Number.isFinite(n));
  if (!nums.length) return false;
  return nums.every((n) => n < 0.5);
}

/** How old a Tier-1 scrape may be before we say so in the evidence (days). */
const TIER1_STALE_DAYS = 45;

/**
 * A note when the Screener page behind a Tier-1 figure was scraped a while ago.
 * Re-analysing a run does NOT re-harvest, so pledging / shareholding / ratio
 * values can silently be months old. This makes that visible rather than
 * presenting a stale number as current. Returns null for a fresh scrape.
 */
export function tier1StalenessNote(
  capturedAt: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!capturedAt) return null;
  const t = new Date(capturedAt).getTime();
  if (Number.isNaN(t)) return null;
  const days = Math.floor((now.getTime() - t) / 86_400_000);
  if (days < TIER1_STALE_DAYS) return null;
  return `Screener data last refreshed ${days} days ago (${capturedAt.slice(0, 10)}) — re-harvest for a current figure`;
}

/** The period label of the latest non-empty value in a series (e.g. "Sep 2025"). */
export function latestPeriodOf(
  series: { periods: string[]; values: Array<string | null> } | undefined,
): string | null {
  if (!series) return null;
  for (let i = series.values.length - 1; i >= 0; i--) {
    const v = series.values[i];
    if (v != null && v.trim() !== "") return series.periods[i]?.trim() || null;
  }
  return null;
}

/** The 4-digit year inside a Screener period label ("Sep 2025" → 2025), else null. */
export function periodYear(label: string | null): number | null {
  const m = (label ?? "").match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : null;
}

// ---------------------------------------------------------------------------
// Tier-2: document retrieval — note/section-aware, with keyword fallback
// ---------------------------------------------------------------------------

const MAX_PASSAGES = 4;
const MAX_EVIDENCE_CHARS = 6500;
const PER_PASSAGE_CHARS = 1800;
const SECTION_CHARS = 4500; // window extracted for a located note/section
// Gemini note reading gets a larger window so the whole table is visible.
// Note windows are generous so a full table-heavy note (all its sub-categories)
// reaches the model — a truncated CL note would drop sub-items to a false NA.
const NOTE_BUDGET_CHARS = 18_000;
const NOTE_SECTION_CHARS = 9000;

async function getDocumentEvidence(
  runId: string,
  strategy: EvidenceStrategy,
  kind: ItemKind,
): Promise<Evidence> {
  // Unlisted runs carry a small, hand-uploaded doc set (financial statements + a
  // due-diligence report + a deck), ALL stored under one type. Don't let a
  // strategy's docType filter hide a relevant upload — search every uploaded doc so
  // items get fed the FADD/FS content instead of falling to a false NA.
  const unlisted = await isUnlistedRun(runId);
  // Read once per run (loadRunDocs), then narrow by type HERE — the same predicate
  // the query used to carry, minus a multi-megabyte round trip per item.
  const wanted = new Set<string>(strategy.docTypes ?? []);
  const docs = (await loadRunDocs(runId)).filter((d) =>
    unlisted ? d.type !== "SCREENER_PAGE" : wanted.has(d.type),
  );
  if (!docs.length) {
    return { status: "not_available", from: "document", kind, note: "no documents with extracted text" };
  }

  const note = !!strategy.useGeminiNote;
  const extract = (from: SourceDoc[]): EvidencePassage[] => {
    // 1) Note/section-aware: locate the relevant heading and extract the whole note.
    const bySection = from.length && strategy.sections?.length
      ? extractSectionPassages(
          from,
          strategy.sections,
          note ? NOTE_BUDGET_CHARS : MAX_EVIDENCE_CHARS,
          note ? NOTE_SECTION_CHARS : SECTION_CHARS,
          // The item's own keywords disambiguate which occurrence of a heading
          // is the real disclosure rather than a contents-page cross-reference.
          strategy.keywords,
        )
      : [];
    // 2) Fall back to keyword scoring when no heading matched.
    return bySection.length ? bySection : retrievePassages(from, strategy.keywords ?? []);
  };

  // RECENCY FIRST. A run holds several years of filings at once, and keyword
  // scoring treats them equally — so last year's annual report could out-score
  // this year's and answer the item (board composition read from FY2024-25 while
  // the rest of the report ran on FY2025-26). For a governance checklist a
  // stale answer is a WRONG answer, so we read the NEWEST year's documents
  // first and only widen to the older ones when the newest genuinely doesn't
  // carry the answer. When no document is dated (e.g. unlisted uploads) this
  // collapses to the previous single pass — no behaviour change.
  const ranked = rankDocsByRecency(docs);
  const newest = strategy.readAllYears ? [] : newestDocs(ranked);
  const passes = newest.length && newest.length < ranked.length ? [newest, ranked] : [ranked];

  let passages: EvidencePassage[] = [];
  for (const set of passes) {
    passages = extract(set);
    if (passages.length) break;
  }
  if (!passages.length) {
    return { status: "not_available", from: "document", kind, note: "no matching note/section or keyword passages" };
  }
  // Freshness is asserted over the documents that ACTUALLY CONTRIBUTED passages
  // — never the run's newest year. On the fallback pass the answer comes from an
  // older filing, and telling the model "answer from FY2026" when it is holding
  // FY2024 text invites exactly the mislabelling this whole change exists to stop.
  const contributing = passages.map((p) => ({ name: p.citation.docName ?? null }));
  return {
    status: "found",
    from: "document",
    kind,
    mode: note ? "note" : undefined,
    passages,
    citation: passages[0].citation,
    sourceYear: latestDocYear(contributing),
    freshness: freshnessNote(contributing) ?? undefined,
  };
}

/**
 * The most SUBSTANTIVE occurrence of a heading.
 *
 * A heading appears many times in an annual report — in the contents page, in a
 * cross-reference, and once at the actual disclosure. Digit density alone finds
 * financial notes well but misleads on governance tables: a "board of directors"
 * mention next to a figures table can out-score the real composition table. So
 * the window is scored on digits AND on how many of the item's own keywords it
 * contains, which is what distinguishes the disclosure from a passing mention.
 */
function bestHeadingHit(
  lower: string,
  heading: string,
  keywords: string[] = [],
): { offset: number; score: number } | null {
  const kws = keywords.map((k) => k.toLowerCase()).filter(Boolean);
  let best = -1;
  let bestScore = -1;
  let from = 0;
  for (;;) {
    const i = lower.indexOf(heading, from);
    if (i < 0) break;
    const window = lower.slice(i + heading.length, i + heading.length + 1200);
    const digits = (window.match(/\d/g) ?? []).length;
    // Keyword hits are weighted so a term-rich window beats a merely numeric one,
    // while digits still break ties between equally on-topic candidates.
    const score = digits + countHits(window, kws) * 25;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
    from = i + heading.length;
  }
  return best < 0 ? null : { offset: best, score: bestScore };
}

function pageAtOffset(text: string, offset: number): number | null {
  const re = /=====\s*PAGE\s+(\d+)\s*=====/g;
  let page: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index <= offset) page = Number(m[1]);
    else break;
  }
  return page;
}

/** Locate each note/section heading and extract its whole body (token-budgeted). */
function extractSectionPassages(
  docs: SourceDoc[],
  headings: string[],
  budgetMax: number = MAX_EVIDENCE_CHARS,
  sectionChars: number = SECTION_CHARS,
  keywords: string[] = [],
): EvidencePassage[] {
  // Collect EVERY heading hit first, then keep the best-scoring ones.
  //
  // Taking the first headings that happened to match meant a note-budgeted item
  // (only ~2 passages fit) could spend both on weak early matches — a mention in
  // the contents page, a passing cross-reference — while the heading that names
  // the actual table, further down the list, never got read. In a 400-page bank
  // annual report that is the difference between a full attendance table and
  // "no data". Ranking by how much the window looks like the disclosure fixes it.
  interface Candidate {
    score: number;
    order: number;
    doc: SourceDoc;
    text: string;
    at: number;
  }
  const candidates: Candidate[] = [];
  let order = 0;
  for (const doc of docs) {
    const text = doc.extractedText ?? "";
    if (!text) continue;
    const lower = text.toLowerCase();
    for (const heading of headings) {
      const hit = bestHeadingHit(lower, heading.toLowerCase(), keywords);
      if (!hit) continue;
      candidates.push({ score: hit.score, order: order++, doc, text, at: hit.offset });
    }
  }
  // Best first; ties keep document (recency) then heading-list order, so a more
  // specific heading still wins over a generic one at equal evidence.
  candidates.sort((a, b) => (b.score - a.score) || (a.order - b.order));

  const out: EvidencePassage[] = [];
  const seen = new Set<string>();
  let budget = budgetMax;
  for (const c of candidates) {
    if (out.length >= MAX_PASSAGES || budget <= 0) break;
    // Several headings often resolve to the same place in the document; keeping
    // both would burn the budget on one passage twice.
    const key = `${c.doc.id}:${Math.floor(c.at / 500)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const body = c.text.slice(c.at, c.at + sectionChars).trim().slice(0, budget);
    if (!body) continue;
    budget -= body.length;
    out.push({
      text: body,
      citation: {
        sourceDocId: c.doc.id,
        sourceUrl: c.doc.sourceUrl,
        page: pageAtOffset(c.text, c.at),
        docType: c.doc.type as SourceDocType,
        docName: c.doc.name,
      },
    });
  }
  return out;
}

interface PageChunk {
  page: number | null;
  text: string;
}

function chunkText(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** Split extracted text into page-tagged chunks using the harvester's "===== PAGE N =====" markers. */
function splitPages(text: string): PageChunk[] {
  const re = /=====\s*PAGE\s+(\d+)\s*=====/g;
  const matches = [...text.matchAll(re)];
  if (!matches.length) {
    return chunkText(text, 3000).map((t) => ({ page: null, text: t }));
  }
  const pages: PageChunk[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? text.length) : text.length;
    pages.push({ page: Number(m[1]), text: text.slice(start, end).trim() });
  }
  return pages;
}

function sliceAroundKeywords(text: string, kws: string[], radius: number): string {
  const lower = text.toLowerCase();
  let idx = -1;
  for (const k of kws) {
    const j = lower.indexOf(k);
    if (j >= 0 && (idx < 0 || j < idx)) idx = j;
  }
  if (idx < 0) return text.slice(0, radius * 2).trim();
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + radius);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}

function countHits(haystackLower: string, kws: string[]): number {
  let n = 0;
  for (const k of kws) {
    let from = 0;
    for (;;) {
      const i = haystackLower.indexOf(k, from);
      if (i < 0) break;
      n++;
      from = i + k.length;
    }
  }
  return n;
}

/** Keyword-score page chunks across docs and return the top passages (fallback path). */
function retrievePassages(docs: SourceDoc[], keywords: string[]): EvidencePassage[] {
  const kws = keywords.map((k) => k.toLowerCase()).filter(Boolean);
  if (!kws.length) return [];

  const scored: Array<{ score: number; doc: SourceDoc; chunk: PageChunk }> = [];
  for (const doc of docs) {
    for (const chunk of splitPages(doc.extractedText ?? "")) {
      const score = countHits(chunk.text.toLowerCase(), kws);
      if (score > 0) scored.push({ score, doc, chunk });
    }
  }
  scored.sort((a, b) => b.score - a.score); // stable in Node — ties keep doc/page order

  const passages: EvidencePassage[] = [];
  let budget = MAX_EVIDENCE_CHARS;
  for (const s of scored) {
    if (passages.length >= MAX_PASSAGES || budget <= 0) break;
    const text = sliceAroundKeywords(s.chunk.text, kws, PER_PASSAGE_CHARS / 2).slice(0, budget);
    if (!text.trim()) continue;
    budget -= text.length;
    passages.push({
      text,
      citation: { sourceDocId: s.doc.id, sourceUrl: s.doc.sourceUrl, page: s.chunk.page, docType: s.doc.type as SourceDocType, docName: s.doc.name },
    });
  }
  return passages;
}

// ---------------------------------------------------------------------------
// Web fallback
// ---------------------------------------------------------------------------

// Social / user-generated / low-credibility hosts: never a governance source.
const BLOCKED_WEB_HOSTS = [
  "facebook.com", "instagram.com", "twitter.com", "x.com", "reddit.com",
  "quora.com", "pinterest.com", "tiktok.com", "youtube.com", "linkedin.com",
  "threads.net",
];

/** True if the URL's host is a blocked social/UGC domain. */
function isBlockedHost(url: string): boolean {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = url.toLowerCase();
  }
  return BLOCKED_WEB_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}

// Generic name words that aren't distinctive enough to match a result on.
const COMPANY_STOPWORDS = new Set([
  "limited", "ltd", "services", "service", "company", "corporation", "corp",
  "industries", "india", "indian", "group", "holdings", "enterprises", "the",
]);

/** Distinctive lowercased tokens identifying the company (name words + ticker). */
function companyTokens(company: Company | null): string[] {
  const toks = new Set<string>();
  for (const w of (company?.name ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 4 && !COMPANY_STOPWORDS.has(w)) toks.add(w);
  }
  const ticker = (company?.ticker ?? "").toLowerCase();
  if (ticker.length >= 2) toks.add(ticker);
  return [...toks];
}

/** A web hit is relevant only if it actually mentions the company (title/snippet/url). */
function mentionsCompany(hay: string, tokens: string[]): boolean {
  if (!tokens.length) return true; // no distinctive token to filter on — don't over-filter
  const h = hay.toLowerCase();
  return tokens.some((t) => h.includes(t));
}

/** Collapse to lowercase alphanumerics-separated-by-single-spaces for phrase matching. */
function normalizeForMatch(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Is a web hit really about THIS company? For a LISTED company (has a ticker,
 * strong web presence) a distinctive-token match is enough. For a PRIVATE/UNLISTED
 * company the web presence is weak and ambiguous, so a single common token slips
 * in a namesake ("Nora Enterprises" → "De Nora India"); there we require the FULL
 * registered name to appear as a contiguous phrase. Pure + exported for testing.
 */
export function webHitRelevant(hayText: string, company: Company | null): boolean {
  const hay = normalizeForMatch(hayText);
  const fullName = normalizeForMatch(company?.name ?? "");
  if (!company?.ticker && fullName) {
    // Private company: demand the whole registered name, so a shared word can't
    // pull in a differently-named entity.
    return hay.includes(fullName);
  }
  return mentionsCompany(hay, companyTokens(company));
}

/**
 * Build a web-research query anchored to THIS Indian listed company. A bare
 * ticker/short name ("Trent") collides with same-named foreign entities ("Severn
 * Trent PLC"), which produced confidently-wrong web verdicts. Since the product
 * only ever analyses Indian listed companies, we append an India / exchange anchor
 * (and prefer the full registered name over a short ticker) so the researcher
 * returns the right entity. Pure + exported for unit testing.
 */
export function buildWebQuery(company: Company | null, topic: string): string {
  const fullName = (company?.name ?? "").trim();
  const ticker = (company?.ticker ?? "").trim();
  const name = fullName || ticker;
  if (!name) return topic.trim();
  // Anchor once: the registered name, plus "India" and the NSE/BSE ticker when the
  // name itself isn't already India-qualified, so search disambiguates the country.
  const alreadyIndian = /\bindia\b|\blimited\b|\bltd\b/i.test(name);
  const anchorBits = [name];
  if (!alreadyIndian) anchorBits.push("India");
  if (ticker && ticker.toLowerCase() !== name.toLowerCase()) anchorBits.push(`(NSE: ${ticker})`);
  return [anchorBits.join(" "), topic].filter(Boolean).join(" ").trim();
}

/**
 * TIER-3 "research like an analyst" items: reputation / integrity / legal / market
 * intel that a filing won't tell you (or only tells you the flattering half). Instead
 * of one shallow query, we run SEVERAL analyst-style searches (plain, adverse-terms,
 * and Valuepickr/forum), pool the results, and prefer INDEPENDENT sources over the
 * company's own filings. Matches how a human vets a promoter: google the topic a few
 * different ways, read the news and forums — not the company's website.
 */
const RESEARCH_ITEMS = new Set<string>([
  "A1-05", "A1-06", "A3-07", "A4-02", "A6-02",
  "A9-01", "A9-02", "A9-04", "A9-05",
  "A10-02", "A10-03", "A12-01", "A12-02",
  "A13-01", "A13-02", "A13-03", "A13-04", "A13-05", "A13-06", "A13-07", "A13-08", "A13-09",
  "A15-03",
]);

/** Adverse-signal terms that make a search actually hunt for problems, not PR. */
const ADVERSE_QUERY_TERMS = "controversy OR fraud OR default OR litigation OR SEBI OR probe OR penalty OR scam";

/**
 * How a human analyst actually vets a named director: not one search, but a
 * battery of DIFFERENT angles, because each source class indexes a different
 * kind of trouble. Criminal reporting, regulatory orders, court records, lender
 * distress signals and investor forums barely overlap — a person can be clean in
 * the news and still be a respondent in a dozen IndianKanoon judgments.
 *
 * Each entry is a template; `{n}` is replaced with the quoted person name.
 * Kept as data so the angles can be extended without touching the search code.
 */
const PERSON_RESEARCH_ANGLES: string[] = [
  // 1. Criminal / enforcement reporting
  `{n} India fraud OR scam OR arrested OR arrest OR jail OR jailed OR bail OR custody OR chargesheet OR FIR OR "money laundering" OR smuggling`,
  // 2. Regulator + tribunal actions (the formal record)
  `{n} SEBI OR CBI OR "Enforcement Directorate" OR NCLT OR NCLAT OR SFIO order penalty ban debarred disqualified`,
  // 3. Court records — judgments name people the press never covered
  `{n} site:indiankanoon.org`,
  `{n} court case judgment High Court India accused respondent`,
  // 4. Lender distress signals — suit-filed / defaulter lists
  `{n} "wilful defaulter" OR "suit filed" OR CIBIL OR "loan default" OR insolvency OR "auction notice"`,
  // 5. Investor forums + governance commentary
  `{n} director promoter valuepickr forum governance concern`,
  // 6. Plain background — roles, resignations, other boards
  `{n} director profile resignation stepped down board of directors India`,
];

/** How many named people a person-history item researches. */
function maxResearchPeople(): number {
  const n = Number(process.env.RESEARCH_MAX_PEOPLE);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

/** Upper bound on searches for one item, so a big board can't stall a run. */
function maxResearchQueries(): number {
  const n = Number(process.env.RESEARCH_MAX_QUERIES);
  return Number.isFinite(n) && n > 0 ? n : 40;
}

/** How many pooled web results a research item reads (an actual dig, not a peek). */
function maxResearchPassages(): number {
  const n = Number(process.env.RESEARCH_MAX_PASSAGES);
  return Number.isFinite(n) && n > 0 ? n : 20;
}

/** How far back a person's track record is searched. Old conduct is the point. */
function historyLookbackYears(): number {
  const n = Number(process.env.RESEARCH_LOOKBACK_YEARS);
  return Number.isFinite(n) && n > 0 ? n : 15;
}

/** Concurrent web searches — polite to the providers, still fast enough. */
const SEARCH_CONCURRENCY = 4;

/** Exchange/filing hosts — the company's own disclosures, not independent reputation signals. */
const FILING_HOSTS = ["bseindia.com", "nseindia.com", "sebi.gov.in"];
function isFilingHost(url: string): boolean {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = url.toLowerCase();
  }
  return FILING_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** The set of searches to run for an item — several analyst angles for research items, one otherwise. */
export function researchQueriesFor(
  item: EngineItem,
  company: Company | null,
  topic: string,
  people: string[] = [],
): string[] {
  const base = buildWebQuery(company, topic);
  if (!RESEARCH_ITEMS.has(item.id)) return base ? [base] : [];
  const queries = [
    base,
    buildWebQuery(company, `${topic} ${ADVERSE_QUERY_TERMS}`),
    buildWebQuery(company, `${topic} valuepickr forum`),
  ];
  // Person-track-record items: google the actual PROMOTER/DIRECTOR by NAME. This
  // is how a real analyst finds their history at OTHER companies — the story that
  // never names this company (the AFCOM cross-entity case). We DON'T anchor these
  // to the company (that would defeat the point); the extractor's cross-entity
  // grounding + the red cross-check keep a same-named stranger out.
  //
  // Every person gets the FULL angle battery (criminal, regulatory, court
  // records, lender distress, forums, background) rather than one generic query:
  // a director's baggage usually sits in exactly one of those source classes and
  // is invisible in the others. Bounded so a 12-person board can't stall a run.
  if (PROMOTER_ELSEWHERE_ITEMS.has(item.id)) {
    const budget = maxResearchQueries();
    for (const name of people.slice(0, maxResearchPeople())) {
      for (const angle of PERSON_RESEARCH_ANGLES) {
        if (queries.length >= budget) break;
        queries.push(angle.replace("{n}", `"${name}"`));
      }
      if (queries.length >= budget) break;
    }
  }
  return [...new Set(queries.filter(Boolean))];
}

/** A YYYY-MM-DD window reaching `years` back from today — for date-scoped news. */
export function historyWindow(years: number, now: Date = new Date()): { fromDate: string; toDate: string } {
  const from = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate()));
  return { fromDate: from.toISOString().slice(0, 10), toDate: now.toISOString().slice(0, 10) };
}

async function getWebEvidence(
  item: EngineItem,
  company: Company | null,
  strategy: EvidenceStrategy,
  kind: ItemKind,
  people: string[] = [],
): Promise<Evidence> {
  const topic = strategy.webQuery ?? item.item;
  const queries = researchQueriesFor(item, company, topic, people);
  if (!queries.length) return { status: "not_available", from: "web", kind, note: "no company/query for web fallback" };
  const isResearch = RESEARCH_ITEMS.has(item.id);
  const isPerson = PROMOTER_ELSEWHERE_ITEMS.has(item.id);

  // Run every angle, pool the hits, de-dupe by URL (a real dig, not one shallow
  // query). Bounded concurrency keeps a 40-query person sweep polite to the
  // search providers instead of firing them all at once.
  const limit = pLimit(SEARCH_CONCURRENCY);
  const searchTasks = queries.map((q) => limit(() => webResearcher.search(q)));
  // A person's adverse history is usually OLD — a default in 2013, a case filed
  // in 2016. Default web search skews recent, so person items ALSO run a
  // date-scoped news sweep reaching back years (MUNS tools is the only
  // researcher with a dated news index). Best-effort: a failure just adds nothing.
  if (isPerson && munsTools.isConfigured()) {
    const window = historyWindow(historyLookbackYears());
    for (const name of people.slice(0, maxResearchPeople())) {
      searchTasks.push(
        limit(() =>
          munsTools
            .newsSearch(`"${name}" ${ADVERSE_QUERY_TERMS}`, window)
            .catch(() => ({ status: "not_available" as const, query: name, results: [] })),
        ),
      );
    }
  }
  const searches = await Promise.all(searchTasks);
  const seen = new Set<string>();
  const pooled: { url: string; title?: string; snippet?: string }[] = [];
  let firstError: string | undefined;
  for (const res of searches) {
    if (res.status === "ok") {
      for (const h of res.results) {
        if (h.url && !seen.has(h.url)) {
          seen.add(h.url);
          pooled.push(h);
        }
      }
    } else if (!firstError) {
      firstError = res.error;
    }
  }

  if (pooled.length) {
    // Keep only results that actually mention THIS company — drops off-topic noise
    // (an Instagram post about a different company, a generic HR blog) that yields
    // confidently-wrong verdicts. EXCEPTIONS: (a) promoter-track-record-ELSEWHERE
    // items are about a DIFFERENT company linked by the promoter, so a subject match
    // would drop the signal; (b) for research items we drop the company's OWN filing
    // hosts (exchanges) — reputation must come from independent news/forums, not PR.
    const crossEntity = isPerson;
    const relevant = pooled.filter(
      (h) =>
        !isBlockedHost(h.url) &&
        !(isResearch && isFilingHost(h.url)) &&
        (crossEntity || webHitRelevant(`${h.title ?? ""} ${h.snippet ?? ""} ${h.url}`, company)),
    );
    // Read DEEP on research items. One or two snippets is a peek, not a check:
    // an adverse item is often the 15th result, so a person-history item reads
    // the whole pooled set (tunable) rather than the top handful.
    const take = isPerson ? maxResearchPassages() : isResearch ? 8 : 3;
    let passages: EvidencePassage[] = relevant.slice(0, take).map((h) => ({
      text: [h.title, h.snippet].filter(Boolean).join(" — ").trim(),
      citation: { sourceUrl: h.url },
    }));
    passages = passages.filter((p) => p.text);
    if (!passages.length && relevant.length) {
      const top = relevant[0];
      const fetched = await webResearcher.fetchUrl(top.url);
      if (fetched.status === "ok" && fetched.content) {
        passages = [{ text: fetched.content.slice(0, PER_PASSAGE_CHARS), citation: { sourceUrl: top.url } }];
      }
    }
    if (passages.length) {
      return { status: "found", from: "web", kind, passages, citation: passages[0].citation };
    }
  }
  return { status: "not_available", from: "web", kind, note: firstError ?? "web research returned nothing" };
}
