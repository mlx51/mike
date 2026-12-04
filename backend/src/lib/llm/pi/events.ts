import type {
  AssistantMessage,
  Context,
  SimpleStreamOptions,
  ToolCall,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import { modelFetch } from "../modelFetch";
import type { StreamCallbacks, StreamChatParams } from "../types";
import { LocalModelOutput } from "./localModels";
import { withPiDeadlines } from "./deadlines";
import { retryPiStream } from "./retry";
import type { PiAdapter } from "./models";

const FILTERED_REASONS = new Set([
  "content_filter",
  "incomplete.content_filter",
  "content_filtered",
  "guardrail_intervened",
  "refusal",
  "IMAGE_SAFETY",
  "RECITATION",
  "SAFETY",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
]);

type PiStepMessage = AssistantMessage & { filtered?: true };

export async function readPiStep(
  adapter: PiAdapter,
  params: StreamChatParams,
  context: Context,
  iteration: number,
  options: SimpleStreamOptions,
  callbacks?: StreamCallbacks,
  selectedTool?: string,
  onTool?: (tool: ToolCall) => void,
): Promise<PiStepMessage> {
  const local = adapter.tolerateTextToolCalls ? new LocalModelOutput(callbacks) : undefined;
  const openReasoning = new Set<number>();
  let refused = false;
  let promptBlocked = false;

  function filtered(message: AssistantMessage): PiStepMessage {
    for (const _index of openReasoning) callbacks?.onReasoningBlockEnd?.();
    // Retain any streamed text and reported usage. A rejected turn cannot
    // request another tool step, including a locally repaired prose call.
    return {
      ...message,
      filtered: true,
      content: message.content.filter((part) => part.type !== "toolCall"),
    };
  }

  const events = withPiDeadlines(
    (signal) =>
      retryPiStream(adapter.fetch ?? modelFetch, adapter.provider, signal, (captured) =>
        adapter.stream(context, {
          ...options,
          signal,
          ...(adapter.provider === "bedrock" ? {} : { fetch: captured.fetch }),
          onProviderStreamEvent: async (raw, model) => {
            // Completed Responses messages carry refusal text without necessarily
            // setting incomplete_details. Pi streams that text as an ordinary answer.
            if (raw && typeof raw === "object") {
              if (
                "type" in raw &&
                (raw.type === "response.refusal.delta" || raw.type === "response.refusal.done")
              )
                refused = true;
              if (
                (model.api === "google-generative-ai" || model.api === "google-vertex") &&
                "promptFeedback" in raw
              ) {
                const feedback = raw.promptFeedback;
                if (feedback && typeof feedback === "object" && "blockReason" in feedback) {
                  const reason = feedback.blockReason;
                  if (
                    typeof reason === "string" &&
                    reason &&
                    !/^(?:BLOCK|BLOCKED)_REASON_UNSPECIFIED$/.test(reason)
                  )
                    promptBlocked = true;
                }
              }
            }
            await options.onProviderStreamEvent?.(raw, model);
          },
          onResponse: async (response, model) => {
            captured.onResponse(response);
            await options.onResponse?.(response, model);
          },
        }),
      ),
    params.abortSignal,
    params.callbacks?.onActivity,
  );

  for await (const event of events) {
    params.abortSignal?.throwIfAborted();
    switch (event.type) {
      case "text_delta":
        if (local) local.feed(event.delta);
        else callbacks?.onContentDelta?.(event.delta);
        break;
      case "thinking_start":
        openReasoning.add(event.contentIndex);
        break;
      case "thinking_delta":
        openReasoning.add(event.contentIndex);
        callbacks?.onReasoningDelta?.(event.delta);
        break;
      case "thinking_end":
        if (openReasoning.delete(event.contentIndex)) callbacks?.onReasoningBlockEnd?.();
        break;
      case "toolcall_start": {
        const block = event.partial.content[event.contentIndex];
        if (
          block?.type === "toolCall" &&
          block.name &&
          (!selectedTool || selectedTool === block.name)
        ) {
          callbacks?.onToolInputStart?.({ id: block.id, name: block.name });
        }
        break;
      }
      case "toolcall_end":
        if (!selectedTool || selectedTool === event.toolCall.name) onTool?.(event.toolCall);
        break;
      case "done":
        if (
          FILTERED_REASONS.has(event.message.rawStopReason ?? "") ||
          promptBlocked ||
          (refused && event.reason === "stop")
        ) {
          return filtered(event.message);
        }
        if (event.reason === "deferred")
          throw new Error("Model unexpectedly deferred this request.");
        for (const _index of openReasoning) callbacks?.onReasoningBlockEnd?.();
        return local ? local.finish(event.message, iteration) : event.message;
      case "error": {
        if (promptBlocked || FILTERED_REASONS.has(event.error.rawStopReason ?? ""))
          return filtered(event.error);
        throw new Error(event.error.errorMessage || "Model stream failed.");
      }
    }
  }
  throw new Error("Model stream ended without a terminal event.");
}
