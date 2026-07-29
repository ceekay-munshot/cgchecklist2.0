import { callJSON } from "./llm";
import { latestPeriodOf } from "./evidence";
import { QuotaExhaustedError } from "./quota";
import { parseNumericValue } from "./thresholds";
import {
  NOT_AVAILABLE,
  isNotAvailable,
  type Analysis,
  type DataTable,
  type EngineItem,
  type Evidence,
  type EvidenceCitation,
  type EvidencePassage,
} from "./types";

const NA: Analysis = { value: NOT_AVAILABLE, confidence: "low" };

/**
 * The freshness instruction for this evidence, as a prompt block. Naming the
 * year the passages come from is what stops a model quoting the prior-year
 * comparative column that sits right next to the current one in every Indian
 * annual-report table. Empty when the source carries no date.
 */
function freshnessBlock(evidence: Evidence): string {
  return evidence.freshness ? `${evidence.freshness}\n` : "";
}

/**
 * Run an item's PURPOSE-BUILT extractor, but never let its failure become a
 * blank row.
 *
 * The dedicated extractors (per-director tables, audit-committee counts, board
 * composition) ask for a strict structured shape. When a filing lays that table
 * out unusually — or the model simply can't reconstruct a flattened PDF table —
 * they return "not found", which used to end the item as NOT_AVAILABLE even
 * though the passage in hand plainly discussed the topic. That is how a
 * previously-answered parameter (overboarding, attendance) silently disappears
 * from a report.
 *
 * So a structured miss now falls back to the general reader, which answers in
 * prose from the same passages. Worst case we lose the table and keep the
 * finding; we never lose both. A QuotaExhaustedError still propagates (→ DEFER).
 */
async function orQualitative(
  primary: Promise<Analysis>,
  fallback: () => Promise<Analysis>,
): Promise<Analysis> {
  const result = await primary;
  return isNotAvailable(result.value) ? fallback() : result;
}

/**
 * Run a schema-validated extraction, degrading a GENUINE provider error (bad
 * JSON after retries, 5xx, a model that consistently fails on this passage) to
 * `null` so the caller returns a clean NA instead of a hard ERROR — matching the
 * project's "never throw, return not_available" philosophy. A QuotaExhaustedError
 * is NOT swallowed: it propagates so the orchestrator DEFERS the item.
 *
 * This is what stops items like A3-03 / A3-07 from failing deterministically: a
 * provider hiccup on their passages now yields an honest NA, not an ERROR.
 */
async function extract<T>(
  role: Parameters<typeof callJSON>[0],
  opts: Parameters<typeof callJSON>[1],
  schema: object,
): Promise<{ data: T; provider: string } | null> {
  try {
    return await callJSON<T>(role, opts, schema);
  } catch (e) {
    if (e instanceof QuotaExhaustedError) throw e;
    return null;
  }
}

/**
 * Concatenate retrieved passages into a compact, citation-tagged prompt block.
 * Each is NUMBERED so the model can say which one it answered from — see
 * `citationFor`.
 */
function passagesBlock(passages: EvidencePassage[]): string {
  return passages
    .map((p, i) => {
      const tag = [p.citation.docName, p.citation.page != null ? `p.${p.citation.page}` : null]
        .filter(Boolean)
        .join(" ");
      return `[SOURCE ${i + 1}${tag || p.citation.sourceUrl ? ` · ${tag || p.citation.sourceUrl}` : ""}]\n${p.text}`;
    })
    .join("\n\n");
}

/** The instruction that makes the model attribute its answer to one passage. */
const CITE_SOURCE_INSTRUCTION =
  `CITATION: set "sourceIndex" to the NUMBER of the [SOURCE n] block you actually ` +
  `took the answer from. This becomes the citation shown to the reader, so it must ` +
  `be the passage that genuinely supports the finding — not the first one.\n`;

/**
 * The citation for an answer.
 *
 * Preference order: the passage the model SAYS it used, then a passage matching
 * the page it cited, then the primary citation. Without the first of those, a
 * web-researched item always cited the first pooled search result — and since a
 * person-history sweep now pools ~20 results, the citation was usually a page
 * that had nothing to do with the finding.
 */
function citationFor(
  evidence: Evidence,
  page: number | null | undefined,
  sourceIndex?: number | null,
): EvidenceCitation | undefined {
  const passages = evidence.passages ?? [];
  if (sourceIndex != null && sourceIndex >= 1 && sourceIndex <= passages.length) {
    return passages[sourceIndex - 1].citation;
  }
  if (page != null) {
    const hit = passages.find((p) => p.citation.page === page);
    if (hit) return hit.citation;
  }
  return evidence.citation ?? passages[0]?.citation;
}

/** Back-compat shim for the structured extractors, which cite by page only. */
function citationForPage(evidence: Evidence, page: number | null | undefined): EvidenceCitation | undefined {
  return citationFor(evidence, page);
}

function firstNonNull(values: Array<string | null>): string | null {
  for (const v of values) if (v != null && v.trim() !== "") return v.trim();
  return null;
}

function latestNonNull(values: Array<string | null>): string | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (v != null && v.trim() !== "") return v.trim();
  }
  return null;
}

// Shared by all trend (series) items. Tolerance is ~2 percentage points (scaling
// slightly for large bases) so a near-flat series — e.g. promoter holding
// drifting 72.30% -> 71.77% over years — reads as "stable", not "declining".
// This is the label only; the flag is decided separately from the level.
function trendOf(values: Array<string | null>): string {
  const f = parseNumericValue(firstNonNull(values));
  const l = parseNumericValue(latestNonNull(values));
  if (f == null || l == null) return "n/a";
  const tol = Math.max(2, Math.abs(f) * 0.02);
  if (l > f + tol) return "rising";
  if (l < f - tol) return "declining";
  return "stable";
}

/**
 * Turn evidence into a concise extracted fact + citation + confidence.
 *
 *   - not available        -> the NA sentinel (no LLM call)
 *   - Tier-1 structured     -> direct map (no LLM; exact + free)
 *   - numeric-from-document -> cheap Groq extraction over the passages
 *   - qualitative           -> Mistral (or Gemini for large passage sets)
 *
 * NEVER fabricates: when the evidence is insufficient it returns "not available".
 */
