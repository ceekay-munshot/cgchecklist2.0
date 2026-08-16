/**
 * FINAL self-audit stage. After harvest + analysis + MUNS backfill have filled
 * every item, this re-reads the completed run and auto-corrects clear report bugs
 * — contradictory flags, impossible numbers, lakh/crore unit slips, reds fired on
 * normal/statutory facts (see lib/engine/review.ts) — then finalizes the run to
 * DONE. It is the LAST step before the dashboard opens the report, so the report
 * is already bug-cleared. Never fails the job.
 *
 *   npm run qa-review -- <TICKER|runId>
 */
import { prisma } from "@/lib/db";
import { reviewRun } from "@/lib/engine/review";

/**
 * A run may only be declared DONE once a real pass has been committed. Below
 * this, the analysis clearly didn't complete (the base pass commits EVERY item,
 * even as a blank), so the run stays PARTIAL for the resume job rather than
 * surfacing as a finished — but empty — report.
 */
const MIN_COMMITTED_FOR_DONE = 20;

async function resolveRunId(arg: string): Promise<string | null> {
  const byId = await prisma.analysisRun.findUnique({ where: { id: arg } });
  if (byId) return byId.id;
  const company = await prisma.company.findFirst({
    where: { ticker: arg.toUpperCase() },
    orderBy: { createdAt: "desc" },
  });
  if (!company) return null;
  const run = await prisma.analysisRun.findFirst({ where: { companyId: company.id }, orderBy: { createdAt: "desc" } });
  return run?.id ?? null;
}

async function main() {
  const arg = process.argv.slice(2).find((a) => a && !a.startsWith("--"));
  if (!arg) {
    console.error("Usage: npm run qa-review -- <TICKER|runId>");
    return;
  }
  const runId = await resolveRunId(arg);
  if (!runId) {
    console.error(`No run found for "${arg}".`);
    return;
  }

  console.log(`QA self-audit for run ${runId} …`);
  try {
    const qa = await reviewRun(runId);
    if (qa.skipped) console.log(`QA note: ${qa.skipped}`);
    console.log(`QA reviewed ${qa.reviewed} item(s); corrected ${qa.corrections.length}.`);
    for (const c of qa.corrections) console.log(`  ${c.id}: ${c.from} → ${c.to}  (${c.issue})`);
  } catch (e) {
    console.error("QA review error (non-fatal):", (e as Error).message);
  } finally {
    // Last stage: lift the run out of the deferred PROCESSING state (set by
    // analyze-run + muns-backfill precisely so this audit could run first) so the
    // loading screen opens the now bug-cleared report. Leave PARTIAL runs alone —
    // the resume cron owns those.
    const run = await prisma.analysisRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (run?.status === "PROCESSING") {
      // ...but only when there is actually a report to open. This step runs with
      // `if: always()`, so it also fires when the analysis died part-way; marking
      // an empty/barely-started run DONE would publish a blank report to the
      // dashboard as if it were finished. PARTIAL is the honest status there, and
      // the hourly resume job then drives it to completion.
      const committed = await prisma.itemResult.count({
        where: { runId, status: { in: ["DONE", "NEEDS_REVIEW"] } },
      });
      const status = committed >= MIN_COMMITTED_FOR_DONE ? "DONE" : "PARTIAL";
      await prisma.analysisRun.update({ where: { id: runId }, data: { status } }).catch(() => {});
      console.log(
        status === "DONE"
          ? "Run finalized: DONE."
          : `Run left PARTIAL: only ${committed} item(s) committed — the analysis did not finish; the resume job will continue it.`,
      );
    }
  }
}

main()
  .catch((e) => console.error("qa-review error:", e))
  .finally(() => prisma.$disconnect().catch(() => {}));
