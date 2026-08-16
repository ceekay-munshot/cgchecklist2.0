import Link from "next/link";
import { connection } from "next/server";
import { listCompanyCards, type CompanyCard } from "@/lib/report";
import { computeProgress, CHECKLIST_TOTAL } from "@/lib/analyze/progress";
import SearchLauncher from "@/app/components/SearchLauncher";
import AutoRefresh from "@/app/components/AutoRefresh";

/** Coverage below which a finished report is worth marking as thin. */
const THIN_COVERAGE = { listed: 85, unlisted: 20 };

export default async function Home() {
  await connection();
  let running: CompanyCard[] = [];
  let listed: CompanyCard[] = [];
  let unlisted: CompanyCard[] = [];
  let dbError = false;
  try {
    // `listCompanyCards` already decides what belongs here: each card shows the
    // company's latest FINISHED run, and a run is reported as `live` only while a
    // worker is genuinely on it. A company whose only run was abandoned (its CI
    // job died before writing anything) is not returned at all — it used to sit
    // here forever as a "running" card that opened an empty report.
    const all = await listCompanyCards();
    // A company being (re-)analysed does NOT vanish: it keeps its finished card
    // below (with a live badge) and only appears here while it has no report yet.
    // PARTIAL belongs here too — paused mid-run waiting on quota, resume job owns it.
    running = all.filter((c) => c.status !== "DONE");
    const done = all.filter((c) => c.status === "DONE");
    // Finished reports are LISTED, not filtered out. A coverage bar used to hide
    // any company under ~85 answered items, which quietly deleted small-cap
    // reports the analyst had explicitly asked for. Thin coverage is now shown
    // and labelled — the reader can judge it.
    listed = done.filter((c) => c.ticker);
    unlisted = done.filter((c) => !c.ticker);
  } catch {
    dbError = true;
  }
  // Poll only while something is actually moving.
  const anyLive = [...running, ...listed, ...unlisted].some((c) => c.live);

  return (
    <div className="mx-auto max-w-6xl px-6 py-10">
      {/* Hero — relative z-20 so the search dropdown floats above the cards below */}
      <section className="rise relative z-20">
        <span className="inline-flex items-center gap-2 rounded-full bg-white/70 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-indigo-600 ring-1 ring-indigo-100">
          <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" /> Corporate Governance Intelligence
        </span>
        <h1 className="mt-4 max-w-3xl bg-gradient-to-br from-slate-900 to-slate-600 bg-clip-text text-4xl font-bold tracking-tight text-transparent sm:text-5xl">
          Governance reports for Indian listed companies
        </h1>
        <p className="mt-4 max-w-2xl text-lg leading-relaxed text-slate-600">
          ~100 checklist items per company, each a clear{" "}
          <span className="font-semibold text-emerald-600">green</span> /{" "}
          <span className="font-semibold text-rose-600">red</span> /{" "}
          <span className="font-semibold text-amber-600">neutral</span> flag with a verdict, evidence and source.{" "}
          <span className="text-slate-400">No numeric scoring.</span>
        </p>
        <SearchLauncher />
        <p className="mt-3 text-sm text-slate-500">
          Private / unlisted company?{" "}
          <Link href="/unlisted/new" className="font-semibold text-indigo-600 transition hover:text-indigo-700">
            Upload its documents →
          </Link>
        </p>
      </section>

      {anyLive && <AutoRefresh />}

      {/* In progress — a run the analyst just started is visible while it works */}
      {running.length > 0 && (
        <section className="mt-10">
          <div className="mb-3 flex items-end justify-between">
            <h2 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-indigo-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-indigo-500" />
              </span>
              In progress <span className="text-slate-300">· {running.length}</span>
            </h2>
            <span className="text-[11px] text-slate-400">refreshes automatically</span>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {running.map((c) => (
              <RunningTile key={c.runId} c={c} />
            ))}
          </div>
        </section>
      )}

      {/* Listed companies */}
      <section className="mt-10">
        <div className="mb-3 flex items-end justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Analysed companies {listed.length > 0 && <span className="text-slate-300">· {listed.length}</span>}
          </h2>
        </div>

        {dbError ? (
          <EmptyPanel emoji="🔌" title="Database unavailable" body="Couldn't reach the database. Check the Cloudflare D1 connection (CLOUDFLARE_API_TOKEN), then refresh." />
        ) : listed.length === 0 ? (
          <EmptyPanel
            emoji="🌱"
            title="No reports yet"
            body="Search any company above to run its first analysis — it’ll appear here once complete."
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {listed.map((c) => (
              <CompanyTile key={c.runId} c={c} />
            ))}
          </div>
        )}
      </section>

      {/* Unlisted companies (uploaded documents) */}
      <section className="mt-10">
        <div className="mb-3 flex items-end justify-between gap-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Unlisted companies {unlisted.length > 0 && <span className="text-slate-300">· {unlisted.length}</span>}
          </h2>
          <Link href="/unlisted/new" className="text-xs font-semibold text-indigo-600 transition hover:text-indigo-700">
            + Analyse an unlisted company
          </Link>
        </div>

        {unlisted.length === 0 ? (
          <EmptyPanel
            emoji="📄"
            title="No unlisted companies yet"
            body="Upload a private company’s annual report or financial statements to analyse it on the same checklist."
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {unlisted.map((c) => (
              <CompanyTile key={c.runId} c={c} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function EmptyPanel({ emoji, title, body }: { emoji: string; title: string; body: string }) {
  return (
    <div className="rise grid place-items-center rounded-3xl border border-dashed border-slate-300 bg-white/50 px-6 py-16 text-center">
      <div className="text-4xl">{emoji}</div>
      <h3 className="mt-3 text-lg font-semibold text-slate-800">{title}</h3>
      <p className="mt-1 max-w-md text-sm text-slate-500">{body}</p>
    </div>
  );
}

/**
 * A company currently being analysed. Clickable — `loadReport` serves a run at
 * any status, so an analyst can watch results land item by item rather than
 * being locked out until the whole batch finishes.
 */
function RunningTile({ c }: { c: CompanyCard }) {
  const slug = encodeURIComponent(c.ticker ?? c.runId);
  const live = c.live;
  const p = computeProgress(
    live?.status ?? c.status,
    live?.doneItems ?? c.total,
    live?.total ?? CHECKLIST_TOTAL,
    live?.answered ?? c.answered,
  );
  const paused = (live?.status ?? c.status) === "PARTIAL";
  return (
    <Link
      href={`/report/${slug}`}
      className="rise group flex flex-col gap-2.5 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3.5 shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-300 hover:shadow-lg"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded-md bg-indigo-600 px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wide text-white">
            {c.ticker ?? "—"}
          </span>
          <h3 className="truncate text-sm font-semibold tracking-tight text-slate-800">{c.company}</h3>
        </div>
        <span
          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide ring-1 ${
            paused ? "bg-amber-50 text-amber-600 ring-amber-200" : "bg-indigo-50 text-indigo-600 ring-indigo-200"
          }`}
        >
          {paused ? "paused" : "running"}
        </span>
      </div>

      <div className="h-1.5 w-full overflow-hidden rounded-full bg-indigo-100">
        <span style={{ width: `${p.percent}%` }} className="block h-full bg-indigo-500 transition-all" />
      </div>

      <p className="line-clamp-2 text-[11px] leading-snug text-slate-500">
        {p.emoji} {p.stage}
      </p>

      <div className="flex items-center justify-between border-t border-indigo-100 pt-2 text-[10.5px] text-slate-400">
        <span>{p.percent}%</span>
        <span className="tabular-nums">
          {live?.answered ?? c.answered}/{live?.total ?? CHECKLIST_TOTAL} answered
        </span>
      </div>
    </Link>
  );
}

function CompanyTile({ c }: { c: CompanyCard }) {
  const slug = encodeURIComponent(c.ticker ?? c.runId);
  // Thin coverage is SHOWN and labelled rather than hidden — a report the
  // analyst asked for should never silently disappear from the dashboard.
  const thin = c.answered <= (c.ticker ? THIN_COVERAGE.listed : THIN_COVERAGE.unlisted);
  const total = Math.max(1, c.green + c.neutral + c.na + c.reds);
  const seg = (n: number) => `${(n / total) * 100}%`;
  return (
    <Link
      href={`/report/${slug}`}
      className="rise group flex flex-col gap-2.5 rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm transition hover:-translate-y-0.5 hover:border-indigo-200 hover:shadow-lg"
    >
      {/* title row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 rounded-md bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wide text-white">
            {c.ticker ?? "—"}
          </span>
          <h3 className="truncate text-sm font-semibold tracking-tight text-slate-800">{c.company}</h3>
        </div>
        {/* A re-analysis is running: the finished report below stays readable
            while it works, so the card is informative rather than replaced. */}
        {c.live ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-indigo-50 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-indigo-600 ring-1 ring-indigo-200">
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-indigo-400 opacity-75" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-indigo-500" />
            </span>
            updating
          </span>
        ) : (
          <GateBadge gatePass={c.gatePass} />
        )}
      </div>

      {/* distribution bar */}
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
        <span style={{ width: seg(c.green) }} className="bg-emerald-400" />
        <span style={{ width: seg(c.neutral) }} className="bg-amber-300" />
        <span style={{ width: seg(c.reds) }} className="bg-rose-400" />
        <span style={{ width: seg(c.na) }} className="bg-slate-200" />
      </div>

      {/* compact stats */}
      <div className="flex items-center gap-2.5 text-xs font-semibold tabular-nums">
        <Dot className="bg-emerald-500" n={c.green} />
        <Dot className="bg-rose-500" n={c.reds} />
        <Dot className="bg-amber-400" n={c.neutral} />
        <Dot className="bg-slate-300" n={c.na} />
      </div>

      {/* footer: last-run date + answered count */}
      <div className="flex items-center justify-between border-t border-slate-100 pt-2 text-[10.5px] text-slate-400">
        <span title={new Date(c.updatedAt).toLocaleString()}>Updated {timeAgo(c.updatedAt)}</span>
        <span className="flex items-center gap-1.5">
          {thin && (
            <span
              title="Fewer items than usual could be answered — read this report with that in mind."
              className="rounded bg-amber-50 px-1 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-600 ring-1 ring-amber-200"
            >
              thin
            </span>
          )}
          <span className="tabular-nums">{c.answered}/{c.total}</span>
        </span>
      </div>
    </Link>
  );
}

/** Compact "x ago" for the card's last-run stamp. */
function timeAgo(iso: string): string {
  const secs = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  const d = Math.floor(secs / 86400);
  if (d >= 1) return d === 1 ? "1 day ago" : `${d} days ago`;
  const h = Math.floor(secs / 3600);
  if (h >= 1) return h === 1 ? "1 hour ago" : `${h} hours ago`;
  const m = Math.floor(secs / 60);
  if (m >= 1) return m === 1 ? "1 min ago" : `${m} min ago`;
  return "just now";
}

function Dot({ n, className }: { n: number; className: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-slate-600">
      <span className={`h-2 w-2 rounded-full ${className}`} />
      {n}
    </span>
  );
}

function GateBadge({ gatePass }: { gatePass: boolean | null }) {
  if (gatePass === null) return null;
  return gatePass ? (
    <span className="shrink-0 rounded-full bg-emerald-50 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-emerald-600 ring-1 ring-emerald-200">
      ✓ Gate
    </span>
  ) : (
    <span className="shrink-0 rounded-full bg-rose-50 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-rose-600 ring-1 ring-rose-200">
      ✕ Gate
    </span>
  );
}