export async function analyzeItem(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  if (evidence.status === "not_available") return NA;

  if (evidence.from === "screener" && evidence.structured) {
    return analyzeScreener(evidence);
  }

  // The general reader for this evidence — also the safety net under every
  // item-specific extractor below, so a structured miss degrades to a prose
  // answer instead of a blank row.
  const general = () =>
    evidence.mode === "note" ? analyzeNote(item, evidence) : analyzeQualitative(item, evidence);

  // Item-specific extractors run FIRST — even when their evidence is a large
  // "note" window — so the generic note/figure reader below doesn't hijack them.
  // Board composition is the one numeric-from-document extractor (A1-01).
  if (item.id === "A1-01") {
    return orQualitative(analyzeNumericFromPassages(item, evidence), general);
  }
  // A1-02 / A1-03 — read the chairman's and MD/CEO's NAMES and compare them,
  // rather than asking the model whether "the roles are separated" (which it got
  // flatly wrong on a company whose chairman and MD are different people).
  if (item.id === "A1-02" || item.id === "A1-03") {
    return orQualitative(analyzeChairman(item, evidence), general);
  }
  // A1-06 Overboarding — build a per-director table from the governance report's
  // "directorships in other companies" disclosure (SEBI-mandated).
  if (item.id === "A1-06") {
    return orQualitative(analyzeDirectors(item, evidence), general);
  }
  // A1-04 True independence — per-independent-director check (tenure / ties / fees).
  if (item.id === "A1-04") {
    return orQualitative(analyzeIndependence(item, evidence), general);
  }
  // A1-07 Attendance — per-director board/committee attendance from the
  // SEBI-mandated attendance table.
  if (item.id === "A1-07") {
    return orQualitative(analyzeAttendance(item, evidence), general);
  }
  // A1-08 Board skills/competence matrix — is it specific, and are there gaps?
  if (item.id === "A1-08") {
    return orQualitative(analyzeSkillMatrix(item, evidence), general);
  }
  // A2-01 Audit-committee composition lives in a governance-report table; extract
  // the quantified facts (independent/total members, meetings) so the
  // deterministic categorical rule can decide compliance instead of returning NA.
  if (item.id === "A2-01") {
    return orQualitative(analyzeAuditCommittee(item, evidence), general);
  }
  return general();
}

// ---- Tier-1 structured (deterministic, no LLM) ----

function analyzeScreener(evidence: Evidence): Analysis {
  const entries = Object.entries(evidence.structured ?? {});
  if (!entries.length) return NA;
  const [label, val] = entries[0];

  if (evidence.series && evidence.series.values.length) {
    const latest = latestNonNull(evidence.series.values) ?? val;
    const trend = trendOf(evidence.series.values);
    const compact = evidence.series.periods
      .map((p, i) => `${p}:${evidence.series!.values[i] ?? "-"}`)
      .slice(-6)
      .join(", ");
    // Stamp the PERIOD the headline number belongs to. "0% pledged" invites the
    // question "as of when?" — a shareholding series is quarterly and a run that
    // re-analyses without re-harvesting reads whatever quarter was last scraped.
    // The period leads nothing: the number stays first so the deterministic band
    // parser still reads it.
    const asOf = latestPeriodOf(evidence.series);
    return {
      value: `${latest}${asOf ? ` as of ${asOf}` : ""} (${trend})`,
      // Carry the full series so a trend classifier (CUSTOM_SERIES) can judge it.
      series: { periods: evidence.series.periods, values: evidence.series.values },
      evidenceQuote: [`${label} — ${compact}`, evidence.note].filter(Boolean).join(" · "),
      citation: evidence.citation,
      confidence: "high",
      providerUsed: "deterministic",
    };
  }

  return {
    value: val,
    evidenceQuote: evidence.note ?? `${label} = ${val}`,
    citation: evidence.citation,
    confidence: "high",
    providerUsed: "deterministic",
  };
}

// ---- numeric-from-document (Groq extraction) ----

interface BoardExtract {
  relevant: boolean;
  found: boolean;
  independentDirectors?: number | null;
  totalDirectors?: number | null;
  percentIndependent?: number | null;
  evidenceQuote?: string;
  page?: number | null;
}

const BOARD_SCHEMA = {
  type: "object",
  properties: {
    relevant: { type: "boolean" },
    found: { type: "boolean" },
    independentDirectors: { type: ["integer", "null"] },
    totalDirectors: { type: ["integer", "null"] },
    percentIndependent: { type: ["number", "null"] },
    evidenceQuote: { type: "string" },
    page: { type: ["integer", "null"] },
  },
  required: ["relevant", "found"],
  additionalProperties: false,
} as const;

