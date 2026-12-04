import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { BedrockRuntimeClient, type ConverseStreamOutput } from "@aws-sdk/client-bedrock-runtime";
import { NodeHttp2Handler } from "@smithy/node-http-handler";
import { streamWithProvider } from "../providers";
import {
  isSelfServiceProviderRefusal,
  providerFailureLevel,
  providerFailureStatus,
} from "../providerErrors";
import { InvalidApiKeyError } from "../apiKeyErrors";
import * as vertexAuth from "../vertexAuth";
import { createPiAdapter } from "./models";
import { completePiText } from "./index";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("sends a Bedrock key only to its selected AWS region through Smithy's signed transport", async () => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
  vi.stubEnv("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "true");
  vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "https://unrelated.example");
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "unrelated");
  vi.stubEnv("AWS_BEDROCK_SKIP_AUTH", "1");
  const http = vi.spyOn(NodeHttp2Handler.prototype, "handle").mockImplementation(async () => ({
    response: {
      statusCode: 403,
      headers: { "content-type": "application/json", "x-amzn-errortype": "AccessDeniedException" },
      body: Readable.from([Buffer.from(JSON.stringify({ message: "Invalid API key" }))]),
    },
  }));
  const error = await streamWithProvider({
    model: "bedrock/us.anthropic.claude-opus-5-5",
    systemPrompt: "Fixture",
    messages: [{ role: "user", content: "Fixture" }],
    apiKeys: { bedrock: "chosen-key", providerSettings: { bedrock: { region: "eu-west-2" } } },
  }).catch((error) => error);
  expect(http).toHaveBeenCalledOnce();
  const [request] = http.mock.calls[0];
  expect(request.hostname).toBe("bedrock-runtime.eu-west-2.amazonaws.com");
  expect(request.path).toContain("/model/us.anthropic.claude-opus-5-5/converse-stream");
  expect(request.headers.Authorization ?? request.headers.authorization).toBe("Bearer chosen-key");
  expect(error).toBeInstanceOf(InvalidApiKeyError);
  expect(providerFailureStatus(error)).toBe(403);
  expect(providerFailureLevel(error)).toBe("warning");
});

it("keeps a Bedrock ARN in the request path and sends it to the configured credential region", async () => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
  const arn = "arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-opus-5-5";
  const http = vi.spyOn(NodeHttp2Handler.prototype, "handle").mockResolvedValue({
    response: {
      statusCode: 403, headers: { "content-type": "application/json" },
      body: Readable.from([Buffer.from('{"message":"fixture refusal"}')]),
    },
  });
  await expect(streamWithProvider({
    model: "bedrock/" + arn,
    systemPrompt: "Fixture",
    messages: [{ role: "user", content: "Fixture" }],
    apiKeys: { bedrock: "chosen-key", providerSettings: { bedrock: { region: "eu-west-2" } } },
  })).rejects.toThrow();
  expect(http).toHaveBeenCalledOnce();
  const [{ hostname, path }] = http.mock.calls[0];
  expect(decodeURIComponent(path)).toBe("/model/" + arn + "/converse-stream");
  expect(hostname).toBe("bedrock-runtime.eu-west-2.amazonaws.com");
});

it("uses the AWS request retry budget once for a transient Bedrock failure", async () => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
  vi.stubEnv("AWS_MAX_ATTEMPTS", "3");
  vi.spyOn(Math, "random").mockReturnValue(0);
  const http = vi.spyOn(NodeHttp2Handler.prototype, "handle").mockImplementation(async () => ({
    response: {
      statusCode: 503,
      headers: {
        "content-type": "application/json",
        "x-amzn-errortype": "ServiceUnavailableException",
        "retry-after-ms": "1",
      },
      body: Readable.from([Buffer.from('{"message":"Service unavailable"}')]),
    },
  }));
  const error = await streamWithProvider({
    model: "bedrock/us.anthropic.claude-opus-5-5",
    systemPrompt: "Fixture",
    messages: [{ role: "user", content: "Fixture" }],
    apiKeys: { bedrock: "chosen-key", providerSettings: { bedrock: { region: "eu-west-2" } } },
  }).catch((error) => error);
  expect(providerFailureStatus(error)).toBe(503);
  expect(http).toHaveBeenCalledTimes(3);
});

it.each([
  ["invalid_grant", "Invalid JWT Signature.", true],
  ["invalid_grant", "Invalid JWT: Token must be a short-lived token.", false],
  ["access_denied", "Permission denied.", false],
])("classifies Google's token rejection %s / %s", async (code, description, rejectedKey) => {
  const error = Object.assign(new Error("Token request failed"), {
    response: { status: 400, data: { error: code, error_description: description } },
  });
  vi.spyOn(vertexAuth, "vertexAuthClient").mockResolvedValue({
    getAccessToken: vi.fn().mockRejectedValue(error),
  } as unknown as Awaited<ReturnType<typeof vertexAuth.vertexAuthClient>>);
  const wire = vi.fn();
  vi.stubGlobal("fetch", wire);
  const adapter = await createPiAdapter("vertex/gemini-3.8-flash", {
    vertex: JSON.stringify({
      type: "service_account",
      project_id: "fixture-project",
      client_email: "fixture@test.iam.gserviceaccount.com",
      private_key: "-----BEGIN PRIVATE KEY-----fixture",
    }),
    providerSettings: { vertex: { location: "us-central1" } },
  });
  const failure = await completePiText({ user: "Test" }, adapter).catch((error) => error);
  expect(failure instanceof InvalidApiKeyError).toBe(rejectedKey);
  if (rejectedKey) expect(isSelfServiceProviderRefusal(failure)).toBe(true);
  else expect(failure).toBe(error);
  expect(wire).not.toHaveBeenCalled();
});

it("reports Bedrock input, output, cache-read and cache-write tokens from a streamed Converse command", async () => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
  async function* stream(): AsyncGenerator<ConverseStreamOutput> {
    yield { messageStart: { role: "assistant" } };
    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "Done." } } };
    yield { contentBlockStop: { contentBlockIndex: 0 } };
    yield { messageStop: { stopReason: "end_turn" } };
    yield {
      metadata: {
        usage: {
          inputTokens: 7,
          outputTokens: 4,
          cacheReadInputTokens: 10,
          cacheWriteInputTokens: 5,
          totalTokens: 26,
        },
        metrics: { latencyMs: 1 },
      },
    };
  }
  vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(async () => ({
    $metadata: { httpStatusCode: 200 },
    stream: stream(),
  }));
  const onUsage = vi.fn();
  const response = await streamWithProvider({
    model: "bedrock/us.anthropic.claude-opus-5-5",
    messages: [{ role: "user", content: "Fixture" }],
    systemPrompt: "Fixture",
    callbacks: { onUsage },
    apiKeys: { bedrock: "chosen-key", providerSettings: { bedrock: { region: "eu-west-2" } } },
  });
  expect(response.fullText).toBe("Done.");
  expect(onUsage).toHaveBeenCalledWith(
    { inputTokens: 22, outputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 5 },
    "stop",
  );
});
