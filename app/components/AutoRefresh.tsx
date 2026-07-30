"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * Re-fetch this server-rendered page on an interval.
 *
 * The dashboard is rendered per request, so a company being analysed in the
 * background never updates on its own — the reader is left staring at a stale
 * "Queued" card wondering whether anything is happening. Mounted ONLY while a
 * run is actually in progress, so a settled dashboard makes no requests.
 */
export default function AutoRefresh({ seconds = 20 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), Math.max(5, seconds) * 1000);
    return () => clearInterval(id);
  }, [router, seconds]);
  return null;
}