async function analyzeNumericFromPassages(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `Checklist item: ${item.item}\n` +
    (item.description ? `Definition: ${item.description}\n` : "") +
    freshnessBlock(evidence) +
    `\nFIRST decide if these excerpts are ACTUALLY about board composition / director ` +
    `independence for this item (not merely sharing a word); if not, set "relevant" to false.\n` +
    `If relevant, determine the board composition: count INDEPENDENT directors and TOTAL ` +
    `directors and compute percentIndependent = independent / total * 100. Use the CURRENT ` +
    `year's composition — an annual report also recounts the PRIOR year's board and lists ` +
    `directors who joined or left during the year; count the board AS AT THE MOST RECENT ` +
    `date shown, and ignore an earlier year's figures. If the excerpts do not state it, set ` +
    `"found" to false. Put the exact supporting sentence (<=200 chars) in "evidenceQuote" ` +
    `and its page in "page".\n\n` +
    passagesBlock(passages);

  // Quota errors propagate (→ DEFER); a genuine provider failure degrades to NA.
  const res = await extract<BoardExtract>("bulkClassify", { prompt, temperature: 0 }, BOARD_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  if (!data.relevant || !data.found) return NA;
  const pct =
    data.percentIndependent ??
    (data.independentDirectors && data.totalDirectors
      ? (data.independentDirectors / data.totalDirectors) * 100
      : null);
  if (pct == null) return NA;
  const counts =
    data.independentDirectors && data.totalDirectors
      ? ` (${data.independentDirectors} of ${data.totalDirectors})`
      : "";
  const rationale =
    data.independentDirectors && data.totalDirectors
      ? `The board has ${data.totalDirectors} directors, of whom ${data.independentDirectors} are independent — ${round1(pct)}% independent. SEBI LODR requires at least one-third independent directors (one-half where the chairperson is executive or promoter-linked), so this is the level to weigh independence and boardroom oversight against.`
      : `Independent directors make up ${round1(pct)}% of the board, to be read against the SEBI LODR minimum of one-third (one-half where the chair is executive/promoter-linked).`;
  return {
    value: `${round1(pct)}% independent${counts}`,
    rationale,
    evidenceQuote: data.evidenceQuote,
    citation: citationForPage(evidence, data.page),
    confidence: counts ? "high" : "medium",
    providerUsed: provider,
  };
}

// ---- audit committee composition (A2-01; Groq structured extraction) ----

interface AuditCommitteeExtract {
  relevant: boolean;
  found: boolean;
  independentMembers?: number | null;
  totalMembers?: number | null;
  meetings?: number | null;
  evidenceQuote?: string;
  page?: number | null;
}

const AUDIT_COMMITTEE_SCHEMA = {
  type: "object",
  properties: {
    relevant: { type: "boolean" },
    found: { type: "boolean" },
    independentMembers: { type: ["integer", "null"] },
    totalMembers: { type: ["integer", "null"] },
    meetings: { type: ["integer", "null"] },
    evidenceQuote: { type: "string" },
    page: { type: ["integer", "null"] },
  },
  required: ["relevant", "found"],
  additionalProperties: false,
} as const;

async function analyzeAuditCommittee(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `You are reading the Corporate Governance Report of an annual report.\n` +
    `Checklist item: ${item.item}\n` +
    (item.description ? `Definition: ${item.description}\n` : "") +
    freshnessBlock(evidence) +
    `\nFIRST decide if these excerpts actually describe the AUDIT COMMITTEE (not the ` +
    `board overall or another committee); if not, set "relevant" to false.\n` +
    `If relevant, from the Audit Committee composition table determine: the number of ` +
    `INDEPENDENT directors on the audit committee ("independentMembers"), the TOTAL number ` +
    `of audit-committee members ("totalMembers"), and the number of audit-committee MEETINGS ` +
    `held during the year ("meetings"). Use null for any value the excerpts do not state, and ` +
    `set "found" to false only if none of these are present. Put the exact supporting line ` +
    `(<=200 chars) in "evidenceQuote" and its page in "page".\n\n` +
    passagesBlock(passages);

  // Quota errors propagate (→ DEFER); a genuine provider failure degrades to NA.
  const res = await extract<AuditCommitteeExtract>("bulkClassify", { prompt, temperature: 0 }, AUDIT_COMMITTEE_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  if (!data.relevant || !data.found) return NA;

  const parts: string[] = [];
  if (data.independentMembers != null && data.totalMembers != null) {
    parts.push(`${data.independentMembers} of ${data.totalMembers} independent`);
  }
  if (data.meetings != null) parts.push(`met ${data.meetings} times`);
  // Nothing quantified — let the categorical rule read it as "unquantified" (NEUTRAL),
  // which is still more honest than a silent NA.
  const value = parts.length ? parts.join(", ") : (data.evidenceQuote ?? "Audit committee composition disclosed");
  const rParts: string[] = [];
  if (data.independentMembers != null && data.totalMembers != null) {
    rParts.push(
      `The audit committee has ${data.totalMembers} members, of whom ${data.independentMembers} are independent; SEBI LODR requires at least three members with two-thirds independent and an independent chair.`,
    );
  }
  if (data.meetings != null) {
    rParts.push(`It met ${data.meetings} time(s) during the year, against the SEBI minimum of four.`);
  }
  return {
    value,
    rationale: rParts.length ? rParts.join(" ") : undefined,
    evidenceQuote: data.evidenceQuote,
    citation: citationForPage(evidence, data.page),
    confidence: parts.length ? "high" : "low",
    providerUsed: provider,
  };
}

// ---- per-director table (A1-06 Overboarding; structured extraction) ----

interface DirectorRow {
  name: string;
  otherBoards?: number | null;
}
interface DirectorsExtract {
  found: boolean;
  directors?: DirectorRow[];
}

const DIRECTORS_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    directors: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          otherBoards: { type: ["integer", "null"] },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  required: ["found"],
  additionalProperties: false,
} as const;

// SEBI caps a person at 7 listed boards (and audit/SRC memberships separately);
// the checklist green band is "<=7 listed boards".
const OVERBOARD_LIMIT = 7;

async function analyzeDirectors(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `You are reading a company's Corporate Governance report from its annual report.\n` +
    freshnessBlock(evidence) +
    `List EVERY director on the board and, for each, the NUMBER OF OTHER company directorships ` +
    `they hold — from the "Directorships in other companies" / "No. of other directorships" / ` +
    `"Directorship in other listed entities" disclosure (SEBI mandates this table). Prefer the ` +
    `count of OTHER LISTED-company boards; if only a total is given, use that. Return one row per ` +
    `director with their "name" and "otherBoards" (an integer, or null if not stated). Use the ` +
    `MOST RECENT year. If you genuinely cannot find any director-wise directorship data, set ` +
    `"found" to false.\n\n` +
    passagesBlock(passages);

  const res = await extract<DirectorsExtract>("longContext", { prompt, temperature: 0 }, DIRECTORS_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  const directors = (data.directors ?? []).filter((d) => d.name && d.name.trim());
  if (!data.found || directors.length === 0) return NA;

  // Busiest director first so the concern reads at the top of the table.
  const sorted = [...directors].sort((a, b) => (b.otherBoards ?? -1) - (a.otherBoards ?? -1));
  const counts = sorted.map((d) => d.otherBoards).filter((n): n is number => n != null);
  const maxBoards = counts.length ? Math.max(...counts) : null;
  const over = sorted.filter((d) => d.otherBoards != null && d.otherBoards > OVERBOARD_LIMIT);

  // value LEADS with maxBoards so the numeric flag rule reads it (≤7 green / >7 red).
  const value =
    maxBoards != null
      ? `${maxBoards} other directorships on the busiest director — ${over.length} of ${sorted.length} directors above ${OVERBOARD_LIMIT}`
      : `Board of ${sorted.length} directors; other-directorship counts not quantified`;
  const rationale =
    maxBoards != null
      ? `The board has ${sorted.length} directors. The busiest, ${sorted[0].name}, holds ${maxBoards} other directorships` +
        (over.length
          ? `; ${over.length} director(s) sit on more than ${OVERBOARD_LIMIT} boards (${over.map((d) => d.name).join(", ")}), which dilutes the attention each board receives.`
          : `, and every director is within the ${OVERBOARD_LIMIT}-board norm — no overboarding concern.`)
      : undefined;
  const table: DataTable = {
    columns: ["Director", "Other boards", "Status"],
    rows: sorted.map((d) => [
      d.name.trim(),
      d.otherBoards != null ? String(d.otherBoards) : "—",
      d.otherBoards != null && d.otherBoards > OVERBOARD_LIMIT ? "Overboarded" : "OK",
    ]),
  };

  return {
    value,
    rationale,
    table,
    citation: citationForPage(evidence, null),
    confidence: maxBoards != null ? "high" : "low",
    providerUsed: provider,
  };
}

// ---- chairman / MD identity (A1-02 separation, A1-03 non-executive chair) ----

interface ChairExtract {
  found: boolean;
  chairmanName?: string | null;
  chairmanExecutive?: boolean | null;
  chairmanIsPromoter?: boolean | null;
  mdCeoName?: string | null;
  evidenceQuote?: string;
  page?: number | null;
}

const CHAIR_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    chairmanName: { type: ["string", "null"] },
    chairmanExecutive: { type: ["boolean", "null"] },
    chairmanIsPromoter: { type: ["boolean", "null"] },
    mdCeoName: { type: ["string", "null"] },
    evidenceQuote: { type: "string" },
    page: { type: ["integer", "null"] },
  },
  required: ["found"],
  additionalProperties: false,
} as const;

