"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { RunProgressPanel, useAnalyzeRun, type StatusResponse } from "@/app/components/AnalyzeRun";

/**
 * What a company that has NOTHING to show yet renders instead of a report.
 *
 * Opening a queued/running company used to serve the normal report shell with
 * every one of its ~100 rows blank, which reads as "the analysis found nothing"
 * rather than "the analysis hasn't run yet". These two screens say which it is:
 *
 *   <RunProgress>  — a worker is on it: live bar, phases and the documents it has
 *                    gathered so far, then the report opens by itself.
 *   <RunNotReady>  — nothing is running (the run never started, or its job died):
 *                    say so plainly and offer to start it.
 */

/** Cadence while a worker is actively moving the run along. */
const POLL_MS = 2500;
/** Gentler cadence while a run is PAUSED (the hourly resume job finishes it). */
const PARTIAL_POLL_MS = 20_000;

export function RunProgress({
  slug,
  runId,
  company,
  ticker,
  startedAt,
  initial,
}: {
  /** What the status API is addressed by — the ticker, or the runId for unlisted. */
  slug: string;
  runId: string;
  company: string;
  ticker: string | null;
  /** Epoch ms the run was created — the elapsed timer counts from the real start. */
  startedAt: number;
  initial: StatusResponse;
}) {
  const router = useRouter();
  const [progress, setProgress] = useState<StatusResponse>(initial);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const schedule = (ms: number) => {
      if (!cancelled) timer.current = setTimeout(tick, ms);
    };
    const tick = async () => {
      let next = POLL_MS;
      try {
        const res = await fetch(
          `/api/analyze/${encodeURIComponent(slug)}/status?runId=${encodeURIComponent(runId)}`,
          { cache: "no-store" },
        );
        if (res.ok && !cancelled) {
          const data: StatusResponse = await res.json();
          setProgress(data);
          // DONE → the page now has a real report to serve; re-render into it.
          // Guarded so a server render that still disagrees can't refresh-loop.
          if (data.ready) {
            if (!openedRef.current) {
              openedRef.current = true;
              router.refresh();
            }
            return; // stop polling — the report is opening
          }
          // A dead/abandoned run won't recover on its own → stop and let the
          // render below switch to the retry screen.
          if (data.phase === "error" || data.phase === "stalled") return;
          // A PAUSED run IS still going to finish — the hourly resume job owns it —
          // so keep checking, just gently, until it flips to DONE and opens itself.
          next = data.phase === "partial" ? PARTIAL_POLL_MS : POLL_MS;
        }
      } catch {
        /* transient — keep polling */
      }
      schedule(next);
    };
    tick();
    return () => {
      cancelled = true;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [slug, runId, router]);

  const failed = progress.phase === "error" || progress.phase === "stalled";
  if (failed) return <RunNotReady company={company} ticker={ticker} runId={runId} reason={progress.stage} />;

  return (
    <Shell company={company} ticker={ticker}>
      <RunProgressPanel title={company} startedAt={startedAt} progress={progress} />
      <p className="mt-4 rounded-lg bg-[#f7f9fc] px-3 py-2 text-center text-[12px] leading-relaxed text-[#525f78]">
        This page opens the report by itself when the analysis is done — you can leave the tab open.
      </p>
    </Shell>
  );
}

/**
 * Nothing is running and there is nothing to read: the run was abandoned before
 * it produced results (its CI job died), or it finished empty. Offer the one
 * thing that helps — running it again.
 */
export function RunNotReady({
  company,
  ticker,
  runId,
  reason,
}: {
  company: string;
  ticker: string | null;
  runId: string;
  reason?: string;
}) {
  const { launch, reanalyseRun, busy, error, overlay } = useAnalyzeRun();
  const retry = () => (ticker ? launch(ticker, { force: true }) : reanalyseRun(runId, { label: company }));

  return (
    <Shell company={company} ticker={ticker}>
      {overlay}
      <div className="text-center">
        <div className="text-4xl">⚠️</div>
        <h2 className="mt-3 text-lg font-semibold text-slate-800">This analysis didn’t finish</h2>
        <p className="mx-auto mt-1.5 max-w-sm text-sm leading-relaxed text-slate-500">
          {reason ?? "The run stopped before it produced any results"} — so there is no report to show yet. Running it
          again picks up from whatever was already gathered.
        </p>
        {error && <p className="mt-3 text-sm font-medium text-rose-600">{error}</p>}
        <button
          type="button"
          onClick={retry}
          disabled={busy}
          className="mt-5 inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-700 disabled:opacity-50"
        >
          {busy ? "Starting…" : "↻ Run the analysis again"}
        </button>
      </div>
    </Shell>
  );
}

/** Shared frame: back link + the company it is about, so the page has context. */
function Shell({ company, ticker, children }: { company: string; ticker: string | null; children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-2xl px-6 py-10">
      <Link href="/" className="text-sm font-medium text-slate-400 transition hover:text-slate-700">
        ← All reports
      </Link>
      <div className="mt-3 flex items-center gap-2">
        {ticker && (
          <span className="rounded-md bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] font-bold tracking-wide text-white">
            {ticker}
          </span>
        )}
        <h1 className="truncate text-2xl font-bold tracking-tight text-slate-900">{company}</h1>
      </div>
      <div className="rise mt-5 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">{children}</div>
    </div>
  );
}
