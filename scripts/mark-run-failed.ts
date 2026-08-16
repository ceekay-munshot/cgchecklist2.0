/**
 * Close the books on a run whose worker died.
 *
 *   npm run mark-run-failed -- <TICKER|runId>
 *
 * The analyze-company job can fail BEFORE it ever touches the run — a flaky D1
 * seed, a cancelled runner, an expired secret. Every later step is then skipped,
 * so the run row keeps the status the web app gave it (QUEUED) forever: nothing
 * re-dispatches it (the hourly resume job only picks up runs that already have
 * harvested data), the dashboard shows it as perpetually "running", and opening
 * it serves a report with nothing in it.
 *
 * This is the workflow's `if: failure()` counterpart to qa-review's `always()`
 * finalisation. It leaves the run in an HONEST terminal state:
 *   - some items already committed → PARTIAL, so the hourly resume job finishes it
 *   - nothing committed at all     → ERROR, so the dashboard drops it and the
 *                                    analyst can simply search the company again
 * Runs that are already DONE/PARTIAL/ERROR are left exactly as they are.
 * Never throws: it must not turn a failing job into a confusing double failure.
 */
import { prisma } from "@/lib/db";
import { IN_FLIGHT_STATUSES } from "@/lib/analyze/progress";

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
    console.error("Usage: npm run mark-run-failed -- <TICKER|runId>");
    return;
  }

  const runId = await resolveRunId(arg);
  if (!runId) {
    console.log(`mark-run-failed: no run found for "${arg}" — nothing to close.`);
    return;
  }

  const run = await prisma.analysisRun.findUnique({ where: { id: runId }, select: { status: true } });
  if (!run) return;
  if (!(IN_FLIGHT_STATUSES as readonly string[]).includes(run.status)) {
    console.log(`mark-run-failed: run ${runId} is ${run.status} — already terminal, left alone.`);
    return;
  }

  const committed = await prisma.itemResult.count({
    where: { runId, status: { in: ["DONE", "NEEDS_REVIEW"] } },
  });
  const status = committed > 0 ? "PARTIAL" : "ERROR";
  await prisma.analysisRun.update({ where: { id: runId }, data: { status } });
  console.log(
    committed > 0
      ? `mark-run-failed: run ${runId} → PARTIAL (${committed} item(s) committed; the hourly resume job will finish it).`
      : `mark-run-failed: run ${runId} → ERROR (nothing was committed — the job died before it started work).`,
  );
}

main()
  // Never fail the (already failing) job because of this bookkeeping step.
  .catch((e) => console.error("mark-run-failed error (non-fatal):", (e as Error).message))
  .finally(() => prisma.$disconnect().catch(() => {}));
