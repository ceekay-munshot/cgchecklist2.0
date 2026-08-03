import { openai } from "./openai";
import { claudeBedrock } from "./bedrock-claude";
import type { ProviderModule } from "./types";

/**
 * Single toggle deciding which paid PRIMARY provider lib/engine/llm.ts prepends
 * to every role chain. Defaults to Claude-via-Bedrock because the OpenAI account
 * is out of credit; set LLM_PROVIDER=openai to switch back once it is funded.
 * Both providers implement the same ProviderModule interface, so callers can't
 * tell which one served a request.
 *
 * Neither choice can break a run on its own: providerChain() drops any provider
 * whose isConfigured() is false, so an unset key just reverts to the free
 * Gemini/Groq/Mistral/Nvidia chain.
 *
 * To remove the Claude path entirely: delete this file and bedrock-claude.ts,
 * then change the one `primaryProvider()` call site in lib/engine/llm.ts back
 * to the bare `openai` import — the OpenAI path itself is untouched either way.
 */
export function primaryProvider(): ProviderModule {
  return process.env.LLM_PROVIDER?.trim().toLowerCase() === "openai" ? openai : claudeBedrock;
}
