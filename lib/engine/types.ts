import type { ChecklistItem } from "@prisma/client";
import type { SourceDocType } from "@/lib/db-enums";
import { itemKind, type ItemKind } from "@/lib/checklist";

export type { ItemKind };

/** The four flags every item resolves to. Mirrors the Prisma `Flag` enum. NO numeric score. */
export type Flag = "GREEN" | "RED" | "NEUTRAL" | "NOT_AVAILABLE";

/** Model confidence (NOT a governance score). */
export type Confidence = "high" | "medium" | "low";

/**
 * Normalised checklist item the engine operates on (camelCase). Built from a
 * Prisma `ChecklistItem` (DB) — see `fromPrismaItem`.
 */
export interface EngineItem {
  id: string;
  sectionCode: string;
  item: string;
  description?: string | null;
  outputFormat?: string | null;
  greenFlag?: string | null;
  redFlag?: string | null;
  sourceHint?: string | null;
  isNonNegotiable: boolean;
}

export function fromPrismaItem(ci: ChecklistItem): EngineItem {
  return {
    id: ci.id,
    sectionCode: ci.sectionCode,
    item: ci.item,
    description: ci.description,
    outputFormat: ci.outputFormat,
    greenFlag: ci.greenFlag,
    redFlag: ci.redFlag,
    sourceHint: ci.sourceHint,
    isNonNegotiable: ci.isNonNegotiable,
  };
}

