import { afterEach, describe, expect, it, vi } from "vitest";
import { streamWithProvider } from "../providers";

function sse(events: unknown[]) {
  return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function responsesRefusal(incomplete: boolean) {
  const text = "I cannot answer that.";
  const item = {
    type: "message",
    id: "msg",
    role: "assistant",
    status: "in_progress",
    content: [],
  };
  const finished = { ...item, content: [{ type: "refusal", refusal: text }], status: "completed" };
  const response = {
    id: "resp",
    model: "gpt-6.1-sol",
    created_at: 0,
    status: incomplete ? "incomplete" : "completed",
    ...(incomplete && { incomplete_details: { reason: "content_filter" } }),
    output: [finished],
    usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
  };
  return sse([
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    {
      type: "response.refusal.delta",
      item_id: "msg",
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: "response.refusal.done",
      item_id: "msg",
      output_index: 0,
      content_index: 0,
      refusal: text,
    },
    { type: "response.output_item.done", output_index: 0, item: finished },
    { type: incomplete ? "response.incomplete" : "response.completed", response },
  ]);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each(["ai-sdk", "pi"])("%s content-filter contract over HTTP 200", (layer) => {
  it.each([
    ["OpenAI refusal", "gpt-6.1-sol", () => responsesRefusal(false), "I cannot answer that."],
    [
      "OpenAI incomplete response",
      "gpt-6.1-sol",
      () => responsesRefusal(true),
      "I cannot answer that.",
    ],
    [
      "Gemini safety filter",
      "gemini-3.8-flash",
      () =>
        sse([
          {
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: "A partial reply" }] },
                finishReason: "SAFETY",
              },
            ],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
          },
        ]),
      "A partial reply",
    ],
    [
      "Gemini blocked prompt",
      "gemini-3.8-flash",
      () =>
        sse([
          {
            promptFeedback: { blockReason: "SAFETY" },
            usageMetadata: { promptTokenCount: 4, totalTokenCount: 4 },
          },
        ]),
      "",
    ],
    [
      "OpenRouter content filter with an upstream finish reason",
      "openrouter/openai/gpt-4o",
      () =>
        sse([{
          id: "c", object: "chat.completion.chunk", created: 0, model: "openai/gpt-4o",
          choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: "content_filter", native_finish_reason: "SAFETY" }],
          usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
        }]),
      "Partial",
    ],
    [
      "compatible content filter",
      "ollama/test",
      () =>
        sse([
          {
            id: "c",
            object: "chat.completion.chunk",
            created: 0,
            model: "test",
            choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: "content_filter" }],
            usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
          },
        ]),
      "Partial",
    ],
  ] as const)("%s", async (_label, model, reply, expectedText) => {
    vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
    vi.stubEnv("MIKE_DESKTOP_MODEL_LAYER", layer);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => reply()),
    );
    const usage = vi.fn();
    const followUp = vi.fn(() => null);
    const answer = await streamWithProvider({
      model,
      systemPrompt: "Fixture",
      messages: [{ role: "user", content: "Fixture" }],
      apiKeys: { openai: "fixture", gemini: "fixture", openrouter: "fixture" },
      callbacks: { onUsage: usage },
      followUp,
    });
    expect(answer.fullText).toBe(expectedText);
    expect(usage).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 4 }),
      "content-filter",
    );
    expect(followUp).not.toHaveBeenCalled();
  });
});
