import { prisma } from "@/lib/db";
import { isCommitted, summarize } from "@/lib/orchestrate";
import type { RunSummary } from "@/lib/orchestrate";
import { CHECKLIST_TOTAL, isInFlight, isStalled } from "@/lib/analyze/progress";
import { parseTable, type DataTable } from "@/lib/engine/types";
import { isListedOnlyItem, LISTED_ONLY_NA_VERDICT } from "@/lib/engine/applicability";

/**
 * Read models for the report UI + exporters. One place loads a company's latest
 * run into a fully-shaped, presentation-ready object (mirrors analyze-run's
 * writeReport): committed-only `flag`, a non-terminal item's leftover flag in
 * `staleFlag`, evidence, citation and confidence.
 */

export type FlagName = "GREEN" | "RED" | "NEUTRAL" | "NOT_AVAILABLE";

/** Where an answer came from, in a form the reader can act on. */
export type SourceKind = "document" | "web" | "research" | "screener" | "none";

export interface ReportSource {
  page: number | null;
  /**
   * A link the reader can actually open — http(s) ONLY. Internal locators
   * (`upload://…`, `derived://…`) are stored on a SourceDoc but are meaningless
   * in a browser, so they never surface as a link.
   */
  url: string | null;
  /** The source document's name, when the answer came from a harvested filing. */
  doc: string | null;
  /** Always populated: what to show when there is no clickable link. */
  label: string;
  kind: SourceKind;
}

