import { afterEach, expect, it } from "vitest";
import * as Sentry from "@sentry/node";
import { streamAiSdk } from "../llm/aiSdk";
import {
  AssistantStreamAskInputsPause,
  callStep,
  config,
  makeModel,
  TOOLS,
} from "../llm/__tests__/mockLanguageModel";
import { parseTextToolCalls } from "../llm/toolCallParsing";
import { AppError } from "../appError";
import { isReported, reportError, resetSentryForTests, scrubEvent } from "./sentry";

afterEach(async () => {
  await Sentry.close();
});

it("drops logged model bodies and positional content from real console envelopes", async () => {
  const events: Sentry.Event[] = [];
  resetSentryForTests("community");
  Sentry.init({
    dsn: "https://test@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.captureConsoleIntegration({ levels: ["error"] })],
    beforeSend: scrubEvent,
    // Real event preparation and console integration, with no network transport.
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === "event") events.push(payload as Sentry.Event);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  const previous = process.env.DEBUG_LLM_TOOL_CALLS;
  process.env.DEBUG_LLM_TOOL_CALLS = "1";
  try {
    expect(() => parseTextToolCalls(
      '<tool_call>{"SYNTHETIC_PRIVATE_CLAUSE": 1:2}</tool_call>', 1,
    )).toThrow();
    console.error("[probe] failed", "SYNTHETIC_POSITIONAL_CONTENT");
    console.error("person@example.test", {
      error: new Error("Request to https://internal.firm.example/api/projects failed"),
    });
    expect(await Sentry.flush(2000)).toBe(true);
    expect(events).toHaveLength(3);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("SYNTHETIC_PRIVATE_CLAUSE");
    expect(serialized).not.toContain("SYNTHETIC_POSITIONAL_CONTENT");
    expect(serialized).not.toContain("person@example.test");
    expect(serialized).not.toContain("internal.firm.example");
    expect(events[0]?.message).toBe("[openai-compatible] unrecoverable textual tool call");
    expect(events[1]?.message).toBe("[probe] failed");
    expect(events[2]?.fingerprint).toEqual(["console", "[email]", "Error"]);
  } finally {
    if (previous === undefined) delete process.env.DEBUG_LLM_TOOL_CALLS;
    else process.env.DEBUG_LLM_TOOL_CALLS = previous;
  }
});

it.each(["pause", "failure"] as const)("keeps only the owner's event for a tool %s", async (outcome) => {
  // Deliberately install the integration excluded by production. Its early
  // capture must be suppressed even for a wrapped failure.
  const captured: Sentry.ErrorEvent[] = [];
  const sent: Sentry.Event[] = [];
  resetSentryForTests("community", { initialized: true });
  Sentry.init({
    dsn: "https://test@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.vercelAIIntegration(), Sentry.linkedErrorsIntegration()],
    beforeSend: (event, hint) => {
      captured.push(event);
      return scrubEvent(event, hint);
    },
    transport: () => ({
      send: async (envelope) => {
        for (const [header, payload] of envelope[1]) {
          if (header.type === "event") sent.push(payload as Sentry.Event);
        }
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
  const error = outcome === "pause"
    ? new AssistantStreamAskInputsPause()
    : new Error("tool", { cause: new Error("underlying") });
  const model = await makeModel([callStep("c1", "read_document", { doc_id: "d" })]);
  await expect(
    streamAiSdk(
      {
        model: "m",
        systemPrompt: "S",
        messages: [{ role: "user", content: "go" }],
        tools: TOOLS,
        runTools: async () => {
          throw error;
        },
      },
      config(model),
    ),
  ).rejects.toBe(error);
  expect(isReported(error)).toBe(true);
  if (outcome === "failure") {
    reportError(new AppError("chat.stream_failed", "Model stream failed", { cause: error }));
  }
  expect(await Sentry.flush(2000)).toBe(true);
  expect(captured.some(event => event.exception?.values?.at(-1)?.mechanism?.handled === false)).toBe(true);
  expect(sent.map(event => event.tags?.error_kind)).toEqual(
    outcome === "pause" ? [] : ["chat.stream_failed"],
  );
});
