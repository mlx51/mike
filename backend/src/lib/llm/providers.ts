import { usesDesktopPi } from "./desktopMode";
import { normalizeReasoningLevelForModel, providerForModel } from "./models";
import { providerFailureResponse } from "./providerErrors";
import {
  REASONING_LEVELS,
  type CompleteProviderParams,
  type ReasoningLevel,
  type StreamChatParams,
  type StreamChatResult,
} from "./types";

export { bedrockModelSupportsCachePoint, ollamaAuthHeaders } from "./providerConfig";

async function streamModel(params: StreamChatParams): Promise<StreamChatResult> {
  if (usesDesktopPi()) {
    const [{ streamPi }, { createPiAdapter }] = await Promise.all([
      import("./pi/index.js"),
      import("./pi/models.js"),
    ]);
    return streamPi(params, await createPiAdapter(params.model, params.apiKeys));
  }
  return (await import("./sdkProviders.js")).stream(params);
}

export async function streamWithProvider(params: StreamChatParams): Promise<StreamChatResult> {
  const pi = usesDesktopPi();
  const normalizedParams = {
    ...params,
    reasoning: normalizeReasoningLevelForModel(params.model, params.reasoning ?? "none"),
  };
  let streamed = false;
  const marking =
    <A extends unknown[]>(callback?: (...args: A) => void) =>
    (...args: A) => {
      streamed = true;
      callback?.(...args);
    };
  const callbacks = params.callbacks;
  const tracked: StreamChatParams = {
    ...normalizedParams,
    callbacks:
      callbacks || pi
        ? {
            ...callbacks,
            onContentDelta: marking(callbacks?.onContentDelta),
            onReasoningDelta: marking(callbacks?.onReasoningDelta),
            onToolInputStart: marking(callbacks?.onToolInputStart),
            onToolCallStart: marking(callbacks?.onToolCallStart),
            onWebSearch: marking(callbacks?.onWebSearch),
          }
        : undefined,
  };
  try {
    return await streamModel(tracked);
  } catch (error) {
    if (pi && (streamed || params.abortSignal?.aborted)) throw error;
    const retryReasoning = fallbackReasoningLevelFromProviderError(
      error,
      normalizedParams.reasoning,
    );
    if (retryReasoning) {
      return streamModel({ ...normalizedParams, reasoning: retryReasoning });
    }
    if (shouldRetryWithoutWebSearch(error, params, streamed)) {
      params.callbacks?.onWebSearch?.({ kind: "unavailable" });
      return streamModel({
        ...normalizedParams,
        systemPrompt: `${normalizedParams.systemPrompt}\n\nWeb search is unavailable for this answer.`,
        providerWebSearch: null,
      });
    }
    if (
      providerForModel(params.model) === "ollama" &&
      params.tools?.length &&
      !params.requireTools &&
      /does not support tools/i.test(error instanceof Error ? error.message : String(error))
    ) {
      return streamModel({ ...normalizedParams, tools: undefined, runTools: undefined });
    }
    throw error;
  }
}

/**
 * The provider refused the request itself because of its web search tool:
 * the model does not support it, or the account has not turned it on. Once
 * output has streamed, a retry would show it twice.
 */
function shouldRetryWithoutWebSearch(
  error: unknown,
  params: StreamChatParams,
  streamed: boolean,
): boolean {
  return !!params.providerWebSearch && !streamed && isWebSearchRejection(error);
}

function isWebSearchRejection(error: unknown): boolean {
  const response = providerFailureResponse(error);
  return (
    response !== null &&
    response.status >= 400 &&
    response.status < 500 &&
    /web[_ ]?search/i.test(response.body)
  );
}

/**
 * Provider model capabilities can change ahead of the SDK's shared types.
 * Retry request-validation failures at the nearest level advertised by the
 * provider, before any stream content has been emitted.
 */
export function fallbackReasoningLevelFromProviderError(
  error: unknown,
  requested: ReasoningLevel | undefined,
): ReasoningLevel | undefined {
  if (!requested) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  const marker = "supported values are:";
  const markerIndex = message.toLocaleLowerCase().indexOf(marker);
  if (markerIndex < 0) return undefined;
  const supportedText = message.slice(markerIndex + marker.length).trimStart();
  if (!supportedText) return undefined;

  const supported = [...supportedText.matchAll(/'([^']+)'/g)]
    .map((match) => match[1])
    .filter(
      (level): level is ReasoningLevel =>
        !!level && (REASONING_LEVELS as readonly string[]).includes(level),
    );
  if (!supported.length || supported.includes(requested)) return undefined;

  const requestedIndex = REASONING_LEVELS.indexOf(requested);
  return supported.reduce((nearest, candidate) => {
    const nearestDistance = Math.abs(REASONING_LEVELS.indexOf(nearest) - requestedIndex);
    const candidateDistance = Math.abs(REASONING_LEVELS.indexOf(candidate) - requestedIndex);
    return candidateDistance <= nearestDistance ? candidate : nearest;
  });
}

export async function completeWithProvider(params: CompleteProviderParams): Promise<string> {
  if (usesDesktopPi()) {
    const [{ completePiText }, { createPiAdapter }] = await Promise.all([
      import("./pi/index.js"),
      import("./pi/models.js"),
    ]);
    return completePiText(params, await createPiAdapter(params.model, params.apiKeys));
  }
  return (await import("./sdkProviders.js")).complete(params);
}