/** Only an http(s) URL is a link a reader can follow. */
function httpUrl(raw: string | null | undefined): string | null {
  const u = (raw ?? "").trim();
  return /^https?:\/\//i.test(u) ? u : null;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * Describe an item's source so EVERY answered row can show one.
 *
 * A verdict without a traceable source is not usable by an analyst, but a
 * citation used to be rendered only when a URL existed — so an answer taken
 * from a harvested PDF (name + page known) or from web research (no single
 * canonical URL) appeared to have no source at all. We therefore always
 * produce a LABEL, and expose a `url` only when it is genuinely followable.
 * Pure, so the report page, the Excel export and the HTML export can't drift.
 */
export function describeSource(input: {
  doc: string | null;
  page: number | null;
  url: string | null;
  provider: string | null;
}): ReportSource {
  const url = httpUrl(input.url);
  const doc = input.doc;
  const page = input.page;
  const provider = (input.provider ?? "").toLowerCase();
  const pageSuffix = page != null ? ` · p.${page}` : "";

  if (doc) return { page, url, doc, label: `${doc}${pageSuffix}`, kind: "document" };
  if (url) return { page, url, doc, label: `${hostOf(url)}${pageSuffix}`, kind: "web" };
  // No document and no link: say HOW it was established rather than nothing.
  if (provider.includes("muns")) {
    return { page, url, doc, label: "Web research — no single citable page", kind: "research" };
  }
  if (provider.includes("deterministic")) {
    return { page, url, doc, label: "Screener financial data", kind: "screener" };
  }
  if (page != null) return { page, url, doc, label: `p.${page}`, kind: "document" };
  return { page, url, doc, label: "Source not recorded", kind: "none" };
}

export interface ReportItem {
  id: string;
  item: string;
  description: string | null;
  outputFormat: string | null;
  sectionCode: string;
  status: string;
  flag: FlagName | null; // committed-only
  staleFlag: FlagName | null; // leftover flag on a non-terminal item
  /**
   * For a NOT_AVAILABLE flag, WHY it's blank:
   *   - "not_applicable": a listed-only item on an unlisted company (by design)
   *   - "no_data": genuinely couldn't be answered from the available sources
   */
  naKind: "not_applicable" | "no_data" | null;
  value: string | null;
  verdict: string | null;
  confidence: number | null;
  provider: string | null;
  isNonNegotiable: boolean;
  needsReview: boolean;
  evidenceQuote: string | null;
  /** Structured breakdown (e.g. per-director overboarding), when present. */
  table: DataTable | null;
  source: ReportSource;
}

/** A harvested document the run had access to (for the report's source list). */
export interface ReportDoc {
  name: string;
  type: string;
  url: string | null;
  pages: number | null;
}

export interface ReportSection {
  code: string;
  name: string;
  items: ReportItem[];
  counts: { green: number; red: number; neutral: number; na: number; total: number };
}

export interface CompanyReport {
  runId: string;
  ticker: string | null;
  company: string;
  exchange: string | null;
  sector: string | null;
  status: string;
  createdAt: string;
  lastProcessedAt: string | null;
  summary: RunSummary | null;
  sections: ReportSection[];
  /** Documents the run harvested + read from (source transparency). */
  documents: ReportDoc[];
  /** convenience rollup for headers/cards */
  answered: number; // green + red + neutral
  total: number;
  /**
   * Items this run has actually committed (incl. blanks). Zero means there is
   * literally nothing to render — the page shows live progress or a retry rather
   * than a full-length report of empty rows.
   */
  committed: number;
  /**
   * A newer (or this same) run still being worked on. Present while an analysis
   * or re-analysis is in flight; null once nothing is running. The page shows a
   * live progress bar off this rather than serving an empty report.
   */
  live: LiveRun | null;
}

/** A run that is genuinely still being worked on (drives the live tile / bar). */
export interface LiveRun {
  runId: string;
  status: string;
  /** Items with a real green/red/neutral verdict so far. */
  answered: number;
  /** Items committed so far (incl. blanks) — the bulk of the progress bar. */
  doneItems: number;
  total: number;
  /** Last recorded activity — `lastProcessedAt`, else when the run was created. */
  updatedAt: string;
}

export interface CompanyCard {
  ticker: string | null;
  company: string;
  exchange: string | null;
  sector: string | null;
  /**
   * The run this card's numbers come from — the company's latest FINISHED run
   * when it has one, so starting a re-analysis never blanks an existing report.
   */
  runId: string;
  status: string;
  answered: number;
  total: number;
  reds: number;
  green: number;
  neutral: number;
  na: number;
  gatePass: boolean | null;
  updatedAt: string;
  /**
   * The company's newest run while a worker is still on it. For a first-ever
   * analysis this IS the card's run (`status` is not DONE); for a re-analysis it
   * is a second, newer run sitting alongside the finished report above.
   */
  live: LiveRun | null;
}

const NA = "NOT_AVAILABLE";

function countItems(items: ReportItem[]): ReportSection["counts"] {
  const c = { green: 0, red: 0, neutral: 0, na: 0, total: items.length };
  for (const it of items) {
    const f = it.flag;
    if (f === "GREEN") c.green++;
    else if (f === "RED") c.red++;
    else if (f === "NEUTRAL") c.neutral++;
    else c.na++; // NOT_AVAILABLE or not-yet-committed
  }
  return c;
}

/**
 * Load a company's report (by ticker, or a specific runId) presentation-ready.
 *
 * Which run gets shown matters: taking "the latest run" blindly means the moment
 * a re-analysis starts, the reader opening that company is served the new, still
 * EMPTY run instead of the report that is sitting right there. So the newest run
 * with something in it wins, and the still-working run is reported separately as
 * `live` so the page can show progress alongside (or instead of) the report.
 */
export async function loadReport(tickerOrRunId: string, now: Date = new Date()): Promise<CompanyReport | null> {
  const requestedRun = await prisma.analysisRun.findUnique({
    where: { id: tickerOrRunId },
    include: { company: true },
  });
  const company =
    requestedRun?.company ??
    (await prisma.company.findFirst({
      where: { ticker: tickerOrRunId.toUpperCase() },
      orderBy: { createdAt: "desc" },
    }));
  if (!company) return null;

  const companyRuns = await prisma.analysisRun.findMany({
    where: { companyId: company.id },
    orderBy: { createdAt: "desc" },
    include: { company: true },
  });
  if (!companyRuns.length) return null;

  // Committed-item counts for every run of this company — one query, so picking
  // the run to display (and describing the live one) costs nothing extra.
  const committedByRun = new Map<string, number>();
  const answeredByRun = new Map<string, number>();
  const counts = await prisma.itemResult.groupBy({
    by: ["runId", "flag"],
    where: { runId: { in: companyRuns.map((r) => r.id) }, status: { in: ["DONE", "NEEDS_REVIEW"] } },
    _count: { _all: true },
  });
  for (const c of counts) {
    const n = c._count._all;
    committedByRun.set(c.runId, (committedByRun.get(c.runId) ?? 0) + n);
    if (c.flag === "GREEN" || c.flag === "RED" || c.flag === "NEUTRAL") {
      answeredByRun.set(c.runId, (answeredByRun.get(c.runId) ?? 0) + n);
    }
  }

  const latest = companyRuns[0];
  const run =
    // An explicitly requested runId is honoured as-is…
    requestedRun ??
    // …otherwise the newest FINISHED run — a complete report. A run that hasn't
    // reached DONE is never shown as a report (the caller renders its progress
    // instead), so there's no reason to prefer an unfinished run over the latest.
    companyRuns.find((r) => r.status === "DONE") ??
    latest;

  // The run whose progress the page should track: the displayed run while it is
  // still being worked on, or — when a finished report is displayed — a newer
  // re-analysis running behind it (so the finished report shows an "updating"
  // badge and refreshes itself when the re-run lands).
  const workingRun = run.status === "DONE" ? latest : run;
  const lastActivity = workingRun.lastProcessedAt ?? workingRun.createdAt;
  const working =
    workingRun.status === "PARTIAL" ||
    (isInFlight(workingRun.status) && !isStalled(workingRun.status, lastActivity, now));
  const live: LiveRun | null = working
    ? {
        runId: workingRun.id,
        status: workingRun.status,
        answered: answeredByRun.get(workingRun.id) ?? 0,
        doneItems: committedByRun.get(workingRun.id) ?? 0,
        total: workingRun.itemsTotal > 0 ? workingRun.itemsTotal : CHECKLIST_TOTAL,
        updatedAt: lastActivity.toISOString(),
      }
    : null;

  const [items, sections, results, docs] = await Promise.all([
    prisma.checklistItem.findMany({ orderBy: [{ sectionCode: "asc" }, { orderIndex: "asc" }] }),
    prisma.checklistSection.findMany({ orderBy: { orderIndex: "asc" } }),
    prisma.itemResult.findMany({ where: { runId: run.id } }),
    prisma.sourceDoc.findMany({
      where: { runId: run.id },
      select: { id: true, name: true, type: true, sourceUrl: true, pages: true },
      orderBy: [{ type: "asc" }, { name: "asc" }],
    }),
  ]);
  const byId = new Map(results.map((r) => [r.itemId, r]));
  const docById = new Map(docs.map((d) => [d.id, d]));

  // Applicability is AUTHORITATIVE at read time: a listed-only item on an unlisted
  // company is "not applicable" regardless of any flag a prior pass may have stored
  // (a run that spanned a deploy, or was evaluated before the gate existed, can
  // otherwise show a stale NEUTRAL/GREEN on a structurally-inapplicable item).
  const unlisted = !run.company.ticker;
  const forcedNA = (id: string) => unlisted && isListedOnlyItem(id);

  const reportSections: ReportSection[] = sections.map((s) => {
    const secItems: ReportItem[] = items
      .filter((it) => it.sectionCode === s.code)
      .map((it) => {
        const r = byId.get(it.id);
        const committed = isCommitted(r?.status);
        const na = forcedNA(it.id);
        return {
          id: it.id,
          item: it.item,
          description: it.description,
          outputFormat: it.outputFormat,
          sectionCode: it.sectionCode,
          status: na ? "DONE" : (r?.status ?? "PENDING"),
          flag: (na ? NA : committed ? (r?.flag ?? null) : null) as FlagName | null,
          staleFlag: (!na && !committed && r?.flag ? r.flag : null) as FlagName | null,
          naKind: na
            ? "not_applicable"
            : committed && r?.flag === NA
              ? r?.verdict === LISTED_ONLY_NA_VERDICT
                ? "not_applicable"
                : "no_data"
              : null,
          value: na ? "not applicable" : (r?.value ?? null),
          verdict: na ? LISTED_ONLY_NA_VERDICT : (r?.verdict ?? null),
          confidence: r?.confidence ?? null,
          provider: r?.providerUsed ?? null,
          isNonNegotiable: r?.isNonNegotiable ?? it.isNonNegotiable,
          needsReview: r?.status === "NEEDS_REVIEW",
          // A structured table rides in evidenceQuote behind a marker — split it out.
          table: parseTable(r?.evidenceQuote),
          evidenceQuote: parseTable(r?.evidenceQuote) ? null : (r?.evidenceQuote ?? null),
          source: describeSource({
            page: r?.sourcePage ?? null,
            url: r?.sourceUrl ?? null,
            doc: (r?.sourceDocId ? docById.get(r.sourceDocId)?.name : null) ?? null,
            provider: r?.providerUsed ?? null,
          }),
        };
      });
    return { code: s.code, name: s.name, items: secItems, counts: countItems(secItems) };
  });

  const allItems = reportSections.flatMap((s) => s.items);
  const answered = allItems.filter((i) => i.flag === "GREEN" || i.flag === "RED" || i.flag === "NEUTRAL").length;

  // Recompute the summary from the LIVE item results rather than trusting the
  // stored summaryJson — a later stage (e.g. MUNS backfill) may have filled
  // items after analyze-run wrote the summary, so the stored tally can be stale.
  const summary = summarize(
    items.map((it) => ({ id: it.id, sectionCode: it.sectionCode, isNonNegotiable: it.isNonNegotiable })),
    sections.map((s) => ({ code: s.code, name: s.name })),
    // Apply the same applicability override to the tally so the KPIs match the rows.
    items.map((it) => {
      if (forcedNA(it.id)) return { itemId: it.id, status: "DONE", flag: NA };
      const r = byId.get(it.id);
      return { itemId: it.id, status: r?.status ?? "PENDING", flag: r?.flag ?? null };
    }),
  );

  return {
    runId: run.id,
    ticker: run.company.ticker,
    company: run.company.name,
    exchange: run.company.exchange ?? null,
    sector: run.company.sector ?? null,
    status: run.status,
    createdAt: run.createdAt.toISOString(),
    lastProcessedAt: run.lastProcessedAt?.toISOString() ?? null,
    summary,
    sections: reportSections,
    // Only followable links — an uploaded/derived doc's internal locator
    // (`upload://…`) would render as a dead link in the documents panel.
    documents: docs.map((d) => ({ name: d.name, type: d.type, url: httpUrl(d.sourceUrl), pages: d.pages ?? null })),
    answered,
    total: allItems.length,
    committed: committedByRun.get(run.id) ?? 0,
    live,
  };
}

/**
 * One card per company for the landing/list page.
 *
 * Two rules keep the dashboard honest, both learned the hard way:
 *
 *  1. **A card shows the latest FINISHED run**, not blindly the latest run. Kicking
 *     off a re-analysis therefore leaves the existing report on screen (and
 *     openable) instead of replacing it with an empty one.
 *  2. **A run nobody is working on is not shown at all.** A worker that dies
 *     before it writes anything (a failed CI step, a cancelled runner) leaves its
 *     run at QUEUED for good; without this it would sit on the dashboard
 *     "running" forever and open as a blank report. `live` is populated only
 *     while a run is genuinely progressing — see `isStalled`.
 *
 * Batched to 3 queries total (companies → runs → grouped flag counts) instead of
 * 1 + 2×N round-trips, which made the home page crawl once a handful of
 * companies existed.
 */
export async function listCompanyCards(now: Date = new Date()): Promise<CompanyCard[]> {
  const companies = await prisma.company.findMany({ orderBy: { name: "asc" } });
  if (!companies.length) return [];
  const companyIds = companies.map((c) => c.id);

  // All runs, newest first — the first per company is the latest, and the first
  // DONE one is the newest finished report.
  const runs = await prisma.analysisRun.findMany({
    where: { companyId: { in: companyIds } },
    orderBy: { createdAt: "desc" },
  });
  type Run = (typeof runs)[number];
  const latestRun = new Map<string, Run>();
  const finishedRun = new Map<string, Run>();
  for (const r of runs) {
    if (!latestRun.has(r.companyId)) latestRun.set(r.companyId, r);
    if (r.status === "DONE" && !finishedRun.has(r.companyId)) finishedRun.set(r.companyId, r);
  }

  const activity = (r: Run) => r.lastProcessedAt ?? r.createdAt;
  /** A worker is genuinely on this run (PARTIAL is paused-by-design, not dead). */
  const isLive = (r: Run) => r.status === "PARTIAL" || (isInFlight(r.status) && !isStalled(r.status, activity(r), now));

  const shown = companies
    .map((c) => {
      const latest = latestRun.get(c.id);
      if (!latest) return null;
      const finished = finishedRun.get(c.id);
      const live = isLive(latest) ? latest : null;
      // Neither a finished report nor a live run → an abandoned attempt. Hidden.
      if (!finished && !live) return null;
      return { company: c, run: finished ?? latest, live: live && live.id === finished?.id ? null : live };
    })
    .filter((x): x is { company: (typeof companies)[number]; run: Run; live: Run | null } => x !== null);

  const runIds = [...new Set(shown.flatMap((s) => [s.run.id, s.live?.id]).filter((id): id is string => Boolean(id)))];
  // Committed flag tallies for all those runs — one groupBy instead of N findMany.
  const grouped = runIds.length
    ? await prisma.itemResult.groupBy({
        by: ["runId", "flag"],
        where: { runId: { in: runIds }, status: { in: ["DONE", "NEEDS_REVIEW"] } },
        _count: { _all: true },
      })
    : [];
  const tally = new Map<string, { green: number; red: number; neutral: number; na: number }>();
  for (const g of grouped) {
    const t = tally.get(g.runId) ?? { green: 0, red: 0, neutral: 0, na: 0 };
    const n = g._count._all;
    if (g.flag === "GREEN") t.green += n;
    else if (g.flag === "RED") t.red += n;
    else if (g.flag === "NEUTRAL") t.neutral += n;
    else if (g.flag === NA) t.na += n;
    tally.set(g.runId, t);
  }
  const counted = (runId: string) => tally.get(runId) ?? { green: 0, red: 0, neutral: 0, na: 0 };

  const cards: CompanyCard[] = [];
  for (const { company: c, run, live } of shown) {
    const t = counted(run.id);
    const summary = run.summaryJson as unknown as RunSummary | null;
    const lt = live ? counted(live.id) : null;
    cards.push({
      ticker: c.ticker,
      company: c.name,
      exchange: c.exchange ?? null,
      sector: c.sector ?? null,
      runId: run.id,
      status: run.status,
      answered: t.green + t.red + t.neutral,
      total: t.green + t.red + t.neutral + t.na,
      reds: t.red,
      green: t.green,
      neutral: t.neutral,
      na: t.na,
      gatePass: summary?.nonNegotiable?.gatePass ?? null,
      updatedAt: activity(run).toISOString(),
      live:
        live && lt
          ? {
              runId: live.id,
              status: live.status,
              answered: lt.green + lt.red + lt.neutral,
              doneItems: lt.green + lt.red + lt.neutral + lt.na,
              total: live.itemsTotal > 0 ? live.itemsTotal : CHECKLIST_TOTAL,
              updatedAt: activity(live).toISOString(),
            }
          : null,
    });
  }
  return cards;
}