/** NUMERIC vs QUALITATIVE, from the item's output format. */
export function kindOf(item: EngineItem): ItemKind {
  return itemKind({ output_format: item.outputFormat });
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

/** Where an item's evidence comes from. */
export type EvidenceFrom = "screener" | "document" | "web";

/**
 * Numeric values COMPUTED deterministically from the Tier-1 structuredData
 * (financials we already harvested) — no LLM. See `lib/engine/numeric.ts`.
 */
export type ComputedNumericKind =
  | "debtToEquity" // Borrowings ÷ (Equity + Reserves)
  | "cfoToPat" // cumulative CFO ÷ PAT (accruals / cash backing)
  | "cfoToEbitda" // latest CFO ÷ Operating Profit (cash conversion)
  | "taxRate" // effective tax rate (P&L Tax %)
  | "receivableDaysProxy" // debtor days (DSO) — proxy for >6-month ageing
  | "cashEpsRatio" // (PAT + Depreciation) ÷ PAT — cash vs accounting EPS
  | "otherIncomePctPbt" // Other income ÷ PBT — earnings propped by non-operating income
  | "freeFloat"; // 100 − promoter holding %

/** A Tier-1 structured field to read from the SCREENER_PAGE structuredData. */
export type ScreenerField =
  | { kind: "ratio"; match: RegExp; label: string }
  | { kind: "shareholding"; series: "promoters" | "pledged"; label: string }
  // A whole ROW read as a multi-year series (e.g. Working Capital Days, Dividend
  // Payout %) — the item is then judged on the TREND, deterministically.
  | { kind: "seriesRow"; match: RegExp; label: string }
  | { kind: ComputedNumericKind; label: string };

export interface EvidenceStrategy {
  from: EvidenceFrom;
  /** "screener": which structured fields to read. */
  screenerFields?: ScreenerField[];
  /** "document": which SourceDoc types to search, and the keywords to match. */
  docTypes?: SourceDocType[];
  /**
   * "document": financial-statement NOTE / governance section headings to locate
   * and extract whole (preferred over keyword scoring; e.g. "Contingent
   * liabilities and commitments", "Related party transactions", "Audit Committee").
   */
  sections?: string[];
  keywords?: string[];
  /**
   * Read the located note(s) with Gemini (native document/table reading) rather
   * than shallow keyword passages — for table-heavy financial-statement notes
   * (contingent liabilities, related-party transactions). Token-bounded to the
   * note pages.
   */
  useGeminiNote?: boolean;
  /**
   * This item's ANSWER is a figures statement ("₹226cr of guarantees, up from
   * ₹180cr"), so it must be judged in prose rather than compared against the
   * checklist's numeric band — the first number in the sentence is an amount,
   * not the ratio the band describes.
   *
   * Kept SEPARATE from `useGeminiNote`, which only chooses how the evidence is
   * RETRIEVED. Conflating them meant that pointing an item at a note to improve
   * its retrieval silently switched it from deterministic to LLM-judged, which
   * is how a stable NEUTRAL became a confident RED.
   */
  figuresNote?: boolean;
  /**
   * Read EVERY year's filings, not just the newest.
   *
   * Most items want the current position, but some are inherently about a
   * PATTERN OR EVENT HISTORY — an auditor who resigned two years ago, a
   * director-resignation pattern, a change in accounting policy. The newest
   * annual report simply doesn't restate those, so reading it alone loses a
   * finding that the run genuinely holds.
   */
  readAllYears?: boolean;
  /** Allow a web fallback when the primary (document) source yields nothing. */
  webFallback?: boolean;
  /** Extra query terms for the web fallback (combined with the company name). */
  webQuery?: string;
  /**
   * This item is generally NOT disclosed in filings (overboarding, attendance,
   * attrition, research/analyst coverage, marquee-investor moves, SEBI history) —
   * it lives in web/market data. A NA here is EXPECTED (an honest gap), not a
   * retrieval failure, and is labelled as such in the verdict.
   */
  expectedNa?: boolean;
}

export interface EvidenceCitation {
  sourceDocId?: string;
  sourceUrl?: string;
  page?: number | null;
  docType?: SourceDocType;
  docName?: string;
}

export interface EvidencePassage {
  text: string;
  citation: EvidenceCitation;
}

export interface Evidence {
  status: "found" | "not_available";
  from: EvidenceFrom;
  kind: ItemKind;
  /** "note" → passages are a located financial-statement note for Gemini table reading. */
  mode?: "note";
  /** Tier-1 structured key/value(s) (e.g. { "Debt to equity": "0.09" }). */
  structured?: Record<string, string>;
  /** Optional series (e.g. promoter holding across periods) for trend items. */
  series?: { label: string; periods: string[]; values: Array<string | null> };
  /** Retrieved passages for document/web items. */
  passages?: EvidencePassage[];
  /** The primary citation to attach to the result. */
  citation?: EvidenceCitation;
  /**
   * The year the retrieved evidence covers (from the source document's own
   * label, or the Screener page's latest period). Recency is a first-class
   * property here: a governance answer read off last year's filing is a WRONG
   * answer, not a slightly-stale one.
   */
  sourceYear?: number | null;
  /**
   * Instruction handed to the extractor naming the year it must answer from, so
   * a comparative prior-year column on the same page can't be quoted as current.
   */
  freshness?: string;
  /**
   * Set when the figure is genuine but its checklist BAND does not apply to this
   * kind of company — a lender's leverage, a widely-held company's promoter
   * stake. The flag engine then reports NEUTRAL with this reason instead of a
   * confidently wrong RED. It never turns a red into a green: it removes a
   * comparison that was never valid.
   */
  notMeaningful?: string;
  /** Subject company name — anchors the extractor so it can't drift to a namesake. */
  companyName?: string;
  /**
   * This item assesses the PROMOTER/FOUNDER's conduct at OTHER entities (track
   * record elsewhere, earlier/other ventures). The relevant evidence is, by
   * design, about a DIFFERENT company linked by the promoter — so the
   * subject-company relevance filter is skipped and the extractor is told it may
   * report facts about the promoter's other entities. Kept low-confidence (web).
   */
  crossEntity?: boolean;
  note?: string;
}

// ---------------------------------------------------------------------------
// Analysis + flag
// ---------------------------------------------------------------------------

/** A small structured table for the report (e.g. a per-director breakdown). */
export interface DataTable {
  columns: string[];
  rows: string[][];
}

// A structured table is persisted inside the existing (Text) evidenceQuote
// column behind a marker — so no schema migration is needed. loadReport parses
// it back out; a plain quote (no marker) is untouched.
const TABLE_MARKER = "TBL1";
export function serializeTable(t: DataTable): string {
  return TABLE_MARKER + JSON.stringify({ columns: t.columns, rows: t.rows });
}
export function parseTable(s: string | null | undefined): DataTable | null {
  if (!s || !s.startsWith(TABLE_MARKER)) return null;
  try {
    const t = JSON.parse(s.slice(TABLE_MARKER.length)) as DataTable;
    if (Array.isArray(t?.columns) && Array.isArray(t?.rows)) return t;
  } catch {
    /* not a table — treat as a normal quote */
  }
  return null;
}

export interface Analysis {
  /** Concise fact, or the literal "not available". */
  value: string;
  /**
   * A 2-3 sentence reasoned narrative for the human report — the specific
   * facts, figures, dates and names from the evidence and why they matter,
   * WITHOUT declaring the green/red verdict (that's the flag engine's job).
   * Optional: numeric/deterministic extractors leave it unset.
   */
  rationale?: string;
  /**
   * The multi-year series behind a Tier-1 trend item (e.g. Working Capital Days,
   * Dividend Payout %), so the flag engine can judge the TREND deterministically.
   */
  series?: { periods: string[]; values: Array<string | null> };
  /**
   * A structured breakdown table for the report (e.g. the per-director
   * overboarding / independence table). Rendered as a table; the flag is still
   * decided from `value`.
   */
  table?: DataTable;
  evidenceQuote?: string;
  citation?: EvidenceCitation;
  confidence: Confidence;
  /** The provider that produced this (e.g. "groq", "mistral", or "deterministic"). */
  providerUsed?: string;
}

export interface FlagResult {
  flag: Flag;
  reason: string;
  /** Non-negotiable gate outcome (green=true, red=false, else null). null when not applicable. */
  gatePass?: boolean | null;
  needsReview?: boolean;
  providerUsed?: string;
}

/** The full ItemResult-shaped object returned by evaluateItem. */
export interface ItemEvaluation {
  itemId: string;
  runId: string;
  sectionCode: string;
  item: string;
  kind: ItemKind;
  flag: Flag;
  verdict: string;
  value: string;
  evidenceQuote?: string;
  citation?: EvidenceCitation;
  confidence: Confidence;
  isNonNegotiable: boolean;
  gatePass: boolean | null;
  needsReview: boolean;
  providersUsed: string[];
  status: "DONE" | "NEEDS_REVIEW" | "ERROR";
  error?: string;
}

/** The literal sentinel an analysis returns when there is no usable evidence. */
export const NOT_AVAILABLE = "not available";

export function isNotAvailable(value: string | null | undefined): boolean {
  return !value || value.trim().toLowerCase() === NOT_AVAILABLE;
}

// ---------------------------------------------------------------------------
// Backwards-compatible exports for the legacy lib/orchestrate stub.
// ---------------------------------------------------------------------------

export interface Evaluation {
  flag: Flag;
  verdict: string;
  evidence?: string;
  source?: string;
  provider?: string;
}
