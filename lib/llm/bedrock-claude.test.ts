import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { claudeBedrock, llmProviders } from "./index";
import { modelCandidates, resetModelLock } from "./bedrock-claude";
import { primaryProvider } from "./provider-select";
import { providerChain } from "@/lib/engine/llm";
import { capFor } from "@/lib/engine/quota";

/**
 * Claude-via-Bedrock is the paid PRIMARY while the OpenAI account has no credit.
 * These tests pin the three things that would each silently cost a whole
 * 106-item run if they regressed: the key env name the repo secret uses, the
 * model-id probe (Bedrock accounts disagree about which id form they take), and
 * the daily cap (a free-tier-sized cap on a paid key turns a run PARTIAL).
 */
const ENV_KEYS = [
  "BEDROCK_API_KEY",
  "CLAUDE_BEDROCK_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_BEDROCK_REGION",
  "CLAUDE_BEDROCK_MODEL_ID",
  "LLM_PROVIDER",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "NVIDIA_API_KEY",
] as const;

const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

// The accepted model id is cached for the process; clear it so each test probes
// from scratch instead of inheriting the previous test's lock-in.
beforeEach(() => resetModelLock());

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
});

/** A minimal Bedrock Converse success body. */
function converseOk(text: string) {
  return new Response(JSON.stringify({ output: { message: { content: [{ text }] } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("claude-bedrock provider wiring", () => {
  it("is registered for /health and exposes the LlmClient surface", () => {
    expect(llmProviders["claude-bedrock"]).toBe(claudeBedrock);
    expect(claudeBedrock.id).toBe("claude-bedrock");
    expect(typeof claudeBedrock.completeJSON).toBe("function");
  });

  it("accepts the repo's BEDROCK_API_KEY secret name (and the older aliases)", () => {
    clearEnv();
    expect(claudeBedrock.isConfigured()).toBe(false);

    process.env.BEDROCK_API_KEY = "bedrock-key";
    expect(claudeBedrock.isConfigured()).toBe(true);

    delete process.env.BEDROCK_API_KEY;
    process.env.CLAUDE_BEDROCK_API_KEY = "legacy-name";
    expect(claudeBedrock.isConfigured()).toBe(true);

    delete process.env.CLAUDE_BEDROCK_API_KEY;
    process.env.AWS_BEARER_TOKEN_BEDROCK = "aws-name";
    expect(claudeBedrock.isConfigured()).toBe(true);
  });

  it("is the PRIMARY by default, and yields to OpenAI only when asked", () => {
    clearEnv();
    expect(primaryProvider().id).toBe("claude-bedrock");
    process.env.LLM_PROVIDER = "claude";
    expect(primaryProvider().id).toBe("claude-bedrock");
    process.env.LLM_PROVIDER = "openai";
    expect(primaryProvider().id).toBe("openai");
  });

  it("leads the chain but keeps ALL free providers behind it", () => {
    clearEnv();
    for (const k of ["BEDROCK_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "NVIDIA_API_KEY"]) {
      process.env[k] = "x";
    }
    const chain = providerChain("reasoning").map((p) => p.id);
    expect(chain[0]).toBe("claude-bedrock");
    expect(chain).toEqual(expect.arrayContaining(["mistral", "groq", "nvidia", "gemini"]));
  });

  it("drops out (not breaks) when no Bedrock key is set", () => {
    clearEnv();
    for (const k of ["GEMINI_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "NVIDIA_API_KEY"]) {
      process.env[k] = "x";
    }
    const chain = providerChain("reasoning").map((p) => p.id);
    expect(chain).not.toContain("claude-bedrock");
    expect(chain.length).toBeGreaterThan(0);
  });

  it("has a paid-sized daily cap so the free-tier gate can't throttle it", () => {
    clearEnv();
    expect(capFor("claude-bedrock")).toBeGreaterThanOrEqual(100_000);
  });
});

describe("claude-bedrock model-id candidates", () => {
  it("derives the inference-profile prefix from the region", () => {
    clearEnv();
    expect(modelCandidates()[0]).toMatch(/^us\.anthropic\./);

    process.env.CLAUDE_BEDROCK_REGION = "ap-south-1";
    expect(modelCandidates()[0]).toMatch(/^apac\.anthropic\./);

    process.env.CLAUDE_BEDROCK_REGION = "eu-central-1";
    expect(modelCandidates()[0]).toMatch(/^eu\.anthropic\./);
  });

  it("always keeps the bare id as a last resort, without duplicates", () => {
    clearEnv();
    const ids = modelCandidates();
    expect(ids.at(-1)).toBe("anthropic.claude-sonnet-4-5-20250929-v1:0");
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("tries an explicit CLAUDE_BEDROCK_MODEL_ID first", () => {
    clearEnv();
    process.env.CLAUDE_BEDROCK_MODEL_ID = "us.anthropic.custom-model-v1:0";
    expect(modelCandidates()[0]).toBe("us.anthropic.custom-model-v1:0");
  });
});

describe("claude-bedrock request handling", () => {
  it("sends a plain Converse body — no Anthropic-API-only params", async () => {
    clearEnv();
    process.env.BEDROCK_API_KEY = "k";
    const fetchMock = vi.fn().mockResolvedValue(converseOk("hi"));
    vi.stubGlobal("fetch", fetchMock);

    await claudeBedrock.complete({ prompt: "hello", system: "be brief", maxTokens: 16 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("bedrock-runtime.us-east-1.amazonaws.com");
    expect(String(url)).toContain("/converse");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer k" });

    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.messages[0].content[0].text).toBe("hello");
    expect(body.system).toEqual([{ text: "be brief" }]);
    // The Converse API rejects unknown top-level fields ("Extra inputs are not
    // permitted"), which is how a request shaped for the Anthropic Messages API
    // fails here. Structured output comes from json.ts (extract + ajv + retry),
    // NOT from an output_config/response_format field on the wire.
    expect(body).not.toHaveProperty("output_config");
    expect(body).not.toHaveProperty("response_format");
    expect(body).not.toHaveProperty("anthropic_version");
    expect(body).not.toHaveProperty("max_tokens");
  });

  it("walks to the next model id on a 400, then locks the accepted one in", async () => {
    clearEnv();
    process.env.BEDROCK_API_KEY = "k";
    // Force fresh candidates for this test's region so no earlier lock-in applies.
    process.env.CLAUDE_BEDROCK_REGION = "eu-west-1";

    const fetchMock = vi
      .fn()
      // First candidate (eu.anthropic.…) is not valid for this account.
      .mockResolvedValueOnce(new Response("ValidationException: invalid model identifier", { status: 400 }))
      // Bare id works.
      .mockResolvedValueOnce(converseOk("first"))
      // Every later call must go straight to the locked-in id: one request only.
      .mockResolvedValueOnce(converseOk("second"));
    vi.stubGlobal("fetch", fetchMock);

    expect((await claudeBedrock.complete({ prompt: "a" })).text).toBe("first");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      encodeURIComponent("anthropic.claude-sonnet-4-5-20250929-v1:0"),
    );

    expect((await claudeBedrock.complete({ prompt: "b" })).text).toBe("second");
    expect(fetchMock).toHaveBeenCalledTimes(3); // no re-probing
  });

  it("fails fast on a bad key instead of burning the other candidates", async () => {
    clearEnv();
    process.env.BEDROCK_API_KEY = "bad";
    // A region with no prior lock-in, so the full candidate list is live.
    process.env.CLAUDE_BEDROCK_REGION = "us-west-2";
    const fetchMock = vi.fn().mockResolvedValue(new Response("invalid token", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(claudeBedrock.complete({ prompt: "a" })).rejects.toThrow(/HTTP 401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
