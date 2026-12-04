import { afterEach, describe, expect, it, vi } from "vitest";
import { createPiAdapter } from "./models";
import { conversation } from "./messages";
import { resetModelRegistryCache } from "../registry";
import * as vertexAuth from "../vertexAuth";
import * as mcpClient from "../../mcp/client";
import type { StreamChatParams, UserApiKeys } from "../types";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetModelRegistryCache();
});

const account = {
  type: "service_account",
  project_id: "fixture-project",
  client_email: "model@test.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----fixture",
};
const keys: UserApiKeys = {
  openai: "openai-fixture",
  claude: "claude-fixture",
  gemini: "gemini-fixture",
  mistral: "mistral-fixture",
  xai: "xai-fixture",
  azure: "azure-fixture",
  "azure-foundry": "foundry-fixture",
  bedrock: "bedrock-fixture",
  vertex: JSON.stringify(account),
  openrouter: "openrouter-fixture",
  vercel: "vercel-fixture",
  "opencode-go": "go-fixture",
  providerSettings: {
    azure: { endpoint: "fixture" },
    "azure-foundry": { endpoint: "fixture" },
    vertex: { location: "us-central1" },
    bedrock: { region: "eu-west-2" },
  },
};
const input = {
  systemPrompt: "Fixture",
  messages: [{ role: "user", content: "Source and question" }],
} as const;

async function request(model: string, apiKeys = keys, changes: Partial<StreamChatParams> = {}) {
  const adapter = await createPiAdapter(model, apiKeys);
  const params = { ...input, messages: [...input.messages], model, apiKeys, ...changes };
  const options = adapter.options(params);
  let generated: unknown;
  const response = await adapter
    .stream(conversation(params, adapter), {
      ...options,
      onPayload: async (raw, target) => {
        generated = (await options.onPayload?.(raw, target)) ?? raw;
        if (adapter.provider === "bedrock")
          throw new Error("Captured Bedrock ConverseStream command before transport.");
        return generated;
      },
    })
    .result();
  expect(generated, response.errorMessage).toBeDefined();
  return { adapter, body: JSON.parse(JSON.stringify(generated)), response };
}

function captureHttp() {
  const http = vi.fn<typeof fetch>(async () =>
    Response.json({ error: { message: "Fixture", code: "invalid_api_key" } }, { status: 401 }),
  );
  vi.stubGlobal("fetch", http);
  return http;
}

