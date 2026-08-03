import { openai } from "./openai";
import { claudeBedrock } from "./bedrock-claude";
import type { ProviderModule } from "./types";

/**
 * Single toggle deciding which paid PRIMARY provider lib/engine/llm.ts prepends
 * to every role chain. Defaults to OpenAI so no existing deployment changes
 * behavior unless LLM_PROVIDER is explicitly set to "claude". Both providers
 * implement the same ProviderModule interface, so callers can't tell which one
 * served a request.
 *
 * To remove the Claude path entirely: delete this file and bedrock-claude.ts,
 * then change the one `primaryProvider()` call site in lib/engine/llm.ts back
 * to the bare `openai` import — the OpenAI path itself is untouched either way.
 */
export function primaryProvider(): ProviderModule {
  return process.env.LLM_PROVIDER?.trim().toLowerCase() === "claude" ? claudeBedrock : openai;
}
