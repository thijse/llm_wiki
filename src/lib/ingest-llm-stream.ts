/**
 * The model call used during ingest. It wraps the normal chat stream and adds
 * one retry for thinking models that return only reasoning and no answer.
 */
import { streamChat } from "@/lib/llm-client"
import type { RequestOverrides } from "@/lib/llm-providers"
import type { LlmConfig } from "@/stores/wiki-store"

type StreamArgs = Parameters<typeof streamChat>

// Same message as isReasoningOnlyResponseError in llm-client; test mocks of llm-client often omit that helper.
const REASONING_ONLY_RE = /^Model produced [\d,]+ characters of reasoning \/ chain-of-thought, but no actual response content\./

/**
 * Streams one ingest LLM call. A thinking model can spend the whole reply on
 * reasoning and return no answer; then the call is tried once more with
 * thinking off instead of failing the source.
 */
export async function streamIngestChat(
  config: LlmConfig,
  messages: StreamArgs[1],
  callbacks: StreamArgs[2],
  signal: AbortSignal | undefined,
  overrides: RequestOverrides,
): Promise<void> {
  let failure: Error | null = null
  const attempt = (requestOverrides: RequestOverrides) => streamChat(
    config,
    messages,
    { ...callbacks, onError: (err) => { failure = err } },
    signal,
    requestOverrides,
  )

  await attempt(overrides)

  if (
    failure &&
    REASONING_ONLY_RE.test((failure as Error).message) &&
    overrides.reasoning?.mode !== "off" &&
    !signal?.aborted
  ) {
    console.warn("[Ingest] Endpoint returned reasoning only; retrying with thinking off")
    failure = null
    await attempt({ ...overrides, reasoning: { mode: "off" } })
  }

  if (failure) callbacks.onError(failure)
}