describe("Pi requests use the selected provider protocol and account", () => {
  it.each([
    [
      "gpt-6.1-sol",
      "https://api.openai.com/v1/responses",
      "authorization",
      "Bearer openai-fixture",
    ],
    [
      "claude-opus-5-5",
      "https://api.anthropic.com/v1/messages?beta=true",
      "x-api-key",
      "claude-fixture",
    ],
    [
      "gemini-3.8-flash",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
      "x-goog-api-key",
      "gemini-fixture",
    ],
    [
      "azure/gpt-6.1-sol",
      "https://fixture.openai.azure.com/openai/v1/responses?api-version=v1",
      "api-key",
      "azure-fixture",
    ],
    [
      "azure-foundry/anthropic:prod",
      "https://fixture.services.ai.azure.com/anthropic/v1/messages?beta=true",
      "x-api-key",
      "foundry-fixture",
    ],
    [
      "azure-foundry/openai:prod",
      "https://fixture.services.ai.azure.com/openai/v1/chat/completions",
      "api-key",
      "foundry-fixture",
    ],
    ["xai/grok-4.3", "https://api.x.ai/v1/responses", "authorization", "Bearer xai-fixture"],
    [
      "mistral-large-4",
      "https://api.mistral.ai/v1/chat/completions",
      "authorization",
      "Bearer mistral-fixture",
    ],
    [
      "openrouter/openai/gpt-4o",
      "https://openrouter.ai/api/v1/chat/completions",
      "authorization",
      "Bearer openrouter-fixture",
    ],
    [
      "vercel/openai/gpt-6.1-sol",
      "https://ai-gateway.vercel.sh/v1/messages?beta=true",
      "x-api-key",
      "vercel-fixture",
    ],
    [
      "opencode-go/glm-5",
      "https://opencode.ai/zen/go/v1/chat/completions",
      "authorization",
      "Bearer go-fixture",
    ],
    [
      "opencode-go/minimax-m2.7",
      "https://opencode.ai/zen/go/v1/messages?beta=true",
      "x-api-key",
      "go-fixture",
    ],
  ])("%s", async (id, url, header, key) => {
    const http = captureHttp();
    vi.stubEnv("AZURE_OPENAI_BASE_URL", "https://unrelated.example");
    await request(id);
    const [input, init] = http.mock.calls[0];
    expect(String(input)).toBe(url);
    expect(new Headers(init?.headers).get(header)).toBe(key);
  });

  it.each([
    ["gemini-3.8-flash", "publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse"],
    ["anthropic:claude-opus-5-5", "publishers/anthropic/models/claude-opus-5-5:streamRawPredict"],
    ["openai:meta/llama", "endpoints/openapi/chat/completions"],
    ["meta/llama-4-maverick-17b-128e-instruct-maas", "endpoints/openapi/chat/completions"],
  ])("authenticates Vertex %s with the chosen service account", async (id, path) => {
    const http = captureHttp();
    const auth = { getAccessToken: vi.fn().mockResolvedValue({ token: "project-token" }) };
    vi.spyOn(vertexAuth, "vertexAuthClient").mockResolvedValue(
      auth as unknown as Awaited<ReturnType<typeof vertexAuth.vertexAuthClient>>,
    );
    const { body } = await request("vertex/" + id);
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/fixture-project/locations/us-central1/" +
        path,
    );
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer project-token");
    expect(new Headers(init?.headers).get("x-goog-api-key")).toBeNull();
    if (id === "meta/llama-4-maverick-17b-128e-instruct-maas") expect(body.max_tokens).toBe(8192);
    if (id.startsWith("anthropic:")) {
      expect(body.anthropic_version).toBe("vertex-2023-10-16");
      expect(body.model).toBeUndefined();
    }
  });

  it.each([
    ["eu", "aiplatform.eu.rep.googleapis.com"],
    ["us", "aiplatform.us.rep.googleapis.com"],
    ["global", "aiplatform.googleapis.com"],
  ])("uses the %s Vertex hostname for Gemini", async (location, host) => {
    const http = captureHttp();
    const auth = { getAccessToken: vi.fn().mockResolvedValue({ token: "project-token" }) };
    vi.spyOn(vertexAuth, "vertexAuthClient").mockResolvedValue(
      auth as unknown as Awaited<ReturnType<typeof vertexAuth.vertexAuthClient>>,
    );
    await request("vertex/gemini-3.8-flash", {
      ...keys, providerSettings: { vertex: { location } },
    });
    expect(String(http.mock.calls[0][0])).toBe(
      `https://${host}/v1/projects/fixture-project/locations/${location}/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse`,
    );
  });

  it("keeps simultaneous Azure keys with their own resource, even with ambient credentials", async () => {
    const http = captureHttp();
    await Promise.all(
      ["first", "second"].map((tenant) =>
        request("azure/gpt-6.1-sol", {
          azure: tenant + "-key",
          providerSettings: { azure: { endpoint: tenant } },
        }),
      ),
    );
    expect(
      http.mock.calls
        .map(([url, init]) => [
          new URL(String(url)).hostname,
          new Headers(init?.headers).get("api-key"),
        ])
        .sort(),
    ).toEqual([
      ["first.openai.azure.com", "first-key"],
      ["second.openai.azure.com", "second-key"],
    ]);
  });

  it("sends no Authorization to a keyless configured model and honors max_completion_tokens", async () => {
    vi.stubEnv(
      "MIKE_MODEL_CONFIG_JSON",
      JSON.stringify({
        models: [
          {
            id: "offline",
            provider: "openai-compatible",
            location: "local",
            baseUrl: "http://127.0.0.1:12001/v1",
            apiModel: "local-name",
            maxTokensField: "max_completion_tokens",
            replayReasoning: true,
          },
        ],
      }),
    );
    vi.stubEnv("LLM_MAX_OUTPUT_TOKENS", "1500");
    const http = captureHttp();
    const { adapter, body } = await request("offline");
    expect(adapter.replayReasoning).toBe(true);
    expect(adapter.tolerateTextToolCalls).toBe(true);
    expect(new Headers(http.mock.calls[0][1]?.headers).get("authorization")).toBeNull();
    expect(body).toMatchObject({ model: "local-name", max_completion_tokens: 1500 });
    expect(body.max_tokens).toBeUndefined();
  });

  it("sends a saved custom endpoint only through the public-address guard", async () => {
    const plainFetch = captureHttp();
    const guarded = vi.spyOn(mcpClient, "guardedFetch").mockImplementation(async () =>
      Response.json({ error: { message: "Fixture" } }, { status: 401 }),
    );
    const { body } = await request("custom/model", {
      custom: "custom-fixture",
      providerSettings: { custom: { baseUrl: "https://llm.example.com/v1" } },
    });
    expect(guarded).toHaveBeenCalledOnce();
    const [url, init] = guarded.mock.calls[0];
    expect(String(url)).toBe("https://llm.example.com/v1/chat/completions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer custom-fixture");
    expect(body.model).toBe("model");
    expect(plainFetch).not.toHaveBeenCalled();
  });

  it("rejects unsupported OpenCode models before transport", async () => {
    const http = captureHttp();
    await expect(request("opencode-go/unsupported")).rejects.toThrow(/requires a protocol/);
    expect(http).not.toHaveBeenCalled();
  });
});

