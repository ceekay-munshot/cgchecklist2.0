import type { CompleteOpts, CompleteResult, ProviderModule } from "./types";
import { LlmError } from "./types";
import { completeJSONWith } from "./json";
import { type ProviderStatus, interpretHttpPing } from "@/lib/health-types";

/**
 * Claude via the AWS Bedrock Runtime Converse API — an alternate PRIMARY,
 * selected only when LLM_PROVIDER=claude (see ./provider-select). Entirely
 * self-contained: deleting this file + provider-select.ts and pointing
 * lib/engine/llm.ts back at the bare `openai` import removes the whole path.
 *
 * Auth is a Bedrock API key (bearer token), not SigV4 — same request shape as
 * every other provider in this directory. Region/model default to what the
 * PR description calls out as ASSUMED and needing verification against the
 * actual AWS account; override via env if that assumption is wrong.
 */
const PING_TIMEOUT_MS = 12_000;
const COMPLETE_TIMEOUT_MS = 60_000;

/**
 * Accepted key env vars, in priority order. `BEDROCK_API_KEY` is the name the
 * repo secret uses; `AWS_BEARER_TOKEN_BEDROCK` is AWS's own name for a Bedrock
 * API key, so a key copied straight out of the AWS console docs also works.
 */
const API_KEY_ENVS = [
  "BEDROCK_API_KEY",
  "CLAUDE_BEDROCK_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

const DEFAULT_REGION = "us-east-1";
/** Bare (region-agnostic) model id; the region's inference-profile prefix is derived below. */
const DEFAULT_MODEL_BASE = "anthropic.claude-sonnet-4-5-20250929-v1:0";

const apiKey = () => {
  for (const name of API_KEY_ENVS) {
    const v = process.env[name]?.trim();
    if (v) return v;
  }
  return "";
};
const region = () => process.env.CLAUDE_BEDROCK_REGION?.trim() || DEFAULT_REGION;

/**
 * Bedrock serves the same model under several ids and WHICH ONE a given account
 * accepts is not something we can look up — some deployments require the
 * cross-region inference profile (`us.anthropic.…`), others only take the bare
 * id (`anthropic.…`). Guessing wrong costs a whole run (HTTP 400
 * ValidationException on every item), so instead of guessing twice we probe in
 * order and LOCK IN the first id the endpoint accepts (see `lockedModelId`).
 *
 * The profile prefix follows the region: us-* → `us.`, eu-* → `eu.`,
 * ap-* → `apac.`. An explicit CLAUDE_BEDROCK_MODEL_ID is tried first.
 */
export function modelCandidates(override?: string): string[] {
  if (override) return [override];
  const explicit = process.env.CLAUDE_BEDROCK_MODEL_ID?.trim();
  const base = process.env.CLAUDE_BEDROCK_MODEL_BASE?.trim() || DEFAULT_MODEL_BASE;
  const geo = region().split("-")[0];
  const prefix = geo === "ap" ? "apac" : geo;
  const ordered = [explicit, `${prefix}.${base}`, base].filter(Boolean) as string[];
  return [...new Set(ordered)];
}

/**
 * Statuses that mean "this deployment won't take THIS model id" (bad/unknown id,
 * no access to it, profile required) — worth trying the next candidate. A 401
 * (bad key) or 429/5xx is NOT about the id, so those fail immediately and loudly
 * instead of burning the remaining candidates on the same error.
 */
const TRY_NEXT_MODEL_STATUSES = new Set([400, 403, 404]);

/** First model id the endpoint accepted this process — reused for every later call. */
let lockedModelId: string | null = null;

/** The model id in use (null until the first successful call). For preflight logs. */
export function activeModelId(): string | null {
  return lockedModelId;
}

/** Drop the locked-in id so the next call re-probes. Tests only. */
export function resetModelLock(): void {
  lockedModelId = null;
}

function endpoint(model: string): string {
  return `https://bedrock-runtime.${region()}.amazonaws.com/model/${encodeURIComponent(model)}/converse`;
}

interface ConverseResponse {
  output?: { message?: { content?: Array<{ text?: string }> } };
}

/**
 * POST one Converse request, walking the model-id candidates until one is
 * accepted. Every candidate uses the SAME request body — only the id in the URL
 * changes — so a locked-in id costs exactly one request per call thereafter.
 */
async function converse(body: Record<string, unknown>, timeoutMs: number, override?: string): Promise<ConverseResponse> {
  const key = apiKey();
  if (!key) {
    throw new LlmError("claude-bedrock", `no Bedrock key — set ${API_KEY_ENVS[0]}`);
  }

  const candidates = override
    ? [override]
    : lockedModelId
      ? [lockedModelId]
      : modelCandidates();
  const failures: string[] = [];

  for (const [i, model] of candidates.entries()) {
    let res: Response;
    try {
      res = await fetch(endpoint(model), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new LlmError("claude-bedrock", `request failed: ${(e as Error).message}`, e);
    }

    if (res.ok) {
      if (!override && lockedModelId !== model) {
        lockedModelId = model;
        console.log(`claude-bedrock: using model ${model} in ${region()}`);
      }
      return (await res.json()) as ConverseResponse;
    }

    const detail = (await res.text().catch(() => "")).slice(0, 300);
    const isLast = i === candidates.length - 1;
    if (!TRY_NEXT_MODEL_STATUSES.has(res.status) || isLast) {
      const tried = failures.length ? ` (also tried ${failures.join("; ")})` : "";
      throw new LlmError("claude-bedrock", `HTTP ${res.status} on ${model}: ${detail}${tried}`);
    }
    failures.push(`${model} → HTTP ${res.status}`);
  }

  // Unreachable: the loop always returns or throws on its last candidate.
  throw new LlmError("claude-bedrock", `no usable model id in ${region()}`);
}

async function complete(opts: CompleteOpts): Promise<CompleteResult> {
  const body: Record<string, unknown> = {
    messages: [{ role: "user", content: [{ text: opts.prompt }] }],
    inferenceConfig: {
      temperature: opts.temperature ?? 0.2,
      ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
    },
  };
  if (opts.system) body.system = [{ text: opts.system }];

  const data = await converse(body, COMPLETE_TIMEOUT_MS, opts.model);
  const text = (data.output?.message?.content ?? [])
    .map((c) => c.text ?? "")
    .join("");
  return { text };
}

function completeJSON<T>(opts: CompleteOpts, schema: object): Promise<T> {
  return completeJSONWith<T>("claude-bedrock", complete, opts, schema);
}

function isConfigured(): boolean {
  return apiKey().length > 0;
}

/**
 * A real 1-token Converse call — not a cheap HEAD — so a wrong region, an id
 * this account can't invoke, or an expired key is caught here (free) rather
 * than on item 1 of 106. It also LOCKS IN the working model id for the run.
 */
async function ping(): Promise<ProviderStatus> {
  const base = {
    id: "claude-bedrock",
    label: "Claude (Bedrock)",
    category: "llm",
    role: "primary (analysis extraction + judgment) — when LLM_PROVIDER=claude",
    checkedAt: new Date().toISOString(),
  } satisfies Omit<ProviderStatus, "state">;

  if (!isConfigured()) {
    return { ...base, state: "not_configured", message: `${API_KEY_ENVS[0]} not set` };
  }

  const started = Date.now();
  try {
    await converse(
      {
        messages: [{ role: "user", content: [{ text: "ping" }] }],
        inferenceConfig: { maxTokens: 1, temperature: 0 },
      },
      PING_TIMEOUT_MS,
    );
    return {
      ...base,
      state: "green",
      latencyMs: Date.now() - started,
      message: `${lockedModelId} @ ${region()}`,
    };
  } catch (e) {
    const message = (e as Error).message;
    // Reuse the shared HTTP interpretation (401 → key problem, 429 → limit, …)
    // when the failure carried a status; otherwise it's a transport failure.
    const status = Number(message.match(/HTTP (\d{3})/)?.[1] ?? 0);
    if (status) {
      return {
        ...interpretHttpPing({ ...base, latencyMs: Date.now() - started }, status, false),
        message,
      };
    }
    return { ...base, state: "red", message };
  }
}

export const claudeBedrock: ProviderModule = {
  id: "claude-bedrock",
  complete,
  completeJSON,
  isConfigured,
  ping,
};
