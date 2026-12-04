import type { AssistantMessage, JsonObject, ToolCall } from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};
import {
  collapseTrademarkOwnerCalls,
  parseTextToolCalls,
  TextToolMarkupFilter,
  ThinkTagFilter,
} from "../toolCallParsing";
import type { StreamCallbacks } from "../types";

/** Some compatible endpoints interleave reasoning, tool markup and answer text.
 * Only arbitrate structured vs. recovered calls after the step completes. */
export class LocalModelOutput {
  private readonly think = new ThinkTagFilter();
  private readonly markup = new TextToolMarkupFilter();
  private prose = "";
  private visible = "";
  private reasoning = "";

  constructor(private readonly callbacks?: StreamCallbacks) {}

  feed(delta: string): void {
    this.emit(this.think.feed(delta));
  }

  private emit(parts: ReturnType<ThinkTagFilter["feed"]>) {
    for (const reasoning of parts.reasoning) {
      this.reasoning += reasoning;
      this.callbacks?.onReasoningDelta?.(reasoning);
    }
    const text = parts.content.join("");
    this.prose += text;
    this.emitVisible(this.markup.feed(text));
  }

  private emitVisible(text: string) {
    if (!text) return;
    this.visible += text;
    this.callbacks?.onContentDelta?.(text);
  }

  finish(message: AssistantMessage, iteration: number, allowTools: boolean): AssistantMessage {
    this.emit(this.think.flush());
    this.emitVisible(this.markup.flush());
    if (this.reasoning) this.callbacks?.onReasoningBlockEnd?.();
    const native = message.content.filter((part) => part.type !== "text");
    let calls: ToolCall[] = [];
    if (allowTools && !native.some((part) => part.type === "toolCall")) {
      calls = collapseTrademarkOwnerCalls(parseTextToolCalls(this.prose, iteration)).map(
        (call) => ({
          id: call.id,
          name: call.name,
          type: "toolCall",
          arguments: call.input as JsonObject,
        }),
      );
    }
    const content: AssistantMessage["content"] = native.filter((part) => part.type === "thinking");
    if (this.reasoning)
      content.push({
        type: "thinking",
        thinking: this.reasoning,
        thinkingSignature: "reasoning_content",
      });
    if (this.visible) content.push({ type: "text", text: this.visible });
    if (allowTools) content.push(...native.filter((part) => part.type === "toolCall"), ...calls);
    return { ...message, content, stopReason: calls.length ? "toolUse" : message.stopReason };
  }
}
