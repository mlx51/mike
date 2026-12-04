import type { StreamChatParams, StreamChatResult } from "../../types";
import type { Part } from "../mockLanguageModel";
import { config, finish, makeModel, step, text, toolCall } from "../mockLanguageModel";
import { streamAiSdk } from "../../aiSdk";

export interface ScriptStep {
  text?: string;
  reasoning?: string;
  calls?: Array<{ id: string; name: string; args: Record<string, unknown> | string }>;
  end?: "length";
  error?: string;
}

export type Driver = (steps: ScriptStep[]) => Promise<{
  stream(params: StreamChatParams): Promise<StreamChatResult>;
  requests: () => Array<{ history: string; forbidTools: boolean }>;
}>;

export const aiSdkDriver: Driver = async (steps) => {
  const model = await makeModel(steps.map((script) => {
    const parts: Part[] = [];
    if (script.reasoning) parts.push(
      { type: "reasoning-start", id: "r" },
      { type: "reasoning-delta", id: "r", delta: script.reasoning },
      { type: "reasoning-end", id: "r" },
    );
    if (script.text) parts.push(...text(script.text));
    for (const call of script.calls ?? []) {
      parts.push({ type: "tool-input-start", id: call.id, toolName: call.name },
        { type: "tool-input-end", id: call.id });
      parts.push(toolCall(call.id, call.name, call.args));
    }
    if (script.error) parts.push({ type: "error", error: new Error(script.error) });
    else parts.push(finish(script.end ?? (script.calls?.length ? "tool-calls" : "stop")));
    return step(...parts);
  }));
  return {
    stream: params => streamAiSdk(params, config(model)),
    requests: () => model.doStreamCalls.map(call => ({
      history: JSON.stringify(call.prompt),
      forbidTools: call.toolChoice?.type === "none",
    })),
  };
};
