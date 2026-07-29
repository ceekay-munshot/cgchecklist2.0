/**
 * Source recency — which harvested document is the MOST RECENT one.
 *
 * A run holds several years of filings at once (the harvester keeps the last 3
 * annual reports plus concalls). Retrieval used to read them in insertion order
 * and keyword-score every page equally, so a stale year could outscore the
 * current one and answer the item — e.g. board composition quoted from FY2024-25
 * while the rest of the report ran on FY2025-26. Recency is not a tiebreaker
 * here: for a governance checklist, LAST YEAR'S ANSWER IS A WRONG ANSWER.
 *
 * So we parse the period out of the document's name (Screener labels its links
 * "Financial Year 2025", "Nov 2025 Transcript", …), rank newest-first, and let
 * `getEvidence` read the newest year FIRST — widening to older documents only
 * when the newest genuinely doesn't carry the answer.
 *
 * PURE (no DB, no LLM) so the parsing rules are unit-testable.
 */

/** The period a document covers, as far as its name reveals it. */
export interface DocPeriod {
  /** Fiscal/calendar year the document belongs to — the ENDING year of a range. */
  year: number | null;
  /** 1-12 when the name carries a month (concalls, announcements), else null. */
  month: number | null;
}

/** Anything with a name (and optionally a harvest timestamp) we can rank. */
export interface RankableDoc {
  name?: string | null;
  createdAt?: Date | string | number | null;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

// Guard against picking up a BSE scrip code / document id as a "year".
const MIN_YEAR = 1990;
const MAX_YEAR = 2100;

function inRange(y: number): boolean {
  return y >= MIN_YEAR && y <= MAX_YEAR;
}

/** Expand a 2-digit range tail ("2024-25" → 2025); pass 4-digit tails through. */
function endYearOfRange(start: number, tail: string): number | null {
  if (tail.length === 4) {
    const end = Number(tail);
    return inRange(end) ? end : null;
  }
  // "24-25" style: the tail shares the start's century unless it wraps (99-00).
  // Resolve the wrap BEFORE range-checking, so "1999-00" reads as 2000, not 1900.
  const century = Math.floor(start / 100) * 100;
  const raw = century + Number(tail);
  const end = raw < start ? raw + 100 : raw;
  return inRange(end) ? end : null;
}

/**
 * The period a document name refers to. Handles the shapes Screener and Indian
 * filings actually use:
 *   "Financial Year 2025" · "FY2025" · "FY 2024-25" · "Annual Report 2024-2025"
 *   "2024-25" · "Nov 2025 Transcript" · "March 2025"
 * A YEAR RANGE resolves to its ENDING year, because that is the year the report
 * actually reports on (FY2024-25 → 2025).
 */
export function parseDocPeriod(name: string | null | undefined): DocPeriod {
  const s = (name ?? "").trim();
  if (!s) return { year: null, month: null };

  let year: number | null = null;

  // 1) A year RANGE wins — it is the least ambiguous ("2024-25", "2024-2025").
  const range = s.match(/\b((?:19|20)\d{2})\s*[-–/]\s*(\d{2}|\d{4})\b/);
  if (range) {
    const start = Number(range[1]);
    if (inRange(start)) year = endYearOfRange(start, range[2]);
  }

  // 2) Otherwise the LARGEST plausible standalone year in the name — a filing
  //    labelled "Annual Report 2025 (filed 2024)" is about 2025.
  if (year == null) {
    for (const m of s.matchAll(/\b((?:19|20)\d{2})\b/g)) {
      const y = Number(m[1]);
      if (inRange(y) && (year == null || y > year)) year = y;
    }
  }

  // 3) A leading/embedded month name ("Nov 2025 Transcript") orders same-year docs.
  let month: number | null = null;
  const mon = s.toLowerCase().match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/);
  if (mon) month = MONTHS[mon[1]] ?? null;

  return { year, month };
}

/** Just the year a document belongs to (null when its name reveals none). */
export function docYear(name: string | null | undefined): number | null {
  return parseDocPeriod(name).year;
}

/** Short human label for a document's period, e.g. "FY2025" — null when unknown. */
export function periodLabel(name: string | null | undefined): string | null {
  const { year } = parseDocPeriod(name);
  return year == null ? null : `FY${year}`;
}

function createdAtMs(d: RankableDoc): number {
  const v = d.createdAt;
  if (v == null) return 0;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Rank documents NEWEST FIRST: by parsed year, then month, then harvest order.
 * Documents whose name reveals no year sort LAST — they may be anything, so a
 * dated document is always preferred over an undated one. Stable and pure.
 */
export function rankDocsByRecency<T extends RankableDoc>(docs: T[]): T[] {
  return [...docs]
    .map((doc, i) => ({ doc, i, p: parseDocPeriod(doc.name) }))
    .sort((a, b) => {
      const ay = a.p.year ?? -Infinity;
      const by = b.p.year ?? -Infinity;
      if (ay !== by) return by - ay;
      const am = a.p.month ?? 0;
      const bm = b.p.month ?? 0;
      if (am !== bm) return bm - am;
      const ac = createdAtMs(a.doc);
      const bc = createdAtMs(b.doc);
      if (ac !== bc) return ac - bc; // harvest order = Screener's recent-first listing
      return a.i - b.i;
    })
    .map((x) => x.doc);
}

/** The most recent year any of these documents covers (null if none is dated). */
export function latestDocYear(docs: RankableDoc[]): number | null {
  let max: number | null = null;
  for (const d of docs) {
    const y = docYear(d.name);
    if (y != null && (max == null || y > max)) max = y;
  }
  return max;
}

/**
 * The documents covering the most recent year — the set retrieval should read
 * FIRST. Returns an empty array when no document is dated (the caller then just
 * uses everything, i.e. today's behaviour with no regression).
 */
export function newestDocs<T extends RankableDoc>(docs: T[]): T[] {
  const latest = latestDocYear(docs);
  if (latest == null) return [];
  return docs.filter((d) => docYear(d.name) === latest);
}

/**
 * The freshness line handed to the extractor. Naming the year of the document it
 * is reading — and forbidding an older one — is what stops a model from quoting
 * a prior-year comparative column when both are on the page.
 */
export function freshnessNote(docs: RankableDoc[]): string | null {
  const latest = latestDocYear(docs);
  if (latest == null) return null;
  return (
    `SOURCE RECENCY: the most recent document available for this company is ` +
    `FY${latest}. Answer from FY${latest} data. If an excerpt shows several ` +
    `years (a comparative column, a multi-year table), use the FY${latest} ` +
    `figure and IGNORE the earlier ones, and state the year you used.`
  );
}