describe("Pi provider payload options", () => {
  it.each(["gpt-6.1-sol", "azure/gpt-6.1-sol", "xai/grok-4.3"])(
    "applies the Responses retention choice to %s",
    async (model) => {
      captureHttp();
      const { body } = await request(model, keys, {
        reasoning: "high",
        conversationId: "conversation",
      });
      expect(body.store).toBe(false);
      expect(body.include).toContain("reasoning.encrypted_content");
      if (!model.startsWith("xai")) expect(body.prompt_cache_key).toBe("conversation");
      vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
      expect((await request(model)).body).not.toHaveProperty("store");
    },
  );

  it.each([
    ["openrouter/openai/gpt-4o", "provider", { data_collection: "deny" }],
    ["vercel/openai/gpt-6.1-sol", "providerOptions", { gateway: { disallowPromptTraining: true } }],
  ] as const)("restricts upstreams on %s", async (model, field, expected) => {
    captureHttp();
    expect((await request(model)).body[field]).toEqual(expected);
    vi.stubEnv("LLM_PROVIDER_DATA_RETENTION", "allow");
    expect((await request(model)).body).not.toHaveProperty(field);
  });

  it.each(["gpt-6.1-sol", "azure/gpt-6.1-sol"])(
    "requests encrypted reasoning for stateless tool replay on %s with default effort",
    async (id) => {
      captureHttp();
      const { body } = await request(id);
      expect(body.store).toBe(false);
      expect(body.include).toContain("reasoning.encrypted_content");
    },
  );

  it.each(["azure/gpt-4o", "azure/gpt-4.1-nano", "azure/gpt-5-chat-latest"])(
    "omits unsupported reasoning fields for %s",
    async (id) => {
      captureHttp();
      const { adapter, body } = await request(id, keys, { reasoning: "high" });
      expect(adapter.supportsReasoning).toBe(false);
      expect(body).not.toHaveProperty("reasoning");
      expect(body).not.toHaveProperty("include");
    },
  );

  it.each(["xai/grok-4.20-0309-reasoning", "xai/grok-4.20-non-reasoning"])(
    "leaves %s at its fixed effort and requests encrypted content for stateless replay",
    async (id) => {
      captureHttp();
      const { body } = await request(id, keys, { reasoning: "high" });
      expect(body).not.toHaveProperty("reasoning");
      expect(body.include).toEqual(["reasoning.encrypted_content"]);
    },
  );

  it("sends the selected reasoning level on Claude, Gemini and Mistral", async () => {
    const http = captureHttp();
    const high = { reasoning: "high" } as const;
    expect((await request("claude-opus-5-5", keys, high)).body.output_config.effort).toBe("high");
    expect(
      (await request("gemini-3.8-flash", keys, high)).body.config.thinkingConfig.thinkingLevel,
    ).toBe("HIGH");
    await request("mistral-medium-3-5", keys, high);
    expect(JSON.parse(String(http.mock.lastCall?.[1]?.body)).reasoning_effort).toBe("high");
    await request("mistral-small-2603", keys, { reasoning: "none" });
    expect(JSON.parse(String(http.mock.lastCall?.[1]?.body)).reasoning_effort).toBe("none");
    expect((await request("opencode-go/glm-5", keys, high)).body).not.toHaveProperty(
      "reasoning_effort",
    );
  });

  it.each([true, false])(
    "replays stored configured-model reasoning only when explicitly enabled (%s)",
    async (replayReasoning) => {
      captureHttp();
      vi.stubEnv(
        "MIKE_MODEL_CONFIG_JSON",
        JSON.stringify({
          models: [
            {
              id: "reasoning-fixture",
              location: "local",
              provider: "openai-compatible",
              baseUrl: "http://localhost:8080/v1",
              replayReasoning,
            },
          ],
        }),
      );
      const { body } = await request("reasoning-fixture", keys, {
        messages: [
          { role: "user", content: "Start" },
          { role: "assistant", content: "Answer", reasoning: "Stored thought" },
          { role: "user", content: "Next" },
        ],
      });
      const turn = body.messages.find((m: { role: string }) => m.role === "assistant");
      expect(turn.reasoning_content).toBe(replayReasoning ? "Stored thought" : undefined);
      expect(turn.content).toBe("Answer");
    },
  );

  it("retains the Bedrock routing ARN and Vertex release id with the underlying Claude output cap", async () => {
    const arn = "arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-opus-5-5";
    const { body: bedrock } = await request("bedrock/" + arn, keys, { reasoning: "high" });
    expect(bedrock).toMatchObject({ modelId: arn, inferenceConfig: { maxTokens: 128000 } });
    const haiku = await request("bedrock/us.anthropic.claude-haiku-4-5", keys, { reasoning: "none" });
    expect(haiku.body.inferenceConfig.maxTokens).toBe(64000);

    const http = captureHttp();
    vi.spyOn(vertexAuth, "vertexAuthClient").mockResolvedValue({
      getAccessToken: vi.fn().mockResolvedValue({ token: "project-token" }),
    } as unknown as Awaited<ReturnType<typeof vertexAuth.vertexAuthClient>>);
    const id = "claude-opus-5-5@20260101";
    const { body: vertex } = await request("vertex/" + id, keys, { reasoning: "high" });
    expect(vertex.max_tokens).toBe(128000);
    expect(http.mock.calls[0][0]).toContain("/publishers/anthropic/models/" + id + ":streamRawPredict");
  });

  it("places Anthropic and supported Bedrock cache points at the extraction prefix", async () => {
    captureHttp();
    const options = { sourcePrefixLength: 6 };
    const claude = await request("claude-opus-5-5", keys, options);
    expect(claude.body.messages[0].content).toEqual([
      { type: "text", text: "Source", cache_control: { type: "ephemeral" } },
      { type: "text", text: " and question" },
    ]);
    const bedrock = await request("bedrock/us.anthropic.claude-opus-5-5", keys, options);
    expect(bedrock.body.messages[0].content).toEqual([
      { text: "Source" },
      { cachePoint: { type: "default" } },
      { text: " and question" },
    ]);
    expect(bedrock.body.inferenceConfig.maxTokens).toBe(128000);
    const nova = await request("bedrock/amazon.nova-pro-v1:0", keys, options);
    expect(JSON.stringify(nova.body)).not.toContain("cachePoint");
    expect(nova.body.inferenceConfig).not.toHaveProperty("maxTokens");
  });
});
