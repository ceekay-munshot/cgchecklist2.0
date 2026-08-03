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

const API_KEY_ENV = "CLAUDE_BEDROCK_API_KEY";
const DEFAULT_REGION = "us-east-1";
const DEFAULT_MODEL_ID = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";

const apiKey = () => process.env[API_KEY_ENV]?.trim() ?? "";
const region = () => process.env.CLAUDE_BEDROCK_REGION?.trim() || DEFAULT_REGION;
const modelId = (override?: string) =>
  override || process.env.CLAUDE_BEDROCK_MODEL_ID?.trim() || DEFAULT_MODEL_ID;

function endpoint(model: string): string {
  return `https://bedrock-runtime.${region()}.amazonaws.com/model/${encodeURIComponent(model)}/converse`;
}

interface ConverseResponse {
  output?: { message?: { content?: Array<{ text?: string }> } };
}

async function complete(opts: CompleteOpts): Promise<CompleteResult> {
  const key = apiKey();
  if (!key) throw new LlmError("claude-bedrock", `${API_KEY_ENV} is not set`);

  const body: Record<string, unknown> = {
    messages: [{ role: "user", content: [{ text: opts.prompt }] }],
    inferenceConfig: {
      temperature: opts.temperature ?? 0.2,
      ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
    },
  };
  if (opts.system) body.system = [{ text: opts.system }];

  let res: Response;
  try {
    res = await fetch(endpoint(modelId(opts.model)), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(COMPLETE_TIMEOUT_MS),
    });
  } catch (e) {
    throw new LlmError("claude-bedrock", `request failed: ${(e as Error).message}`, e);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new LlmError("claude-bedrock", `HTTP ${res.status}: ${detail.slice(0, 300)}`);
  }

  const data = (await res.json()) as ConverseResponse;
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

async function ping(): Promise<ProviderStatus> {
  const base = {
    id: "claude-bedrock",
    label: "Claude (Bedrock)",
    category: "llm",
    role: "primary (analysis extraction + judgment) — when LLM_PROVIDER=claude",
    checkedAt: new Date().toISOString(),
  } satisfies Omit<ProviderStatus, "state">;

  const key = apiKey();
  if (!key) {
    return { ...base, state: "not_configured", message: `${API_KEY_ENV} not set` };
  }

  const started = Date.now();
  try {
    const res = await fetch(endpoint(modelId()), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: [{ text: "ping" }] }],
        inferenceConfig: { maxTokens: 1, temperature: 0 },
      }),
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    return interpretHttpPing({ ...base, latencyMs: Date.now() - started }, res.status, res.ok);
  } catch (e) {
    return { ...base, state: "red", message: `unreachable: ${(e as Error).message}` };
  }
}

export const claudeBedrock: ProviderModule = {
  id: "claude-bedrock",
  complete,
  completeJSON,
  isConfigured,
  ping,
};
