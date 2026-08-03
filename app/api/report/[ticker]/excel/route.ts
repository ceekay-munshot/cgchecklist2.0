import { connection } from "next/server";
import { loadReport, reportReadiness } from "@/lib/report";
import { buildExcelReport, reportFilename } from "@/lib/export/excel";

// Generates the .xlsx on demand from the latest run for this ticker (or runId).
export async function GET(req: Request, ctx: { params: Promise<{ ticker: string }> }) {
  await connection();
  const { ticker } = await ctx.params;
  const report = await loadReport(decodeURIComponent(ticker));
  if (!report) {
    return new Response("No analysed run found for this company.", { status: 404 });
  }

  // The export is the artefact that actually leaves the building — a spreadsheet
  // has no "still running" banner, so once it is emailed there is nothing left to
  // signal that half its rows were work-in-progress. Blocked at the ROUTE (not
  // just the button) so a bookmarked/shared export URL can't slip past it.
  // `?draft=1` is the deliberate internal override, matching the report page.
  const readiness = reportReadiness(report.status);
  if (readiness !== "ready" && new URL(req.url).searchParams.get("draft") !== "1") {
    const detail =
      readiness === "failed"
        ? "This run ended in an error — there is nothing to export."
        : `This run is still ${report.status.toLowerCase()} (${report.answered} of ${report.total} items answered). ` +
          "The export unlocks automatically when it finishes.";
    return new Response(detail, { status: 409, headers: { "Cache-Control": "no-store" } });
  }
  const buf = await buildExcelReport(report);
  return new Response(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${reportFilename(report)}"`,
      "Cache-Control": "no-store",
    },
  });
}
