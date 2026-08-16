// Idempotent seed: upserts the 16 sections + 106 items from data/checklist.json.
// Run with `npm run db:seed` (or automatically via `prisma migrate reset`).
// Runnable directly: `node prisma/seed.ts` (Node 22 strips the TS types).
import { PrismaClient } from "@prisma/client";
import { PrismaD1HTTP } from "@prisma/adapter-d1";
import fs from "node:fs";
import path from "node:path";

// Seed runs as a setup task in Node (GitHub Actions / local). It writes to the
// same Cloudflare D1 database as the app, over the D1 HTTP API — so it uses the
// same adapter as lib/db.ts (account + database IDs are public; only the token is
// a secret, from CLOUDFLARE_API_TOKEN).
const adapter = new PrismaD1HTTP({
  CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID || "489675fbe898cd94904c654de83ade00",
  CLOUDFLARE_DATABASE_ID: process.env.CLOUDFLARE_DATABASE_ID || "a29b643f-0b80-44af-ac1c-4a721f8345ed",
  CLOUDFLARE_D1_TOKEN: process.env.CLOUDFLARE_D1_TOKEN || process.env.CLOUDFLARE_API_TOKEN || "",
});
const prisma = new PrismaClient({ adapter });

/**
 * Retry a D1 HTTP write that failed for a TRANSIENT reason.
 *
 * The seed makes ~120 sequential round-trips to the D1 HTTP API, and that API
 * occasionally times out a single request ("Request timed out: POST …/raw").
 * Without a retry, one such blip fails `npm run db:seed`, which fails the whole
 * workflow step — and because the harvest + analyse steps come after it, the
 * company is never analysed while its run row sits QUEUED forever. A seed is
 * idempotent (pure upserts), so retrying is always safe.
 */
const TRANSIENT = /timed out|timeout|fetch failed|network|socket|ECONNRESET|ETIMEDOUT|EAI_AGAIN|503|502|429|too many requests|internal error/i;

async function withRetry<T>(label: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const message = (error as Error)?.message ?? String(error);
      if (i === attempts || !TRANSIENT.test(message)) throw error;
      const backoff = 500 * 2 ** (i - 1); // 0.5s, 1s, 2s
      console.warn(`seed: ${label} failed (attempt ${i}/${attempts}) — ${message.split("\n")[0]}; retrying in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastError;
}

interface RawItem {
  id: string;
  item: string;
  description?: string;
  output_format?: string;
  green_flag?: string;
  red_flag?: string;
  source_hint?: string;
  is_non_negotiable?: boolean;
  threshold_logic?: string;
}

interface RawSection {
  code: string;
  name: string;
  items: RawItem[];
}

interface RawFile {
  title?: string;
  sections: RawSection[];
}

async function main() {
  const file = path.join(process.cwd(), "data", "checklist.json");
  if (!fs.existsSync(file)) {
    throw new Error(
      `data/checklist.json not found at ${file}. Add the 106-item file before seeding.`,
    );
  }
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as RawFile;

  let sections = 0;
  let items = 0;

  for (const [sIdx, section] of data.sections.entries()) {
    await withRetry(`section ${section.code}`, () =>
      prisma.checklistSection.upsert({
        where: { code: section.code },
        create: { code: section.code, name: section.name, orderIndex: sIdx },
        update: { name: section.name, orderIndex: sIdx },
      }),
    );
    sections++;

    for (const [iIdx, item] of section.items.entries()) {
      const fields = {
        sectionCode: section.code,
        item: item.item,
        description: item.description ?? null,
        outputFormat: item.output_format ?? null,
        greenFlag: item.green_flag ?? null,
        redFlag: item.red_flag ?? null,
        sourceHint: item.source_hint ?? null,
        isNonNegotiable: item.is_non_negotiable ?? false,
        thresholdLogic: item.threshold_logic ?? null,
        orderIndex: iIdx,
      };
      await withRetry(`item ${item.id}`, () =>
        prisma.checklistItem.upsert({
          where: { id: item.id },
          create: { id: item.id, ...fields },
          update: fields,
        }),
      );
      items++;
    }
  }

  // Prune items that are no longer in checklist.json (e.g. A7-03/04/05 were
  // removed — guidance/reporting moved to a separate dashboard). Delete their
  // ItemResults first (FK), then the items. Guarded: only prune when the JSON
  // parsed to a sane number of items, so a bad/partial load never wipes the set.
  const keepIds = new Set(data.sections.flatMap((s) => s.items.map((it) => it.id)));
  if (keepIds.size >= 50) {
    // Compute stale ids in JS: a large `notIn` exceeds D1/SQLite's bound-parameter
    // limit and a NEGATION filter can't be auto-split into batches (P2029). Fetch
    // all ids (no filter → no limit), diff here, then delete the (usually few)
    // stale ones with a positive `in` (which the D1 adapter batches automatically).
    const all = await withRetry("read item ids", () => prisma.checklistItem.findMany({ select: { id: true } }));
    const staleIds = all.map((r) => r.id).filter((id) => !keepIds.has(id));
    if (staleIds.length) {
      await withRetry("prune results", () => prisma.itemResult.deleteMany({ where: { itemId: { in: staleIds } } }));
      await withRetry("prune items", () => prisma.checklistItem.deleteMany({ where: { id: { in: staleIds } } }));
      console.log(`Pruned ${staleIds.length} removed item(s): ${staleIds.join(", ")}`);
    }
  }

  console.log(`Seeded ${sections} sections and ${items} items.`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
