import { normalizeReasoningLevelForModel } from "./models";
import { streamErrorMessage } from "./providerErrors";
import type { Provider, StreamChatParams } from "./types";

/**
 * Per-step output limit, or undefined to leave it to the provider.
 *
 * Unset by default: each provider applies its own model-aware ceiling
 * (`@ai-sdk/anthropic` fills in the model's maximum for the required
 * `max_tokens`), which a single shared number cannot track. Operators who want
 * a backstop set `LLM_MAX_OUTPUT_TOKENS`; an unusable value is ignored rather
 * than sent upstream.
 *
 * OpenCode Go keeps the previous 16,384: its Messages models (MiniMax, Qwen)
 * go through the Anthropic adapter, which does not recognise them and would
 * otherwise fall back to 4,096.
 *
 * `adapterDefault` is an adapter's own model-aware ceiling for SDKs that do
 * not fill one in (Bedrock sends no maxTokens unless given one, so Bedrock's
 * small server default would apply); see AiSdkAdapterConfig.
 */
export function maxOutputTokensFor(
  provider: Provider,
  adapterDefault?: number,
): number | undefined {
  const value = Number(process.env.LLM_MAX_OUTPUT_TOKENS);
  if (Number.isSafeInteger(value) && value > 0) return value;
  return provider === "opencode-go" ? 16_384 : adapterDefault;
}

/**
 * Tool-call rounds allowed per turn before `stopWhen` halts the run.
 *
 * 16, matching what the Word pane already passes. Document-heavy turns spend
 * several rounds just reading before any real work starts, and when this cap
 * fires the run simply ends — no error, no partial answer — so a value that is
 * merely "usually enough" fails invisibly. Callers may still override it.
 */
export const DEFAULT_MAX_ITERATIONS = 16;

/**
 * User-facing explanation for a turn that ended without finishing, or "" when
 * it ended normally.
 *
 * Exported for tests: the conditions are easy to get subtly wrong, and wrong
 * here means either a spurious warning under every good answer or silence
 * under every bad one.
 */
export function stopNotice(
  iterations: number,
  maxIterations: number,
  finishReason: string | undefined,
  rawFinishReason?: string,
): string {
  // Anthropic pauses a turn whose server-side tools (web search) ran long and
  // reports it as an ordinary "stop".
  if (rawFinishReason === "pause_turn") {
    return "\n\n_Stopped early: the web search for this response ran long. Ask a narrower question to get an answer._";
  }
  if (finishReason === "length") {
    return "\n\n_Stopped early: this response reached the model's output limit. Asking for one part at a time will get the rest._";
  }
  // Reaching the last round while still asking for tools means the model was
  // mid-work when stopWhen cut it off. Reaching it on "stop" means it had
  // finished and the round count is a coincidence, so say nothing.
  if (iterations >= maxIterations && finishReason !== "stop") {
    return `\n\n_Stopped after ${maxIterations} tool-call rounds without finishing. This is a step limit, not a length limit — narrowing the request, or pointing at fewer documents, usually resolves it._`;
  }
  return "";
}

const COURTLISTENER_CITATION_REMINDER_TOOL_NAMES = new Set([
  "courtlistener_find_in_case",
  "courtlistener_read_case",
]);

export const COURTLISTENER_CITATION_REMINDER = `COURTLISTENER CITATION REMINDER:
If your final answer relies on any CourtListener case, every such case reference must have BOTH a clickable markdown case link and an inline [N] marker.
Include the clickable case link only the first time you cite that case; later references to the same case should reuse the existing inline [N] marker without repeating the link unless clarity requires it.
Assign new refs in first-use order as much as possible: [1], then [2], then [3]. Reuse an existing ref when citing the same case/passage again, even if that means a later sentence cites [3] and then [1] again.
Before writing the answer, record one case entry per [N] marker with cite_sources:
{"ref": N, "cluster_id": 123, "opinion_id": 456, "quote": "exact verbatim opinion text"}. One entry holds one quote; give each further passage its own ref and marker.
Do not use doc_id, page, case_name, or citation fields for CourtListener case entries.`;

export function courtlistenerToolUsed(name: string): boolean {
  return COURTLISTENER_CITATION_REMINDER_TOOL_NAMES.has(name);
}

export function sourceCachePrefix(params: StreamChatParams): [string, string] | undefined {
  const [source] = params.messages;
  const end = params.sourcePrefixLength;
  if (params.messages.length === 1 && source.role === "user" && end && Number.isSafeInteger(end)
      && end > 0 && end < source.content.length) {
    return [source.content.slice(0, end), source.content.slice(end)];
  }
}

/**
 * The finish reason onUsage reports for the follow-up step: its tool call
 * records what the finished answer left out and is not a step of the
 * answer's tool loop, so a step budget must not treat it as one.
 */
export const FOLLOW_UP_FINISH_REASON = "follow-up";

/**
 * Extra output allowance for one-shot completions on models that always
 * reason (Opus 5.5, Fable 5.1, GPT-6 Astra/Sol 6.1 — directly, or through
 * Bedrock, Vertex, Foundry, Azure or a router). 4,096 matches what
 * @ai-sdk/amazon-bedrock adds on top of a thinking budget for the answer.
 */
export const COMPLETION_REASONING_HEADROOM_TOKENS = 4_096;

export function completionOptions(
  config: { modelId: string; supportsReasoning?: boolean },
  requested = 512,
) {
  const reasoning = config.supportsReasoning === false
    ? undefined : normalizeReasoningLevelForModel(config.modelId, "none");
  return { reasoning, maxTokens: reasoning && reasoning !== "none"
    ? requested + COMPLETION_REASONING_HEADROOM_TOKENS : requested };
}

/** Only the caller's cancellation can take the UI's silent abort path. Keep
 * original exceptions for tool control flow and provider failure classification. */
export function modelTurnError(error: unknown, label: string, signal?: AbortSignal): Error {
  const cause = error instanceof Error ? error : new Error(streamErrorMessage(error, label));
  if (signal?.aborted || (cause.name !== "AbortError" && cause.message !== "Stream aborted.")) return cause;
  const message = cause.message === "Stream aborted."
    ? "Stream aborted. (no abort was requested; treated as an error)" : cause.message;
  return new Error(message, { cause });
}
