import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};
import { providerDataRetentionAllowed } from "../../runtimeConfig";
import { maxOutputTokensFor, sourceCachePrefix } from "../modelPolicy";
import type { StreamChatParams, Provider } from "../types";
import type { Protocol } from "./runtime";

type Payload = Record<string, unknown>;
function record(value: unknown): Payload {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Payload) : {};
}

/** Place the extraction breakpoint before the question, which changes per column. */
function addExtractionBreakpoint(body: Payload, prefix: [string, string], bedrock: boolean) {
  if (!Array.isArray(body.messages)) return;
  const first = body.messages[0];
  if (first?.role !== "user") return;
  const [source, instruction] = prefix;
  first.content = bedrock
    ? [{ text: source }, { cachePoint: { type: "default" } }, { text: instruction }]
    : [
        { type: "text", text: source, cache_control: { type: "ephemeral" } },
        { type: "text", text: instruction },
      ];
}

const VERTEX_LLAMA_OUTPUT_LIMITS = new Set([
  "meta/llama-4-maverick-17b-128e-instruct-maas",
  "meta/llama-4-scout-17b-16e-instruct-maas",
]);

export function piOptions(
  provider: Provider,
  model: Model<Protocol>,
  params: StreamChatParams,
  supportsReasoning: boolean,
  bedrockClaude: boolean,
): SimpleStreamOptions {
  const source = sourceCachePrefix(params);
  const wantsCache = Boolean(params.conversationId || source);
  const cacheSupported = model.api !== "bedrock-converse-stream" || bedrockClaude;
  const reasoning = supportsReasoning && params.reasoning !== "none" ? params.reasoning : undefined;
  return {
    reasoning,
    maxTokens: maxOutputTokensFor(provider, provider === "vertex" && VERTEX_LLAMA_OUTPUT_LIMITS.has(model.id) ? 8192 : undefined),
    cacheRetention: wantsCache && cacheSupported ? "short" : "none",
    disableContinuation: true,
    sessionId: params.conversationId || undefined,
    maxRetries: 0,
    identity: { userAgent: "short" },
    onPayload(raw) {
      const body = record(raw);
      const allowRetention = providerDataRetentionAllowed();
      if (provider === "openai" || provider === "azure" || provider === "xai") {
        if (allowRetention) delete body.store;
        else {
          body.store = false;
          // Even without an explicit effort, always-reasoning models can emit
          // reasoning that the next tool step must replay without stored IDs.
          if (model.reasoning || provider === "xai") {
            const include = Array.isArray(body.include) ? body.include : [];
            if (!include.includes("reasoning.encrypted_content"))
              body.include = [...include, "reasoning.encrypted_content"];
          }
        }
      } else if (provider === "openrouter") {
        if (!allowRetention) body.provider = { ...record(body.provider), data_collection: "deny" };
        body.reasoning = { ...record(body.reasoning), effort: params.reasoning ?? "none" };
      } else if (provider === "vercel" && !allowRetention) {
        body.providerOptions = { gateway: { disallowPromptTraining: true } };
      }
      if (source && (model.api === "anthropic-messages" || bedrockClaude)) {
        addExtractionBreakpoint(body, source, bedrockClaude);
      }
      if (provider === "vertex" && model.api === "anthropic-messages") {
        delete body.model;
        body.anthropic_version = "vertex-2023-10-16";
      }
      return body;
    },
  };
}

// streamSimple fills in the catalog's maxTokens for every API. Mike lets
// most providers choose their own server-side ceiling unless the caller
// supplied one. Anthropic requires max_tokens, and Bedrock Claude otherwise
// uses a small server default.
export function omitDefaultOutputLimit(
  payload: unknown,
  api: Protocol,
  bedrockClaude: boolean,
): void {
  const body = record(payload);
  switch (api) {
    case "anthropic-messages":
      break;
    case "mistral-conversations":
      delete body.maxTokens;
      break;
    case "bedrock-converse-stream":
      if (!bedrockClaude) delete record(body.inferenceConfig).maxTokens;
      break;
    case "google-generative-ai":
    case "google-vertex":
      delete record(body.config).maxOutputTokens;
      break;
    default:
      delete body.max_tokens;
      delete body.max_completion_tokens;
      delete body.max_output_tokens;
  }
}
