import type {
  AssistantMessage,
  Context,
  SimpleStreamOptions,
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
): Promise<PiStepMessage> {
  const local = adapter.tolerateTextToolCalls ? new LocalModelOutput(callbacks) : undefined;
  const openReasoning = new Set<number>();
  const sent = new Map<number, string>();
  function emitText(text: string) {
    if (local) local.feed(text);
    else callbacks?.onContentDelta?.(text);
  }
  // Responses may supply the full block in output_item.done after zero or
  // more deltas. Forward only a suffix we can append to the emitted prefix.
  function finishBlock(index: number, content: string, emit?: (text: string) => void) {
    const prefix = sent.get(index) ?? "";
    sent.delete(index);
    if (content.length > prefix.length && content.startsWith(prefix)) {
      emit?.(content.slice(prefix.length));
    }
  }
  let refused = false;
  let promptBlocked = false;

  function isFiltered(reason?: string): boolean {
    // Pi appends OpenRouter's upstream native_finish_reason to its normalized
    // finish_reason, for example "content_filter.SAFETY".
    return promptBlocked || FILTERED_REASONS.has(reason ?? "") ||
      (adapter.provider === "openrouter" && reason?.startsWith("content_filter.") === true);
  }

  function filtered(message: AssistantMessage): PiStepMessage {
    for (const _index of openReasoning) callbacks?.onReasoningBlockEnd?.();
    // Retain any streamed text and reported usage. A rejected turn cannot
    // request another tool step, including a locally repaired prose call.
    if (local) message = local.finish(message, iteration, false);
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
              if ("type" in raw && raw.type === "response.output_item.done" && "item" in raw) {
                const item = raw.item;
                if (item && typeof item === "object" && "content" in item && Array.isArray(item.content)) {
                  refused ||= item.content.some((part) => part?.type === "refusal");
                }
              }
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
        sent.set(event.contentIndex, (sent.get(event.contentIndex) ?? "") + event.delta);
        emitText(event.delta);
        break;
      case "text_end":
        finishBlock(event.contentIndex, event.content, emitText);
        break;
      case "thinking_start":
        openReasoning.add(event.contentIndex);
        break;
      case "thinking_delta":
        openReasoning.add(event.contentIndex);
        sent.set(event.contentIndex, (sent.get(event.contentIndex) ?? "") + event.delta);
        callbacks?.onReasoningDelta?.(event.delta);
        break;
      case "thinking_end": {
        const block = event.partial.content[event.contentIndex];
        const visible = block?.type === "thinking" && !block.redacted;
        finishBlock(event.contentIndex, event.content, visible ? callbacks?.onReasoningDelta : undefined);
        if (openReasoning.delete(event.contentIndex)) callbacks?.onReasoningBlockEnd?.();
        break;
      }
      case "toolcall_start": {
        const block = event.partial.content[event.contentIndex];
        if (
          options.toolChoice !== "none" &&
          block?.type === "toolCall" &&
          block.name &&
          (!selectedTool || selectedTool === block.name)
        ) {
          callbacks?.onToolInputStart?.({ id: block.id, name: block.name });
        }
        break;
      }
      case "done":
        if (
          isFiltered(event.message.rawStopReason) ||
          (refused && event.reason === "stop")
        ) {
          return filtered(event.message);
        }
        if (event.reason === "deferred")
          throw new Error("Model unexpectedly deferred this request.");
        for (const _index of openReasoning) callbacks?.onReasoningBlockEnd?.();
        if (!local) return event.message;
        return local.finish(
          event.message,
          iteration,
          event.reason !== "length" && options.toolChoice !== "none" && Boolean(context.tools?.length),
        );
      case "error": {
        if (isFiltered(event.error.rawStopReason))
          return filtered(event.error);
        throw new Error(event.error.errorMessage || "Model stream failed.");
      }
    }
  }
  throw new Error("Model stream ended without a terminal event.");
}
