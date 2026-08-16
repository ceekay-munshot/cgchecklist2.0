import { describe, it, expect } from "vitest";
import {
  isStale,
  daysSince,
  computeProgress,
  isInFlight,
  isStalled,
  STALE_AFTER_DAYS,
  STALLED_AFTER_MINUTES,
  IN_FLIGHT_STATUSES,
  CHECKLIST_TOTAL,
} from "@/lib/analyze/progress";

const NOW = new Date("2026-06-30T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

describe("isStale", () => {
  it("treats a missing/invalid date as stale", () => {
    expect(isStale(null, NOW)).toBe(true);
    expect(isStale(undefined, NOW)).toBe(true);
    expect(isStale("not-a-date", NOW)).toBe(true);
  });

  it("fresh just inside the window, stale just outside", () => {
    expect(isStale(daysAgo(STALE_AFTER_DAYS - 1), NOW)).toBe(false);
    expect(isStale(daysAgo(STALE_AFTER_DAYS + 1), NOW)).toBe(true);
  });

  it("accepts ISO strings and Date objects alike", () => {
    expect(isStale(daysAgo(10).toISOString(), NOW)).toBe(false);
    expect(isStale(daysAgo(120).toISOString(), NOW)).toBe(true);
  });
});

describe("daysSince", () => {
  it("counts whole days, floors to 0 for missing", () => {
    expect(daysSince(daysAgo(3), NOW)).toBe(3);
    expect(daysSince(null, NOW)).toBe(0);
  });
});

describe("computeProgress", () => {
  it("ramps harvest → processing → done monotonically", () => {
    const q = computeProgress("QUEUED", 0, 106);
    const h = computeProgress("HARVESTING", 0, 106);
    const mid = computeProgress("PROCESSING", 53, 106);
    const d = computeProgress("DONE", 106, 106);
    expect(q.percent).toBeLessThan(h.percent);
    expect(h.percent).toBeLessThan(mid.percent);
    expect(mid.percent).toBeLessThan(d.percent);
    expect(d.percent).toBe(100);
  });

  it("processing stays within 15..99 and never falsely completes", () => {
    const almost = computeProgress("PROCESSING", 106, 106);
    expect(almost.percent).toBeLessThanOrEqual(99);
    expect(almost.ready).toBe(false);
    const start = computeProgress("PROCESSING", 0, 106);
    expect(start.percent).toBeGreaterThanOrEqual(15);
  });

  it("keeps moving during the research phase — a rising answered count lifts the bar even when every item is already committed", () => {
    const base = computeProgress("PROCESSING", 106, 106, 70); // base pass done, 70 real answers
    const later = computeProgress("PROCESSING", 106, 106, 95); // research filled more blanks
    const filled = computeProgress("PROCESSING", 106, 106, 106);
    expect(base.percent).toBeLessThan(later.percent);
    expect(later.percent).toBeLessThan(filled.percent);
    expect(base.stage.toLowerCase()).toContain("research");
  });

  it("falls back to the full checklist when total is unknown", () => {
    const p = computeProgress("PROCESSING", CHECKLIST_TOTAL / 2, 0);
    expect(p.percent).toBeGreaterThan(15);
    expect(p.percent).toBeLessThan(99);
  });

  it("only DONE is ready — a paused (PARTIAL) run is never shown as a report", () => {
    // The report opens ONLY on DONE. PARTIAL is incomplete: it must not be `ready`
    // (that used to leak a half-filled report to the client mid-run), but it stays
    // `done` so the launcher modal stops its tight poll while resume finishes it.
    expect(computeProgress("DONE", 106, 106)).toMatchObject({ ready: true, done: true });
    expect(computeProgress("PARTIAL", 0, 106)).toMatchObject({ ready: false, done: true });
    expect(computeProgress("PARTIAL", 40, 106)).toMatchObject({ ready: false, done: true });
    expect(computeProgress("PROCESSING", 40, 106)).toMatchObject({ ready: false, done: false });
    expect(computeProgress("ERROR", 0, 106)).toMatchObject({ ready: false, done: true });
  });
});

describe("isStalled — a run whose worker is gone", () => {
  const minsAgo = (n: number) => new Date(NOW.getTime() - n * 60_000);

  it("is not stalled while the worker's job could still be running", () => {
    expect(isStalled("QUEUED", minsAgo(2), NOW)).toBe(false);
    expect(isStalled("PROCESSING", minsAgo(STALLED_AFTER_MINUTES - 1), NOW)).toBe(false);
  });

  it("is stalled once no job can still be alive", () => {
    // The MPS Limited case: the CI job failed at the DB-seed step, so the run it
    // was dispatched for sat at QUEUED with nothing ever touching it again.
    expect(isStalled("QUEUED", minsAgo(STALLED_AFTER_MINUTES + 1), NOW)).toBe(true);
    expect(isStalled("HARVESTING", minsAgo(600), NOW)).toBe(true);
  });

  it("treats a missing/invalid activity stamp as stalled", () => {
    expect(isStalled("QUEUED", null, NOW)).toBe(true);
    expect(isStalled("PROCESSING", "not-a-date", NOW)).toBe(true);
  });

  it("never calls a terminal or deliberately-paused run stalled", () => {
    // PARTIAL waits for tomorrow's free-tier quota by design; the resume job owns it.
    expect(isStalled("PARTIAL", minsAgo(6000), NOW)).toBe(false);
    expect(isStalled("DONE", minsAgo(6000), NOW)).toBe(false);
    expect(isStalled("ERROR", minsAgo(6000), NOW)).toBe(false);
  });

  it("isInFlight covers exactly the statuses a worker moves", () => {
    for (const s of IN_FLIGHT_STATUSES) expect(isInFlight(s)).toBe(true);
    for (const s of ["DONE", "PARTIAL", "ERROR"]) expect(isInFlight(s)).toBe(false);
  });
});

describe("computeProgress — stalled runs", () => {
  it("reports a stalled run as terminal so the poller stops waiting", () => {
    const p = computeProgress("QUEUED", 0, 106, 0, { stalled: true });
    expect(p.phase).toBe("stalled");
    expect(p.done).toBe(true);
    expect(p.ready).toBe(false); // nothing committed → nothing to open
    expect(p.stage).toMatch(/stopped/i);
  });

  it("a stalled run that did commit work is still viewable", () => {
    const p = computeProgress("PROCESSING", 60, 106, 55, { stalled: true });
    expect(p.phase).toBe("stalled");
    expect(p.ready).toBe(true);
    expect(p.done).toBe(true);
  });

  it("ignores the stalled hint for statuses no worker owns", () => {
    expect(computeProgress("PARTIAL", 40, 106, 40, { stalled: true }).phase).toBe("partial");
    expect(computeProgress("DONE", 106, 106, 106, { stalled: true }).phase).toBe("done");
  });
});