/** Same human? Compare on surname + initial so "Mr K. M. Mistry" ≡ "Keki Mistry". */
function samePerson(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/\b(mr|ms|mrs|dr|shri|smt|prof|capt|sri)\.?\s+/g, "")
      .replace(/[^a-z\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
  const x = norm(a);
  const y = norm(b);
  if (!x.length || !y.length) return false;
  if (x[x.length - 1] !== y[y.length - 1]) return false; // different surname
  return x[0][0] === y[0][0]; // same surname AND same first initial
}

/**
 * A1-02 / A1-03 — who chairs the board, and who runs it.
 *
 * Asking a model in prose whether "the roles are separated" produced a flatly
 * WRONG answer on a company whose chairman and MD are plainly different people:
 * shown a passage describing only the chairman, it asserted "the roles of
 * Chairman and MD are not split". A verdict that contradicts the filing is worse
 * than no verdict.
 *
 * So the model is asked only for FACTS it can read off the page — the two names
 * and whether the chair is executive — and the comparison is done here. The
 * sentence handed downstream is then built from those facts, not from the
 * model's opinion, so the deterministic rule can't be misled by phrasing.
 */
async function analyzeChairman(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `You are reading the board-composition disclosure of an Indian listed company's ` +
    `annual report / corporate-governance report.\n` +
    freshnessBlock(evidence) +
    `Report ONLY what the excerpts state — do NOT infer:\n` +
    `  • "chairmanName": the full name of the CHAIRMAN / Chairperson of the Board.\n` +
    `  • "chairmanExecutive": true if the chairman holds an EXECUTIVE role (Executive ` +
    `Chairman, Whole-time Director, or is also the MD/CEO); false if non-executive ` +
    `(including "Part-time Chairman" and "Independent Chairman"); null if not stated.\n` +
    `  • "chairmanIsPromoter": true if the chairman is a promoter or promoter-group ` +
    `representative; false if not; null if not stated.\n` +
    `  • "mdCeoName": the full name of the MANAGING DIRECTOR / CEO.\n` +
    `If the same person holds both posts, put that SAME name in both fields. Set ` +
    `"found" false only if neither post is named. Put the supporting line in ` +
    `"evidenceQuote" and its page in "page".\n\n` +
    passagesBlock(passages);

  const res = await extract<ChairExtract>("bulkClassify", { prompt, temperature: 0 }, CHAIR_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  const chair = (data.chairmanName ?? "").trim();
  const md = (data.mdCeoName ?? "").trim();
  if (!data.found || (!chair && !md)) return NA;

  const roleWord = data.chairmanExecutive === true ? "executive" : data.chairmanExecutive === false ? "non-executive" : "";
  const promoterWord =
    data.chairmanIsPromoter === true ? "promoter" : data.chairmanIsPromoter === false ? "non-promoter" : "";

  if (item.id === "A1-03") {
    // The question is the chairman's EXECUTIVE status, not who the MD is.
    if (!chair || data.chairmanExecutive == null) return NA;
    const value = `${roleWord === "executive" ? "Executive" : "Non-executive"} chairman${chair ? ` — ${chair}` : ""}${promoterWord ? ` (${promoterWord})` : ""}`;
    return {
      value,
      rationale:
        `${chair} chairs the board in a ${roleWord} capacity${promoterWord ? ` and is a ${promoterWord}` : ""}. ` +
        `A non-executive — ideally independent — chair keeps board oversight structurally separate from the ` +
        `management it is meant to supervise.`,
      evidenceQuote: data.evidenceQuote,
      citation: citationFor(evidence, data.page),
      confidence: "high",
      providerUsed: provider,
    };
  }

  // A1-02: the separation question, decided by comparing the two NAMES.
  if (!chair || !md) return NA;
  const combined = samePerson(chair, md);
  const value = combined
    ? `Same person holds both roles — ${chair} is Chairman and MD/CEO`
    : `Roles split — Chairman ${chair}${promoterWord ? ` (${promoterWord})` : ""}, MD & CEO ${md}`;
  const rationale = combined
    ? `${chair} is both Chairman and MD/CEO, so the board is chaired by the executive it is supposed to hold to account — a concentration of power SEBI's separation norm exists to prevent.`
    : `The Chairman (${chair}) and the MD & CEO (${md}) are different people${roleWord ? `, with the chair serving in a ${roleWord} capacity` : ""}${promoterWord === "non-promoter" ? " and not drawn from the promoter group" : ""}. Separating the two posts keeps board oversight independent of executive management.`;

  return {
    value,
    rationale,
    evidenceQuote: data.evidenceQuote,
    citation: citationFor(evidence, data.page),
    confidence: "high",
    providerUsed: provider,
  };
}

// ---- per-director attendance table (A1-07 Attendance records) ----

interface AttendanceRow {
  name: string;
  held?: number | null;
  attended?: number | null;
  percent?: number | null;
}
interface AttendanceExtract {
  found: boolean;
  directors?: AttendanceRow[];
  boardMeetingsHeld?: number | null;
}

const ATTENDANCE_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    boardMeetingsHeld: { type: ["integer", "null"] },
    directors: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          held: { type: ["integer", "null"] },
          attended: { type: ["integer", "null"] },
          percent: { type: ["number", "null"] },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  required: ["found"],
  additionalProperties: false,
} as const;

/**
 * A1-07 Attendance. Every listed company MUST publish a board-attendance table
 * (SEBI LODR Schedule V) — so a NA here is nearly always a retrieval/extraction
 * failure, not a disclosure gap. The band is "≥75% for ALL directors" green and
 * "any <50%" red, so the flag turns on the WORST attender: `value` leads with
 * the minimum, not the average, which would hide one absentee behind a diligent
 * board.
 */
async function analyzeAttendance(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `You are reading the attendance disclosure from a company's Corporate Governance ` +
    `report (SEBI LODR Schedule V mandates a table of board meetings held and each ` +
    `director's attendance).\n` +
    freshnessBlock(evidence) +
    `List EVERY director with their board-meeting attendance for the year: "held" (meetings ` +
    `held during their tenure), "attended" (meetings they attended), and "percent" if the ` +
    `table states it directly. PDF tables are often flattened into messy text — align each ` +
    `director with their own numbers carefully, and do not carry a number across rows. Also ` +
    `give "boardMeetingsHeld", the total number of board meetings held during the year. Use ` +
    `null for anything not stated. Set "found" false only if there is no attendance data here.\n\n` +
    passagesBlock(passages);

  const res = await extract<AttendanceExtract>("longContext", { prompt, temperature: 0 }, ATTENDANCE_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  const rows = (data.directors ?? []).filter((d) => d.name && d.name.trim());
  if (!data.found || rows.length === 0) return NA;

  const pctOf = (d: AttendanceRow): number | null => {
    if (d.percent != null) return d.percent;
    if (d.attended != null && d.held != null && d.held > 0) return (d.attended / d.held) * 100;
    return null;
  };
  const withPct = rows.map((d) => ({ ...d, pct: pctOf(d) }));
  const known = withPct.filter((d) => d.pct != null) as Array<AttendanceRow & { pct: number }>;
  if (!known.length) return NA;

  // Worst attender first — the band is decided by the weakest director.
  const sorted = [...known].sort((a, b) => a.pct - b.pct);
  const min = sorted[0];
  const below75 = sorted.filter((d) => d.pct < 75);
  const below50 = sorted.filter((d) => d.pct < 50);
  const meetings = data.boardMeetingsHeld;

  const value = `${round1(min.pct)}% lowest attendance (${min.name})${below75.length ? ` — ${below75.length} of ${known.length} below 75%` : ` — all ${known.length} directors at or above 75%`}`;
  const rationale =
    (meetings != null ? `The board met ${meetings} time(s) during the year. ` : "") +
    (below50.length
      ? `${below50.length} director(s) attended under half the meetings (${below50.map((d) => `${d.name} ${round1(d.pct)}%`).join(", ")}) — a director who misses most meetings cannot be exercising oversight.`
      : below75.length
        ? `${below75.length} of ${known.length} directors fell below the 75% norm (lowest: ${min.name} at ${round1(min.pct)}%), though none dropped under half.`
        : `Every director attended at least ${round1(min.pct)}% of meetings, comfortably above the 75% norm — attendance is not a concern.`);

  const table: DataTable = {
    columns: ["Director", "Attended / held", "Attendance", "Status"],
    rows: sorted.map((d) => [
      d.name.trim(),
      d.attended != null && d.held != null ? `${d.attended} / ${d.held}` : "—",
      `${round1(d.pct)}%`,
      d.pct < 50 ? "Below 50%" : d.pct < 75 ? "Below 75%" : "OK",
    ]),
  };

  return {
    value,
    rationale,
    table,
    citation: citationForPage(evidence, null),
    confidence: "high",
    providerUsed: provider,
  };
}

// ---- per-director independence table (A1-04 True Independence) ----

interface IndepRow {
  name: string;
  tenureYears?: number | null;
  concern?: string;
  trulyIndependent?: boolean;
}
interface IndepExtract {
  found: boolean;
  directors?: IndepRow[];
}

const INDEP_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    directors: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          tenureYears: { type: ["integer", "null"] },
          concern: { type: "string" },
          trulyIndependent: { type: "boolean" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  required: ["found"],
  additionalProperties: false,
} as const;

async function analyzeIndependence(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `You are reading a company's Corporate Governance report + directors' profiles + the ` +
    `director-wise remuneration table from an annual report.\n` +
    freshnessBlock(evidence) +
    `List every INDEPENDENT director. For each, give: "tenureYears" (years since first ` +
    `appointment, integer if derivable), and assess GENUINE independence. Set ` +
    `"trulyIndependent" to FALSE only on a CLEAR disqualifier — tenure over ~10 years, is/was ` +
    `an employee or executive of the company/group, related to the promoter, or drawing heavy ` +
    `non-sitting-fee pay (large commission/consulting fees beyond normal sitting fees). If ` +
    `genuinely independent, or if it's unclear, set it TRUE (benefit of the doubt — do NOT ` +
    `penalise on suspicion). When FALSE, put the specific reason in "concern" (<=80 chars). ` +
    `Use the MOST RECENT year. If you cannot find the independent directors, set "found" false.\n\n` +
    passagesBlock(passages);

  const res = await extract<IndepExtract>("longContext", { prompt, temperature: 0 }, INDEP_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  const ids = (data.directors ?? []).filter((d) => d.name && d.name.trim());
  if (!data.found || ids.length === 0) return NA;

  // Concerns first so the flag-driving cases read at the top.
  const sorted = [...ids].sort((a, b) => Number(a.trulyIndependent !== false) - Number(b.trulyIndependent !== false));
  const flagged = sorted.filter((d) => d.trulyIndependent === false);

  // value LEADS with the concern count so the A1-04 custom rule reads it.
  const value = `${flagged.length} of ${sorted.length} independent directors with a genuine independence concern`;
  const rationale =
    flagged.length === 0
      ? `All ${sorted.length} independent directors appear genuinely independent — no long-tenure, ex-employee, promoter-related or fee-dependence red flags identified.`
      : `${flagged.length} of ${sorted.length} independent directors carry an independence concern: ${flagged
          .map((d) => `${d.name}${d.concern ? ` (${d.concern})` : ""}`)
          .join("; ")}. A director who isn't truly independent weakens the board's check on the promoter.`;
  const table: DataTable = {
    columns: ["Independent director", "Tenure (yrs)", "Independence check", "Status"],
    rows: sorted.map((d) => [
      d.name.trim(),
      d.tenureYears != null ? String(d.tenureYears) : "—",
      d.trulyIndependent === false ? (d.concern || "Concern") : "No concern found",
      d.trulyIndependent === false ? "Concern" : "Independent",
    ]),
  };

  return {
    value,
    rationale,
    table,
    citation: citationForPage(evidence, null),
    confidence: "medium",
    providerUsed: provider,
  };
}

// ---- board skills/competence matrix (A1-08; structured extraction) ----

interface SkillRow {
  skill: string;
  covered?: boolean;
}
interface SkillExtract {
  found: boolean;
  specific?: boolean;
  skills?: SkillRow[];
}

const SKILL_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    specific: { type: "boolean" },
    skills: {
      type: "array",
      items: {
        type: "object",
        properties: {
          skill: { type: "string" },
          covered: { type: "boolean" },
        },
        required: ["skill"],
        additionalProperties: false,
      },
    },
  },
  required: ["found"],
  additionalProperties: false,
} as const;

async function analyzeSkillMatrix(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const prompt =
    `You are reading the board "skills / expertise / competencies" matrix from a company's ` +
    `Corporate Governance report (SEBI requires listing the competencies the board identified ` +
    `as required, and mapping them to directors).\n` +
    freshnessBlock(evidence) +
    `Extract the list of competencies. For each, set "covered" true if at least one director is ` +
    `shown to possess it, false if it's an identified requirement that NO director covers (a ` +
    `gap). Also set "specific" — true if the matrix is company-tailored (real, differentiated ` +
    `competencies), false if it is generic BOILERPLATE (a copied template list with no real ` +
    `mapping). If there is no skills matrix at all, set "found" false.\n\n` +
    passagesBlock(passages);

  const res = await extract<SkillExtract>("longContext", { prompt, temperature: 0 }, SKILL_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  const skills = (data.skills ?? []).filter((s) => s.skill && s.skill.trim());
  if (!data.found || skills.length === 0) return NA;

  const gaps = skills.filter((s) => s.covered === false);
  const boilerplate = data.specific === false;
  // The FLAG is driven only by real, verifiable coverage GAPS — never by the
  // subjective "is this boilerplate?" judgement, which an LLM gets wrong (it
  // once red-flagged a fully-covered, clearly company-specific matrix). We still
  // NOTE a generic-looking matrix in the rationale, but it doesn't fire a red.
  const value = `${gaps.length} competency gap(s) — ${skills.length} competencies identified, ${skills.length - gaps.length} covered`;
  const rationale =
    gaps.length === 0
      ? `The board discloses ${skills.length} competencies, each mapped to at least one director — no coverage gaps.` +
        (boilerplate ? ` (The matrix framing is fairly generic, though coverage is complete.)` : ` The set is relevant to the company's business.`)
      : `${gaps.length} identified competenc${gaps.length === 1 ? "y is" : "ies are"} not covered by any director (${gaps
          .map((s) => s.skill)
          .join(", ")}) — a real skill gap, signalling the board may lack expertise its strategy needs.`;
  const table: DataTable = {
    columns: ["Competency", "Board coverage"],
    rows: skills.map((s) => [s.skill.trim(), s.covered === false ? "Gap" : "Covered"]),
  };

  return {
    value,
    rationale,
    table,
    citation: citationForPage(evidence, null),
    confidence: "medium",
    providerUsed: provider,
  };
}

// ---- qualitative (Mistral / Gemini) ----

interface QualExtract {
  relevant: boolean;
  found: boolean;
  confident?: boolean;
  value?: string;
  rationale?: string;
  evidenceQuote?: string;
  page?: number | null;
  /** Which [SOURCE n] block the answer came from — drives the citation. */
  sourceIndex?: number | null;
}

const QUAL_SCHEMA = {
  type: "object",
  properties: {
    relevant: { type: "boolean" },
    found: { type: "boolean" },
    confident: { type: "boolean" },
    value: { type: "string" },
    rationale: { type: "string" },
    evidenceQuote: { type: "string" },
    page: { type: ["integer", "null"] },
    sourceIndex: { type: ["integer", "null"] },
  },
  required: ["relevant", "found"],
  additionalProperties: false,
} as const;

/**
 * Shared instruction that turns a bare fact into a reader-grade answer: a short
 * `value` for the flag engine PLUS a `rationale` of 2-3 full sentences carrying
 * the actual figures/dates/names and why they matter — no green/red call.
 */
const RATIONALE_CORE =
  `You are a BUY-SIDE governance analyst writing for an investment committee. Don't ` +
  `just extract — ASSESS. Return TWO things:\n` +
  `  • "value": the one-line headline fact, WITH the key number, that drives the ` +
  `flag, e.g. "18.2% independent (2 of 11)" or "Auditor rotated in FY2023". If the ` +
  `item is inherently a COUNT or a RATE, "value" MUST contain that number.\n` +
  `  • "rationale": 2-4 tight sentences of ANALYSIS (as many as the evidence ` +
  `supports — do NOT pad), in this order: (1) the specific facts WITH numbers — ` +
  `counts, %, ₹ amounts, ratios, how-many-of-how-many, and the actual NAMES when it ` +
  `is about people; (2) CONTEXT — how it reads against the relevant norm (SEBI LODR / ` +
  `Ind AS / Companies Act minimum) and against the prior-year trend if the excerpts ` +
  `show it; (3) the SO-WHAT — what it signals about governance quality or investor ` +
  `risk. Write the way an analyst writes: sharp, quantified, names named, and call ` +
  `out anything that looks like box-ticking, a boilerplate/thin disclosure, or a gap. ` +
  `Stay STRICTLY grounded in the excerpts — no speculation, no invented numbers; if a ` +
  `needed detail isn't disclosed, SAY SO plainly (a disclosure gap is itself a ` +
  `finding). Do NOT declare green/red/pass/fail.\n`;

// Default grounding: answer ONLY about the subject company. Strengthened against
// the "deck comps table" leak — a pitch deck often names a listed peer/comparable
// (e.g. for benchmarking), and the extractor must NOT attribute that peer's facts
// to the subject (the real "Sigachi in a MetalBook report" failure mode).
const GROUNDING_SUBJECT =
  `GROUNDING (critical): write ONLY about the company named above, using ONLY facts ` +
  `that appear in the excerpts. Do NOT name, compare to, or import facts about any ` +
  `OTHER company (no invented "peers", no directors/auditors/figures from your own ` +
  `training knowledge). If the excerpts name a DIFFERENT company as a PEER / ` +
  `COMPARABLE / COMPETITOR / BENCHMARK — common in pitch decks, investor ` +
  `presentations and comparison tables — do NOT report ITS facts (revenue, margins, ` +
  `valuation, governance) as the subject's; answer only for the company named above. ` +
  `You MAY name a subsidiary/parent/related party that the excerpts themselves ` +
  `mention. If the excerpts are actually about a DIFFERENT, similarly-named company, ` +
  `do not answer from them.\n`;

// Cross-entity grounding: this item is about the PROMOTER's conduct at OTHER
// companies/ventures, so a fact about a DIFFERENT company IS the answer — as long
// as it is tied to THIS company's promoter/founder. Still strictly excerpt-bound.
const GROUNDING_CROSS_ENTITY =
  `GROUNDING (cross-entity item): this item assesses a named PERSON's track record — ` +
  `this company's PROMOTER, FOUNDER, CEO or a DIRECTOR — at OTHER companies and roles. ` +
  `So a fact about a DIFFERENT company or entity IS relevant when the excerpts tie it ` +
  `to one of this company's named people (their earlier/other businesses, defaults, ` +
  `frauds, wind-ups, or a legal case / regulatory action elsewhere — e.g. a director ` +
  `named in a loan-fraud case at another institution). Report it, naming the person ` +
  `and that other entity. Stay STRICTLY grounded in the excerpts — no invented cases ` +
  `and no facts from your own training knowledge; every claim must be linked to a ` +
  `NAMED person of this company, not merely a same-named stranger.\n`;

const RATIONALE_TAIL =
  `FRESHNESS: use the MOST RECENT fiscal year present in the excerpts; if several ` +
  `years appear, prefer the latest and IGNORE older ones. State which fiscal year ` +
  `the figures are for (e.g. "(FY2025-26)").\n` +
  `NIL IS A REAL ANSWER: if the item's figure/exposure is genuinely ZERO — the ` +
  `company reports none, or the line item is absent because there is nothing to ` +
  `report (no related-party transactions, no contingent liabilities, no goodwill, ` +
  `no promoter pledge, no group loans, etc.) — then set "value" to "Nil" or "₹0" ` +
  `EXPLICITLY. A true zero is a concrete favourable finding; do NOT report it as ` +
  `"not available". Reserve "not available" for when the figure genuinely can't be ` +
  `determined from the excerpts.\n`;

/** Grounding-aware instruction: permissive for promoter-elsewhere items, strict otherwise. */
function rationaleInstruction(crossEntity = false): string {
  return RATIONALE_CORE + (crossEntity ? GROUNDING_CROSS_ENTITY : GROUNDING_SUBJECT) + RATIONALE_TAIL;
}

// Back-compat: the subject-grounded instruction used by the note / numeric-from-doc
// extractors (which are never cross-entity).
const RATIONALE_INSTRUCTION = rationaleInstruction(false);

const LARGE_PASSAGE_CHARS = 12_000;

async function analyzeQualitative(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  const totalChars = passages.reduce((n, p) => n + p.text.length, 0);
  const role = totalChars > LARGE_PASSAGE_CHARS ? "longContext" : "reasoning";

  const subject = evidence.companyName ? `Company under review: ${evidence.companyName}\n` : "";
  const crossEntity = !!evidence.crossEntity;
  // The company half of the relevance gate flips for cross-entity items: for a
  // promoter-track-record-elsewhere item, a passage about a DIFFERENT company is the
  // answer (as long as it concerns this company's promoter), so we must NOT reject it
  // for naming another entity — only reject truly unrelated people/companies.
  const companyGate = crossEntity
    ? `OR (b) they are about a person/company UNRELATED to this company's promoter, ` +
      `founder, CEO or directors. NOTE: this item is about a named person's conduct at ` +
      `OTHER companies, so a passage about a DIFFERENT company IS relevant when it ` +
      `concerns one of this company's named people (promoter / founder / CEO / director) ` +
      `— do NOT reject it merely for naming another company.`
    : `OR (b) they are about a DIFFERENT company than the one under ` +
      `review — a same/similar-named entity, OR a peer/comparable/competitor named for ` +
      `benchmarking (e.g. a comps table in a deck) — rather than this company or its ` +
      `own named group. Do NOT answer a private company's item using facts about a ` +
      `same-named LISTED company from your knowledge.`;
  const prompt =
    subject +
    `Checklist item: ${item.item}\n` +
    (item.description ? `Definition: ${item.description}\n` : "") +
    freshnessBlock(evidence) +
    `\nRELEVANCE GATE — set "relevant" to false if EITHER: (a) these excerpts are about a ` +
    `CLEARLY DIFFERENT subject than this item (e.g. a revenue line for a contingent-` +
    `liability item), ${companyGate} Otherwise, sharing the general topic counts ` +
    `as relevant — when in doubt on topic (not company), treat it as RELEVANT; do not ` +
    `reject merely because the passage is brief or indirect.\n` +
    `If relevant, answer for this item. ${rationaleInstruction(crossEntity)}` +
    `If the excerpts genuinely don't answer it, set "found" to false. Set "confident" ` +
    `to false when the passage is on-topic but thin (we keep a low-confidence verdict ` +
    `rather than discarding it). Put the exact supporting sentence (<=240 chars) in ` +
    `"evidenceQuote" and its page in "page".\n` +
    CITE_SOURCE_INSTRUCTION +
    `\n` +
    passagesBlock(passages);

  const res = await extract<QualExtract>(role, { prompt, temperature: 0 }, QUAL_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  if (!data.relevant || !data.found || !data.value) return NA;
  // Web-sourced facts (news / market data) are inherently softer than audited
  // filings — keep them low-confidence even when the model is sure.
  const confidence = evidence.from === "web" || data.confident === false ? "low" : "medium";
  return {
    value: data.value,
    rationale: cleanRationale(data.rationale),
    evidenceQuote: data.evidenceQuote,
    citation: citationFor(evidence, data.page, data.sourceIndex),
    confidence,
    providerUsed: provider,
  };
}

// ---- table-heavy notes (Gemini reads the note's figures) ----

function noteNameFor(item: EngineItem): string {
  if (item.sectionCode === "A7a") return "Contingent liabilities and commitments";
  if (item.sectionCode === "A5") return "Related party transactions";
  return "the relevant financial-statement note";
}

async function analyzeNote(item: EngineItem, evidence: Evidence): Promise<Analysis> {
  const passages = evidence.passages ?? [];
  if (!passages.length) return NA;

  // A contingent-liabilities/commitments note lists every category that applies,
  // so a category that ISN'T listed means the company has none — a real nil, not
  // a data gap. (Zero exposure then reads GREEN downstream.)
  const isContingency = item.sectionCode === "A7a";
  const absenceClause = isContingency
    ? `A contingent-liabilities/commitments note lists EVERY category that applies. ` +
      `If the note is present but THIS specific category (per the title above) is NOT ` +
      `listed, the company has NO such exposure — set "found" to true and "value" to ` +
      `"Nil" (₹0). Only set "found" to false if the note itself is absent/unreadable.`
    : `If relevant but THIS item's figure isn't present, set "found" to false.`;

  const prompt =
    `You are reading the "${noteNameFor(item)}" note from an annual report. PDF tables ` +
    `are often flattened into messy text — reconstruct the figures carefully.\n` +
    (evidence.companyName ? `Company under review: ${evidence.companyName}\n` : "") +
    `Checklist item: ${item.item}\n` +
    (item.description ? `Definition: ${item.description}\n` : "") +
    freshnessBlock(evidence) +
    `\nExtract ONLY the figure(s) for THIS SPECIFIC item (per its title above) — in Rs crore, ` +
    `with the year if shown — and IGNORE other figures in the note (e.g. for "Corporate ` +
    `guarantees given" report only guarantees, not tax disputes or capital commitments). ` +
    `Prefer the most recent year. ${RATIONALE_INSTRUCTION}` +
    `The "rationale" must quote the actual Rs-crore figures (and the comparative year ` +
    `if shown) and note the trend. RELEVANCE: set "relevant" to false ONLY if these ` +
    `excerpts are clearly a different note. ${absenceClause} Set "confident" to false if ` +
    `the figures are unclear/partial. Put the exact supporting line in "evidenceQuote" ` +
    `and its page in "page".\n` +
    CITE_SOURCE_INSTRUCTION +
    `\n` +
    passagesBlock(passages);

  // Gemini (longContext) is best at reconstructing flattened tables; the quota
  // layer falls back through the chain if it is unavailable. A genuine provider
  // failure degrades to NA (quota errors still propagate → DEFER).
  const res = await extract<QualExtract>("longContext", { prompt, temperature: 0 }, QUAL_SCHEMA);
  if (!res) return NA;
  const { data, provider } = res;
  if (!data.relevant || !data.found || !data.value) return NA;
  return {
    value: data.value,
    rationale: cleanRationale(data.rationale),
    evidenceQuote: data.evidenceQuote,
    citation: citationFor(evidence, data.page, data.sourceIndex),
    confidence: data.confident === false ? "low" : "medium",
    providerUsed: provider,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Trim a model rationale; drop it if empty or a bare echo of nothing useful. */
function cleanRationale(s: string | undefined | null): string | undefined {
  const t = (s ?? "").trim();
  if (t.length < 8) return undefined;
  return t.slice(0, 600);
}
