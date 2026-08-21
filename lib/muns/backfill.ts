import pLimit from "p-limit";
import { prisma } from "@/lib/db";
import { analyzeItem } from "@/lib/engine/analyzeItem";
import { buildVerdict } from "@/lib/engine/evaluateItem";
import { assignFlag } from "@/lib/engine/flag";
import { loadCompanyScale, loadNoPromoter } from "@/lib/engine/evidence";
import { fromPrismaItem, kindOf, serializeTable, type Evidence } from "@/lib/engine/types";
import { summarize } from "@/lib/orchestrate";
import { runAllLanes, type LaneSection } from "./lanes";
import { mentionsForeignCompany } from "./prompts";
import { munsConfigured, munsEnv, defaultDateWindow, dateWindowForItem, type MunsQueryContext } from "./client";
import {
  getCachedAnswers,
  putCachedAnswers,
  planMunsResearch,
  type CachedAnswer,
  type MunsCacheEntry,
} from "./cache";

/**
 * MUNS backfill — fill the REMAINING (currently NOT_AVAILABLE) parameters.
 *
 * SAFETY: the target set is chosen from DATA, not a hardcoded list — only items
 * whose current committed flag is NOT_AVAILABLE (or that were never answered) are
 * touched. Every already-working parameter (the Tier-1 numerics + reached
 * document items) is left exactly as it is. Each MUNS answer is fed through the
 * repo's EXISTING classifier (analyzeItem → assignFlag), so backfilled params
 * produce the SAME ItemResult record + green/red verdict shape as wired ones.
 */

const CONFIDENCE_SCORE = { high: 0.9, medium: 0.6, low: 0.3 } as const;
const COMMITTED = new Set(["DONE", "NEEDS_REVIEW"]);
/**
 * Concurrency for the classification pass. Same knob (and same default) as the
 * main orchestrator, so backfill classification stays under the free-tier
 * per-minute limits exactly like the base analysis does.
 */
const CLASSIFY_CONCURRENCY = Number(process.env.ANALYZE_CONCURRENCY) || 2;

/**
 * Sharper research directives for promoter/management-INTEGRITY items. Left to the
 * bare item text, MUNS returns a generic "no external track record" — it doesn't
 * distinguish a genuinely clean promoter from one it simply didn't dig into (the
 * AFCOM promoter-reputation miss). These directives tell it to actively hunt each
 * NAMED person's adverse history across all time and sources. Appended to the
 * question; the 3-bullet answer format is unchanged.
 */
const ADVERSE_HUNT_DIRECTIVE: Record<string, string> = {
  "A1-05":
    "Do NOT just count directorships (that is a separate item). For EACH board member INDIVIDUALLY, by full name — especially the INDEPENDENT directors — research their PERSONAL reputation and integrity across the LAST 15 YEARS, not just recent news. Search every source class separately, because they index different kinds of trouble: (a) news archives for fraud, scam, arrest, jail, bail, custody, FIR, chargesheet, money laundering, smuggling, bribery; (b) regulator and tribunal records — SEBI, CBI, ED, SFIO, NCLT/NCLAT, RBI — for orders, penalties, bans, debarment or disqualification; (c) court records including IndianKanoon and High Court/Supreme Court judgments where the person is named as accused or respondent; (d) lender distress signals — wilful-defaulter lists, CIBIL 'suit filed' records, insolvency and auction notices; (e) Valuepickr and investor forums for governance concerns; (f) resignations under a cloud at other boards. Give a per-director verdict: name → standing/credibility → any red flag WITH the entity, the year and the source. If a director is genuinely clean after searching ALL of the above, say so per name and say which sources you checked; do NOT infer a clean record from absence.",
  "A9-04":
    "For EACH named promoter and director INDIVIDUALLY (by full name), actively search ALL history and sources — news, Valuepickr and investor forums, MCA filings, credit-rating rationales, and SEBI/NCLT/court/tribunal records — for any past business failure, default, insolvency, fraud, siphoning, litigation, regulatory action, or resignation-under-cloud at OTHER companies. Report each with the entity and year. Only if a thorough search finds nothing, say 'no adverse record found' — do NOT infer a clean record from absence.",
  "A13-01":
    "Assess management depth AND the promoter/CEO's credibility by full name: prior ventures and how they fared, any failures, litigation or controversy — search news and forums, not just the current role.",
  "A13-02":
    "Assess the CEO/MD's actual track record and credibility by full name: past ventures and outcomes, capital-allocation history, and any failure, litigation or controversy — search news and investor forums, not just the current designation.",
  "A13-07":
    "List the promoter's OTHER businesses by name and, for each, whether it has faced failure, default, litigation or controversy — search each entity, not just this company's filings.",
};

