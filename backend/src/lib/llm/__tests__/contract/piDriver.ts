import type { FauxContentBlock, JsonObject } from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import type { Driver, ScriptStep } from "./modelDriver";
import type { PiAdapter } from "../../pi/models";
import { streamPi } from "../../pi";

export async function scriptedPi(steps: ScriptStep[], overrides: Partial<PiAdapter> = {}) {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } = await import("@earendil-works/pi-ai");
  const faux = fauxProvider({ tokenSize: { min: 1, max: 1 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const requests: Array<{ history: string; forbidTools: boolean; maxTokens?: number }> = [];
  faux.setResponses(steps.map(script => (ctx, options) => {
    requests.push({ history: JSON.stringify(ctx.messages), forbidTools: options?.toolChoice === "none", maxTokens: options?.maxTokens });
    const content: FauxContentBlock[] = [];
    if (script.reasoning) content.push(fauxThinking(script.reasoning));
    if (script.text) content.push(fauxText(script.text));
    for (const call of script.calls ?? []) {
      const args = call.args;
      content.push(typeof args === "string"
        ? { ...fauxToolCall(call.name, {}, { id: call.id }), argumentsError: "Invalid JSON arguments" }
        : fauxToolCall(call.name, args as JsonObject, { id: call.id }));
    }
    return fauxAssistantMessage(content, {
      stopReason: script.error ? "error" : script.end ?? (script.calls?.length ? "toolUse" : "stop"),
      errorMessage: script.error,
    });
  }));
  const adapter: PiAdapter = {
    provider: "ollama", label: "Fixture", modelId: "mock-model", model,
    options: () => ({}),
    stream: (context, options) => models.streamSimple(model, context, options),
    ...overrides,
  };
  return { adapter, requests };
}

export const piDriver: Driver = async steps => {
  const { adapter, requests } = await scriptedPi(steps);
  return { stream: params => streamPi(params, adapter), requests: () => requests };
};
