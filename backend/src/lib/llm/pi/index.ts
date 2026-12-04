import { completionOptions } from "../modelPolicy";
import { withKeySource } from "../providerErrors";
import type { StreamChatParams, StreamChatResult } from "../types";
import { readPiStep } from "./events";
import { runPiLoop } from "./loop";
import { conversation } from "./messages";
import type { PiAdapter } from "./models";

export function streamPi(params: StreamChatParams, adapter: PiAdapter): Promise<StreamChatResult> {
  return runPiLoop(params, adapter);
}

export async function completePiText(
  params: { user: string; systemPrompt?: string; maxTokens?: number; abortSignal?: AbortSignal },
  adapter: PiAdapter,
): Promise<string> {
  const { reasoning, maxTokens } = completionOptions(adapter, params.maxTokens);
  const request: StreamChatParams = {
    model: adapter.modelId,
    reasoning,
    abortSignal: params.abortSignal,
    systemPrompt: params.systemPrompt ?? "",
    messages: [{ role: "user", content: params.user }],
  };
  try {
    const message = await readPiStep(adapter, request, conversation(request, adapter), 0, {
      ...adapter.options(request),
      maxTokens,
    });
    return message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
  } catch (error) {
    throw withKeySource(error, adapter.keySource, adapter.provider);
  }
}
