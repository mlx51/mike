import { expect, it } from "vitest";
import { capturePiTransport } from "./errors";
import {
  providerFailureKind,
  providerFailureLevel,
  providerFailureResponse,
  toProviderStreamError,
} from "../providerErrors";

it.each([
  [401, "invalid_api_key", "chat.provider_rejected"],
  [403, "model_not_found", "chat.provider_rejected"],
  [429, "rate_limit_exceeded", "chat.provider_rate_limited"],
  [429, "insufficient_quota", "chat.provider_out_of_credits"],
  [400, "unsupported_value", "chat.stream_failed"],
  [500, "server_error", "chat.provider_unavailable"],
] as const)("preserves %i %s after Pi normalizes the response", async (status, code, kind) => {
  const body = JSON.stringify({ error: { code } });
  const capture = capturePiTransport(async () => new Response(body, { status }), "openai");
  const response = await capture.fetch("https://unused.invalid");
  expect(await response.text()).toBe(body);
  const raw = capture.failure("Provider request failed");
  expect(providerFailureResponse(raw)).toEqual({ status, body });
  const error = toProviderStreamError(raw, {
    label: "OpenAI",
    modelId: "model",
    keySource: "user",
  });
  expect(providerFailureKind(error)).toBe(kind);
  if (status === 401) {
    expect(providerFailureLevel(error)).toBe("warning");
    expect(
      providerFailureLevel(
        toProviderStreamError(raw, { label: "OpenAI", modelId: "model", keySource: "deployment" }),
      ),
    ).toBe("error");
  }
});

it("keeps the socket error even when the provider emits a generic connection failure", async () => {
  const socket = Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" });
  const capture = capturePiTransport(async () => {
    throw socket;
  }, "openai");
  await expect(capture.fetch("https://unused.invalid")).rejects.toBe(socket);
  expect(providerFailureKind(capture.failure("Connection error"))).toBe(
    "chat.provider_unavailable",
  );
});
