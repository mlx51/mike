import type {
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import {
  azureClientTarget,
  azureCredentials,
  azureFoundryCredentials,
  bedrockCredentials,
  bedrockServiceUrl,
  customEndpointCredentials,
  vertexCredentials,
} from "../cloudProviders";
import {
  azureDeploymentName,
  azureFoundryDeploymentName,
  bedrockModelId,
  customEndpointModelId,
  isAzureFoundryClaudeDeployment,
  isOpenCodeGoChatCompletionsModel,
  isOpenCodeGoMessagesModel,
  openCodeGoModelId,
  openRouterModelId,
  reasoningLevelsForModel,
  vercelModelId,
  vertexModelId,
  vertexModelProtocol,
  xaiModelId,
} from "../models";
import { InvalidApiKeyError } from "../apiKeyErrors";
import { modelFetch } from "../modelFetch";
import {
  bedrockModelSupportsCachePoint,
  configuredModelKeySource,
  configuredModelOrThrow,
  customEndpointFetch,
  keyNotConfigured,
  keySourceFor,
  ollamaAuthHeaders,
  ollamaBaseUrl,
  ollamaModelName,
  OPENCODE_GO_BASE_URL,
  OPENROUTER_BASE_URL,
  requiredKey,
  routerKey,
  ROUTER_LABELS,
  unsupportedOpenCodeGoModel,
  validateProviderModel,
  VERCEL_GATEWAY_BASE_URL,
} from "../providerConfig";
import { ProviderConfigurationError, type ProviderKeySource } from "../providerErrors";
import { apiKeyForConfiguredModel, tolerateTextToolCalls } from "../registry";
import type { Provider, StreamChatParams, UserApiKeys } from "../types";
import { vertexAuthClient } from "../vertexAuth";
import { omitDefaultOutputLimit, piOptions } from "./options";
import { piProtocol, type Protocol } from "./runtime";

export { preloadPiProvider } from "./runtime";

export type PiAdapter = {
  provider: Provider;
  modelId: string;
  label: string;
  model: Model<string>;
  keySource?: ProviderKeySource;
  replayReasoning?: boolean;
  tolerateTextToolCalls?: boolean;
  courtlistenerCitationReminder?: boolean;
  supportsReasoning?: boolean;
  fetch?: typeof fetch;
  options(params: StreamChatParams): SimpleStreamOptions;
  stream(context: Context, options: SimpleStreamOptions): AssistantMessageEventStream;
};

type Target = {
  api: Protocol;
  label: string;
  id: string;
  baseUrl: string;
  key: string | null;
  catalog: string;
  reasoning?: boolean;
  keySource?: ProviderKeySource;
  headers?: Record<string, string | null>;
  env?: Record<string, string>;
  fetch?: typeof fetch;
  replay?: boolean;
  tolerate?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
};

function withoutV1(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

async function vertexTarget(model: string, keys?: UserApiKeys): Promise<Target> {
  const credentials = vertexCredentials(keys);
  if (!credentials)
    throw keyNotConfigured(
      "Google Vertex AI",
      "Set GOOGLE_VERTEX_CREDENTIALS_JSON and GOOGLE_VERTEX_LOCATION.",
    );
  const { project, location } = credentials;
  let host = `${location}-aiplatform.googleapis.com`;
  if (location === "global") host = "aiplatform.googleapis.com";
  if (location === "eu" || location === "us") host = `aiplatform.${location}.rep.googleapis.com`;
  const root = `https://${host}/v1/projects/${project}/locations/${location}`;
  const id = vertexModelId(model);
  const protocol = vertexModelProtocol(model);
  const auth = await vertexAuthClient(credentials);
  const url =
    protocol === "maas"
      ? `${root}/endpoints/openapi/chat/completions`
      : protocol === "anthropic"
        ? `${root}/publishers/anthropic/models/${id}:streamRawPredict`
        : `${root}/publishers/google/models/${id}:streamGenerateContent?alt=sse`;
  return {
    api:
      protocol === "maas"
        ? "openai-completions"
        : protocol === "anthropic"
          ? "anthropic-messages"
          : "google-vertex",
    catalog: protocol === "anthropic" ? "anthropic" : "google-vertex",
    label: "Google Vertex AI",
    id,
    baseUrl: root,
    reasoning: protocol !== "maas",
    // Pi's API-key client avoids all project-wide ADC lookups. Only Mike's
    // selected account token reaches the regional project URL below.
    key: "vertex-service-account",
    fetch: async (_input, init) => {
      const { token } = await auth.getAccessToken().catch((error: unknown) => {
        // Google returns invalid_grant for both bad credentials and clock
        // problems. Only a rejected signing key is a bad-key user action.
        const response = (
          error as {
            response?: { status?: number; data?: { error?: string; error_description?: string } };
          } | null
        )?.response;
        if (
          response?.status === 400 &&
          response.data?.error === "invalid_grant" &&
          /^invalid jwt signature\.?$/i.test(response.data.error_description ?? "")
        ) {
          throw new InvalidApiKeyError("Google Vertex AI", { cause: error });
        }
        throw error;
      });
      if (!token)
        throw new ProviderConfigurationError(
          "Google Vertex AI could not authenticate this service account.",
        );
      const headers = new Headers(init?.headers);
      headers.delete("x-goog-api-key");
      headers.delete("x-api-key");
      headers.set("authorization", `Bearer ${token}`);
      return modelFetch(url, { ...init, headers, redirect: "error" });
    },
  };
}

async function selectTarget(
  provider: Provider,
  model: string,
  keys?: UserApiKeys,
): Promise<Target> {
  switch (provider) {
    case "claude":
      return {
        api: "anthropic-messages",
        catalog: "anthropic",
        id: model,
        label: "Claude",
        key: requiredKey("Anthropic", "ANTHROPIC_API_KEY", keys?.claude),
        baseUrl: withoutV1(process.env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com"),
      };
    case "openai":
      return {
        api: "openai-responses",
        catalog: "openai",
        id: model,
        label: "OpenAI",
        key: requiredKey("OpenAI", "OPENAI_API_KEY", keys?.openai),
        baseUrl: process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1",
      };
    case "gemini":
      return {
        api: "google-generative-ai",
        catalog: "google",
        id: model,
        label: "Gemini",
        key: requiredKey("Gemini", "GEMINI_API_KEY", keys?.gemini),
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      };
    case "mistral":
      return {
        api: "mistral-conversations",
        catalog: "mistral",
        id: model,
        label: "Mistral",
        key: requiredKey("Mistral", "MISTRAL_API_KEY", keys?.mistral),
        baseUrl: "https://api.mistral.ai",
      };
    case "xai": {
      const id = xaiModelId(model);
      return {
        api: "openai-responses",
        catalog: "xai",
        id,
        // Grok 4.20 exposes separate reasoning and non-reasoning deployments.
        // Neither variant accepts a per-request effort.
        reasoning: /^grok-4\.20(?:-\d{4})?-(?:non-)?reasoning$/.test(id) ? false : undefined,
        label: "xAI",
        key: requiredKey("xAI", "XAI_API_KEY", keys?.xai),
        baseUrl: "https://api.x.ai/v1",
      };
    }
    case "openrouter":
      return {
        api: "openai-completions",
        catalog: "openrouter",
        id: openRouterModelId(model),
        label: ROUTER_LABELS[provider],
        key: routerKey(provider, keys),
        baseUrl: OPENROUTER_BASE_URL,
        headers: {
          "x-title": "Mike",
          ...(process.env.FRONTEND_URL ? { "http-referer": process.env.FRONTEND_URL } : {}),
        },
      };
    case "vercel":
      return {
        api: "anthropic-messages",
        catalog: "vercel-ai-gateway",
        id: vercelModelId(model),
        label: ROUTER_LABELS[provider],
        key: routerKey(provider, keys),
        baseUrl: withoutV1(VERCEL_GATEWAY_BASE_URL || "https://ai-gateway.vercel.sh"),
      };
    case "opencode-go": {
      const messages = isOpenCodeGoMessagesModel(model);
      if (!messages && !isOpenCodeGoChatCompletionsModel(model))
        throw unsupportedOpenCodeGoModel(model);
      return {
        api: messages ? "anthropic-messages" : "openai-completions",
        catalog: provider,
        id: openCodeGoModelId(model),
        key: routerKey(provider, keys),
        label: ROUTER_LABELS[provider],
        reasoning: false,
        baseUrl: messages ? withoutV1(OPENCODE_GO_BASE_URL) : OPENCODE_GO_BASE_URL,
      };
    }
    case "bedrock": {
      const config = bedrockCredentials(keys);
      if (!config)
        throw keyNotConfigured(
          "Amazon Bedrock",
          "Set AWS_BEARER_TOKEN_BEDROCK and BEDROCK_AWS_REGION.",
        );
      if (
        process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS !== "true" &&
        (process.env.AWS_ENDPOINT_URL || process.env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME)
      ) {
        throw new ProviderConfigurationError(
          "The desktop Bedrock endpoint must use the region configured in Model Providers.",
        );
      }
      return {
        api: "bedrock-converse-stream",
        catalog: "amazon-bedrock",
        id: bedrockModelId(model),
        label: "Amazon Bedrock",
        key: config.apiKey,
        baseUrl: bedrockServiceUrl("bedrock-runtime", config.region),
        env: { AWS_REGION: config.region, AWS_BEDROCK_SKIP_AUTH: "0" },
      };
    }
    case "azure": {
      const config = azureCredentials(keys);
      if (!config)
        throw keyNotConfigured("Azure OpenAI", "Set AZURE_API_KEY and AZURE_OPENAI_ENDPOINT.");
      const id = azureDeploymentName(model);
      const baseUrl = withoutV1(azureClientTarget(config.endpoint).baseURL) + "/v1";
      return {
        api: "azure-openai-responses",
        catalog: "azure",
        id,
        label: "Azure OpenAI",
        key: config.apiKey,
        baseUrl,
        env: {
          AZURE_OPENAI_BASE_URL: baseUrl,
          AZURE_OPENAI_API_VERSION: "v1",
          AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${id}=${id}`,
        },
      };
    }
    case "azure-foundry": {
      const config = azureFoundryCredentials(keys);
      if (!config)
        throw keyNotConfigured(
          "Azure AI Foundry",
          "Set AZURE_FOUNDRY_API_KEY and AZURE_FOUNDRY_ENDPOINT.",
        );
      const claude = isAzureFoundryClaudeDeployment(model);
      return {
        api: claude ? "anthropic-messages" : "openai-completions",
        catalog: claude ? "anthropic" : "azure",
        id: azureFoundryDeploymentName(model),
        label: "Azure AI Foundry",
        key: config.apiKey,
        reasoning: claude,
        baseUrl: config.endpoint + (claude ? "/anthropic" : "/openai/v1"),
        headers: claude ? undefined : { "api-key": config.apiKey },
      };
    }
    case "vertex":
      return vertexTarget(model, keys);
    case "custom": {
      const config = customEndpointCredentials(keys);
      if (!config)
        throw new ProviderConfigurationError(
          "OpenAI-compatible endpoint is not configured. Add an API key and base URL in Settings → API Keys.",
        );
      return {
        api: "openai-completions",
        catalog: "custom",
        id: customEndpointModelId(model),
        label: "OpenAI-compatible endpoint",
        key: config.apiKey,
        baseUrl: config.baseUrl,
        fetch: customEndpointFetch,
        reasoning: false,
      };
    }
    case "openai-compatible": {
      const config = configuredModelOrThrow(model);
      if (config.apiKeyProvider && keys?.disabledProviders?.includes(config.apiKeyProvider)) {
        throw new ProviderConfigurationError(
          "This model provider is turned off. Turn it on in Settings → API Keys or select another model.",
        );
      }
      return {
        api: "openai-completions",
        catalog: provider,
        id: config.apiModel ?? model,
        label: config.label || model,
        key: apiKeyForConfiguredModel(config, keys),
        baseUrl: config.baseUrl,
        reasoning: false,
        tolerate: tolerateTextToolCalls(config),
        replay: config.replayReasoning,
        maxTokensField: config.maxTokensField,
        keySource: configuredModelKeySource(config, keys),
      };
    }
    case "ollama":
      return {
        api: "openai-completions",
        catalog: "ollama",
        id: ollamaModelName(model),
        label: "Ollama",
        key: process.env.OLLAMA_API_KEY?.trim() || null,
        headers: ollamaAuthHeaders(),
        baseUrl: ollamaBaseUrl(),
        reasoning: false,
        tolerate: true,
        keySource: "deployment",
      };
  }
}

export async function createPiAdapter(id: string, keys?: UserApiKeys): Promise<PiAdapter> {
  const provider = validateProviderModel(id, keys);
  const target = await selectTarget(provider, id, keys);
  const {
    model: published,
    implementation,
    normalizeContext,
  } = await piProtocol(target.api, target.catalog, target.id);
  const compatible = target.api === "openai-completions";
  const bedrockClaude = provider === "bedrock" && bedrockModelSupportsCachePoint(target.id);
  // Pi uses a model ARN as a region override when constructing its AWS client.
  // Use the resource name for model capabilities, then send the complete ARN
  // in ConverseStream so requests still go to the region paired with the key.
  const bedrockArn = provider === "bedrock" && target.id.startsWith("arn:") ? target.id : undefined;
  // Azure catalog entries describe model capabilities. For a deployment name
  // outside the catalog, use the same reasoning families as the Responses SDK.
  const reasoning = target.reasoning ?? published?.reasoning ?? (
    provider !== "azure" ||
    /^(?:o\d+(?:-|$)|gpt-(?:[5-9]|\d{2,})(?!-chat)(?:[.-]|$))/.test(target.id)
  );
  const model: Model<Protocol> = {
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 4096,
    input: ["text"],
    ...published,
    id: bedrockArn?.split("/").at(-1) ?? target.id,
    name: published?.name || target.id,
    api: target.api,
    reasoning,
    provider: target.catalog,
    baseUrl: target.baseUrl,
    // A Mike call carries one effort for the step. Do not inject Pi's
    // in-transcript effort changes or tool-addition placeholders into history.
    ...(target.api === "anthropic-messages" && {
      compat: {
        ...published?.compat,
        supportsMidConvoEffort: false,
        supportsMidConvoToolChanges: false,
      },
    }),
    ...(provider === "mistral" &&
      reasoningLevelsForModel(id).length === 2 && {
        reasoning: true,
        thinkingLevelMap: { off: "none", high: "high" },
      }),
    // Compatible servers need Mike's own schema validation, and may not support
    // OpenAI's developer role, strict tools, or persistent storage options.
    ...(compatible && {
      compat: {
        ...published?.compat,
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsStrictMode: false,
        maxTokensField: target.maxTokensField ?? "max_tokens",
      },
    }),
  };
  const baseFetch = target.fetch ?? modelFetch;
  const keySource =
    target.keySource ??
    (provider === "ollama" || provider === "openai-compatible"
      ? "deployment"
      : keySourceFor(keys, provider));
  return {
    provider,
    modelId: id,
    label: target.label,
    model,
    keySource,
    supportsReasoning: model.reasoning,
    replayReasoning: target.replay,
    tolerateTextToolCalls: target.tolerate,
    courtlistenerCitationReminder: provider === "openai" || provider === "azure",
    fetch: baseFetch,
    options: (params) => ({
      ...piOptions(provider, model, params, model.reasoning, bedrockClaude),
      // Pi's compatible client requires a nonempty credential at construction.
      // Suppress its Authorization header for keyless local deployments.
      apiKey: target.key || "keyless",
      headers: { ...target.headers, ...(!target.key && { authorization: null }) },
      env: target.env,
    }),
    stream: (context, options) =>
      implementation.streamSimple(model, normalizeContext(context), {
        ...options,
        ...(provider !== "bedrock" && { fetch: options.fetch ?? baseFetch }),
        onPayload: (payload, targetModel) => {
          if (bedrockArn && payload && typeof payload === "object" && "modelId" in payload)
            payload.modelId = bedrockArn;
          if (options.maxTokens === undefined)
            omitDefaultOutputLimit(payload, target.api, bedrockClaude);
          return options.onPayload?.(payload, targetModel) ?? payload;
        },
      }),
  };
}
