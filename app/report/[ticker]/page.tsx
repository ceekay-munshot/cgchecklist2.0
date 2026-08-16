import Link from "next/link";
import { connection } from "next/server";
import { loadReport, type CompanyReport } from "@/lib/report";
import { computeProgress } from "@/lib/analyze/progress";
import { ReportView } from "./ReportView";
import { RunNotReady, RunProgress } from "./RunProgress";

export default async function ReportPage({ params }: { params: Promise<{ ticker: string }> }) {
  await connection();
  const { ticker } = await params;
  const slug = decodeURIComponent(ticker);
  let report: CompanyReport | null = null;
  let dbError = false;
  try {
    report = await loadReport(slug);
  } catch {
    dbError = true;
  }

  if (!report) {
    return (
      <div className="mx-auto grid max-w-2xl place-items-center px-6 py-24 text-center">
        <div className="text-5xl">{dbError ? "🔌" : "🔍"}</div>
        <h1 className="mt-4 text-2xl font-semibold text-slate-800">
          {dbError ? "Database unavailable" : "No report found"}
        </h1>
        <p className="mt-2 text-slate-500">
          {dbError
            ? "Couldn't reach the database — check the Cloudflare D1 connection (CLOUDFLARE_API_TOKEN)."
            : `No analysed run exists for “${slug}” yet.`}
        </p>
        <Link
          href="/"
          className="mt-6 rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-700"
        >
          ← Back to reports
        </Link>
      </div>
    );
  }

  // The run has committed nothing yet, so the report shell would render ~100
  // blank rows — indistinguishable from "we analysed it and found nothing".
  // Show what is actually true instead: live progress while a worker is on it,
  // or a plain "this didn't finish" with a retry when nothing is running.
  if (report.committed === 0) {
    const live = report.live;
    if (!live) {
      return <RunNotReady company={report.company} ticker={report.ticker} runId={report.runId} />;
    }
    const initial = computeProgress(live.status, live.doneItems, live.total, live.answered);
    return (
      <RunProgress
        slug={slug}
        runId={live.runId}
        company={report.company}
        ticker={report.ticker}
        startedAt={Date.parse(report.createdAt)}
        initial={{ ...initial, documents: [] }}
      />
    );
  }

  return <ReportView report={report} />;
}
