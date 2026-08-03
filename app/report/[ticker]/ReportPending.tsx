import Link from "next/link";
import AutoRefresh from "@/app/components/AutoRefresh";
import type { CompanyReport } from "@/lib/report";

/**
 * Shown INSTEAD of the report while a run is unfinished.
 *
 * A half-built report is indistinguishable from a finished one at a glance —
 * same KPI strip, same coloured bar, same Export button — so anyone sent the
 * link mid-run reads work-in-progress as findings (the unanswered items look
 * like "no data" rather than "not done yet"). The page therefore refuses to
 * render the report at all until the run is DONE.
 *
 * It also refreshes ITSELF: the moment the run finishes, this screen is
 * replaced by the real report with no action from the reader. Nobody should
 * ever have to be told to hard-refresh a page you sent them.
 */
const STAGE: Record<string, { title: string; detail: string }> = {
  QUEUED: {
    title: "Queued",
    detail: "Waiting for a runner to pick this company up.",
  },
  HARVESTING: {
    title: "Collecting documents",
    detail: "Pulling the Screener page, annual reports, concalls and filings.",
  },
  HARVESTED: {
    title: "Documents collected",
    detail: "Every source is in. Analysis starts next.",
  },
  PROCESSING: {
    title: "Analysing",
    detail:
      "Working through the checklist, then filling any gaps and running the final self-audit. Items still being worked on are not shown.",
  },
  PARTIAL: {
    title: "Paused — waiting on quota",
    detail:
      "The daily model limit was reached. The run resumes automatically and picks up exactly where it stopped.",
  },
};

export function ReportPending({ report, draftHref }: { report: CompanyReport; draftHref: string }) {
  const stage = STAGE[report.status] ?? {
    title: "Working",
    detail: "This run is still being processed.",
  };
  const pct = report.total > 0 ? Math.round((report.answered / report.total) * 100) : 0;

  return (
    <div className="mx-auto max-w-3xl px-6 py-8">
      {/* Only mounted here — a finished report makes no polling requests. */}
      <AutoRefresh seconds={20} />

      <Link href="/" className="text-sm font-medium text-slate-400 transition hover:text-slate-700">
        ← All reports
      </Link>

      <div className="rise mt-3 overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm">
        <div className="bg-gradient-to-br from-slate-700 via-slate-800 to-slate-900 px-7 py-7 text-white">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-3xl font-bold tracking-tight">{report.company}</h1>
            {report.ticker && (
              <span className="rounded-lg bg-white/20 px-2 py-0.5 text-sm font-bold tracking-wide backdrop-blur">
                {report.ticker}
              </span>
            )}
          </div>
          <p className="mt-1.5 text-sm text-white/70">
            {[report.exchange, report.sector].filter(Boolean).join("  ·  ")}
          </p>
        </div>

        <div className="px-7 py-8">
          <div className="flex items-center gap-3">
            <span
              className="inline-block h-2.5 w-2.5 animate-pulse rounded-full bg-amber-400"
              aria-hidden
            />
            <h2 className="text-lg font-semibold text-slate-800">{stage.title}</h2>
          </div>
          <p className="mt-2 text-sm leading-relaxed text-slate-500">{stage.detail}</p>

          <div className="mt-6">
            <div className="flex items-baseline justify-between text-sm">
              <span className="font-medium text-slate-600">Progress</span>
              <span className="tabular-nums text-slate-500">
                {report.answered} of {report.total} items answered
              </span>
            </div>
            <div className="mt-2 h-3 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full rounded-full bg-gradient-to-r from-indigo-500 to-violet-500 transition-all duration-700"
                style={{ width: `${Math.max(2, pct)}%` }}
              />
            </div>
          </div>

          <p className="mt-6 rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-500">
            The full report — including the Excel export — unlocks by itself as soon as this
            finishes. <strong className="font-semibold text-slate-700">This page updates on its
            own</strong>; there is no need to refresh it.
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Link
              href="/"
              className="rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-700"
            >
              ← Back to reports
            </Link>
            {/* Internal escape hatch: the team can inspect an in-flight run
                item by item. Deliberately an opt-in URL, never the link you
                would hand to someone else. */}
            <Link
              href={draftHref}
              prefetch={false}
              className="text-sm font-medium text-slate-400 underline-offset-4 transition hover:text-slate-600 hover:underline"
            >
              View unfinished draft (internal)
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
