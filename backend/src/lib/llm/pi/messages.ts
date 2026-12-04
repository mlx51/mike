import type {
  AssistantMessage,
  Context,
  ToolCall,
  ToolResultMessage,
  Usage,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { StreamChatParams } from "../types";
import type { PiAdapter } from "./models";

const historicalUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function conversation(params: StreamChatParams, adapter: PiAdapter): Context {
  return {
    systemPrompt: params.systemPrompt,
    tools: params.tools?.map(({ function: schema }) => ({
      name: schema.name,
      description: schema.description,
      parameters: schema.parameters,
    })),
    messages: params.messages.map((message) => {
      if (message.role === "user") return { role: "user", content: message.content, timestamp: 0 };
      const content: AssistantMessage["content"] = [];
      if (message.reasoning && adapter.replayReasoning) {
        content.push({
          type: "thinking",
          thinking: message.reasoning,
          thinkingSignature: "reasoning_content",
        });
      }
      content.push({ type: "text", text: message.content });
      return {
        role: "assistant",
        api: adapter.model.api,
        provider: adapter.model.provider,
        model: adapter.model.id,
        content,
        usage: historicalUsage,
        stopReason: "stop",
        timestamp: 0,
      };
    }),
  };
}

export function toolResult(tool: ToolCall, text: string, isError = false): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: tool.id,
    toolName: tool.name,
    isError,
    timestamp: Date.now(),
    content: [{ type: "text", text }],
  };
}