/** The MUNS question text for an item — item text plus any adverse-hunt directive. */
function questionText(itemId: string, itemText: string): string {
  const directive = ADVERSE_HUNT_DIRECTIVE[itemId];
  return directive ? `${itemText} — ${directive}` : itemText;
}

export interface BackfillOutcome {
  skipped?: boolean;
  reason?: string;
  targets: number;
  fetched: number; // MUNS returned a usable answer
  filled: number; // produced a non-NA flag and was written
  byFlag: Record<string, number>;
}

/** True when a forced re-research is requested (bypass the cache read). */
function munsForceEnv(): boolean {
  const v = process.env.MUNS_FORCE;
  return v === "1" || v === "true";
}

export async function munsBackfill(
  runId: string,
  opts: { lanes?: number; force?: boolean; log?: (msg: string) => void } = {},
): Promise<BackfillOutcome> {
  const log = opts.log ?? (() => {});
  const empty: BackfillOutcome = { targets: 0, fetched: 0, filled: 0, byFlag: {} };
  if (!munsConfigured()) return { ...empty, skipped: true, reason: "MUNS_TOKEN not set" };

  const run = await prisma.analysisRun.findUnique({ where: { id: runId }, include: { company: true } });
  if (!run) return { ...empty, skipped: true, reason: `run ${runId} not found` };

  const [items, sections, results] = await Promise.all([
    prisma.checklistItem.findMany({ orderBy: [{ sectionCode: "asc" }, { orderIndex: "asc" }] }),
    prisma.checklistSection.findMany({ orderBy: { orderIndex: "asc" } }),
    prisma.itemResult.findMany({ where: { runId }, select: { itemId: true, status: true, flag: true } }),
  ]);
  const resultByItem = new Map(results.map((r) => [r.itemId, r]));

  // Target = blanks only: no committed result, or a committed NOT_AVAILABLE.
  const targets = items.filter((it) => {
    const r = resultByItem.get(it.id);
    if (!r || !COMMITTED.has(r.status)) return true;
    return r.flag == null || r.flag === "NOT_AVAILABLE";
  });
  if (!targets.length) {
    // analyze-run deferred the run to PROCESSING so the loading screen waited;
    // nothing to fill. Finalize to DONE — unless a QA self-audit step follows
    // (QA_REVIEW), in which case leave PROCESSING for qa-review to finalize.
    if (!process.env.QA_REVIEW) {
      await prisma.analysisRun.update({ where: { id: runId }, data: { status: "DONE" } }).catch(() => {});
    }
    return { ...empty, reason: "no blank parameters" };
  }

  // Reuse this company's prior research where it is still fresh, so REPEAT runs are
  // stable (live web research is the main run-to-run variance source). Only the
  // genuinely-new items are researched live. `force` (opt or MUNS_FORCE) re-fetches
  // everything; a disabled/empty cache simply yields no reuse → today's behaviour.
  const force = opts.force ?? munsForceEnv();
  const cached: Map<string, CachedAnswer> = force
    ? new Map()
    : await getCachedAnswers(run.companyId, targets.map((t) => t.id));
  const { live: liveIds } = planMunsResearch(targets.map((t) => t.id), new Set(cached.keys()));
  const liveSet = new Set(liveIds);
  const liveTargets = targets.filter((t) => liveSet.has(t.id));

  // Build lane sections (grouped by section; sequential 1..N numbering in order).
  // Only the LIVE targets go through MUNS — cached items are merged in afterwards.
  const sectionMeta = new Map(sections.map((s, i) => [s.code, { number: i + 1, title: s.name }]));
  const bySection = new Map<string, LaneSection>();
  for (const it of liveTargets) {
    const meta = sectionMeta.get(it.sectionCode) ?? { number: bySection.size + 1, title: it.sectionCode };
    let sec = bySection.get(it.sectionCode);
    if (!sec) {
      sec = { code: it.sectionCode, number: meta.number, title: meta.title, params: [] };
      bySection.set(it.sectionCode, sec);
    }
    sec.params.push({ id: it.id, sectionCode: it.sectionCode, sectionNumber: meta.number, sectionTitle: meta.title, text: questionText(it.id, it.item) });
  }
  const laneSections = [...bySection.values()];

  const ctx: MunsQueryContext = {
    ticker: run.company.ticker ?? run.company.name,
    companyName: run.company.name,
    ...defaultDateWindow(),
  };
  log(
    `MUNS backfill: ${targets.length} blank parameters ` +
      `(${cached.size} reused from cache, ${liveTargets.length} researched live) ` +
      `across ${laneSections.length} sections`,
  );

  let done = 0;
  const answers = await runAllLanes(laneSections, munsEnv(), ctx, {
    lanes: opts.lanes,
    onProgress: (id, ok) => {
      done++;
      log(`  [${done}/${liveTargets.length}] ${id} ${ok ? "✓" : "✗"}`);
    },
  });
  // Merge reused cache answers in so classification treats them identically to
  // freshly-fetched ones (same analyzeItem → assignFlag path, same flag).
  for (const [itemId, c] of cached) {
    answers.set(itemId, { id: itemId, answer: c.answer, ok: true, sources: c.sources });
  }

  // Company-identity gate: MUNS can DRIFT to a different company (especially for an
  // obscure/unlisted name it can't resolve) and return that firm's data — the
  // MetalBook→AFCOM leak. Blank any answer that is about a different company so it
  // never enters the report (the item stays an honest NA) and is never cached.
  // Runs on cached answers too, so a pre-gate cached leak is caught on reuse.
  // MUNS_IDENTITY_GATE=0 disables it.
  if (process.env.MUNS_IDENTITY_GATE !== "0") {
    let dropped = 0;
    for (const [id, a] of answers) {
      if (a.ok && a.answer && mentionsForeignCompany(a.answer, run.company.name)) {
        answers.set(id, { ...a, ok: false, answer: "[Error] MUNS answer was about a different company" });
        dropped++;
      }
    }
    if (dropped) log(`MUNS identity gate: dropped ${dropped} answer(s) about a different company (kept ${run.company.name} only)`);
  }

  // Same run-level context the main engine uses, so a backfilled item is
  // classified identically to a natively-answered one.
  const [scale, noPromoter] = await Promise.all([loadCompanyScale(runId), loadNoPromoter(runId)]);
  const outcome: BackfillOutcome = { targets: targets.length, fetched: 0, filled: 0, byFlag: {} };

  // Classify every fetched answer. This phase costs TWO LLM calls per item
  // (analyzeItem + assignFlag) and used to run strictly one item at a time while
  // printing NOTHING — on the INDIAMART re-run that was ~14 minutes of dead air
  // after the last "[26/26] ✓", which is indistinguishable from a hung step and
  // got the job cancelled with the work half-applied. So: same concurrency the
  // orchestrator uses, and a line per item so the step is visibly alive.
  const classifiable = targets.filter((it) => {
    const a = answers.get(it.id);
    return !!a && a.ok && !!a.answer && !a.answer.startsWith("[Error]");
  });
  outcome.fetched = classifiable.length;
  log(`Classifying ${classifiable.length} MUNS answer(s) …`);

  let classified = 0;
  const limit = pLimit(CLASSIFY_CONCURRENCY);
  await Promise.all(
    classifiable.map((it) =>
      limit(async () => {
        const a = answers.get(it.id)!;
        const step = () => `[${++classified}/${classifiable.length}] ${it.id}`;
        try {
          const engineItem = fromPrismaItem(it);
          const evidence: Evidence = {
            status: "found",
            from: "web", // MUNS is web-search-backed research → existing web guards apply (a RED is softened to NEUTRAL)
            kind: kindOf(engineItem),
            passages: [{ text: a.answer, citation: { docName: "MUNS research" } }],
            citation: { docName: "MUNS research" },
          };
          const analysis = await analyzeItem(engineItem, evidence);
          const flagRes = await assignFlag(engineItem, analysis, { scale, web: true, noPromoter });

          // Only WRITE when we produced a real verdict — never overwrite a blank with a blank.
          if (flagRes.flag === "NOT_AVAILABLE") {
            log(`  ${step()} — still NA (left blank)`);
            return;
          }

          const verdict = buildVerdict(engineItem, analysis, flagRes);
          const evidenceQuote = analysis.table ? serializeTable(analysis.table) : (analysis.evidenceQuote ?? null);
          const providers = ["muns", analysis.providerUsed].filter(Boolean).join("+");
          // Persist the MUNS citation so the report shows a source per line item (the
          // client's ask). The analyzer's own citation (if it kept one) wins; else the
          // first harvested MUNS source URL.
          const sourceUrl = analysis.citation?.sourceUrl ?? a.sources?.[0] ?? null;
          await persist(runId, it.id, {
            status: flagRes.needsReview ? "NEEDS_REVIEW" : "DONE",
            flag: flagRes.flag,
            verdict,
            value: (analysis.value ?? "").slice(0, 200),
            evidenceQuote,
            sourceUrl,
            confidence: CONFIDENCE_SCORE[analysis.confidence],
            isNonNegotiable: it.isNonNegotiable,
            gatePass: flagRes.gatePass ?? null,
            providerUsed: providers || "muns",
          });
          outcome.filled++;
          outcome.byFlag[flagRes.flag] = (outcome.byFlag[flagRes.flag] ?? 0) + 1;
          log(`  ${step()} → ${flagRes.flag}`);
        } catch (e) {
          log(`  ${step()} classify error: ${(e as Error).message}`);
        }
      }),
    ),
  );

  // Persist freshly-fetched answers so the NEXT run for this company reuses them
  // (stable repeat runs). Best-effort: never blocks or fails the backfill.
  const toCache: MunsCacheEntry[] = [];
  for (const it of liveTargets) {
    const a = answers.get(it.id);
    if (!a || !a.ok || !a.answer || a.answer.startsWith("[Error]")) continue;
    const w = dateWindowForItem(it.id, it.sectionCode);
    toCache.push({
      itemId: it.id,
      question: questionText(it.id, it.item),
      answer: a.answer,
      sources: a.sources ?? [],
      fromDate: w.fromDate,
      toDate: w.toDate,
    });
  }
  const stored = await putCachedAnswers(run.companyId, toCache);
  if (stored) log(`MUNS cache: stored ${stored} answer(s) for reuse on the next run`);

  // Refresh the run's stored summary so the tally + gate reflect the backfilled
  // items (analyze-run wrote summaryJson BEFORE this pass, so it's now stale).
  try {
    const fresh = await prisma.itemResult.findMany({ where: { runId }, select: { itemId: true, status: true, flag: true } });
    const summary = summarize(
      items.map((it) => ({ id: it.id, sectionCode: it.sectionCode, isNonNegotiable: it.isNonNegotiable })),
      sections.map((s) => ({ code: s.code, name: s.name })),
      fresh,
    );
    // Finalize the run status too — analyze-run deferred it to PROCESSING so the
    // loading screen waited for this backfill. BUT if a QA self-audit step follows
    // (QA_REVIEW set), keep a complete run in PROCESSING and let qa-review be the
    // finalizer, so the loading screen also waits for the bug-clearing pass.
    const finalStatus = summary.complete
      ? process.env.QA_REVIEW
        ? "PROCESSING"
        : "DONE"
      : "PARTIAL";
    await prisma.analysisRun.update({
      where: { id: runId },
      data: {
        status: finalStatus,
        summaryJson: summary as never,
        itemsDone: summary.itemsDone,
        itemsError: summary.itemsError,
      },
    });
  } catch (e) {
    log(`summary refresh skipped: ${(e as Error).message}`);
  }

  log(`MUNS backfill done: fetched ${outcome.fetched}, filled ${outcome.filled} (${JSON.stringify(outcome.byFlag)})`);
  return outcome;
}

async function persist(
  runId: string,
  itemId: string,
  data: {
    status: string;
    flag: "GREEN" | "RED" | "NEUTRAL" | "NOT_AVAILABLE";
    verdict: string;
    value: string;
    evidenceQuote: string | null;
    sourceUrl: string | null;
    confidence: number;
    isNonNegotiable: boolean;
    gatePass: boolean | null;
    providerUsed: string;
  },
): Promise<void> {
  const payload = {
    status: data.status as never,
    flag: data.flag as never,
    verdict: data.verdict,
    value: data.value,
    evidenceQuote: data.evidenceQuote,
    sourceUrl: data.sourceUrl,
    confidence: data.confidence,
    isNonNegotiable: data.isNonNegotiable,
    gatePass: data.gatePass,
    providerUsed: data.providerUsed,
    processedAt: new Date(),
  };
  await prisma.itemResult.upsert({
    where: { runId_itemId: { runId, itemId } },
    create: { runId, itemId, attempts: 1, ...payload },
    update: { ...payload, attempts: { increment: 1 } },
  });
}
