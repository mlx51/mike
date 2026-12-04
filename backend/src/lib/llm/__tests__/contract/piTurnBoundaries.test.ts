import { afterEach, expect, it, vi } from "vitest";
import { streamPi } from "../../pi";
import { completeWithProvider, streamWithProvider } from "../../providers";
import type { StreamChatParams } from "../../types";
import { scriptedPi } from "./piDriver";
import { okRunTools, TOOLS } from "../mockLanguageModel";

const params: StreamChatParams = {
  model: "fixture", systemPrompt: "S", messages: [{ role: "user", content: "Question" }], tools: TOOLS,
};
const tool = (id: string, doc: string) => ({ id, name: "read_document", args: { doc_id: doc } });

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each(["structured", "prose"] as const)("keeps a length-limited %s response terminal", async format => {
  const runTools = vi.fn(okRunTools);
  const onToolCallStart = vi.fn();
  const onStopNotice = vi.fn();
  const first = format === "prose"
    ? { end: "length" as const, text: 'Looking. <tool_call>{"name":"read_document","arguments":{"doc_id":"partial' }
    : { end: "length" as const, calls: [tool("a", "partial")] };
  const { adapter, requests } = await scriptedPi([first, { text: "Incorrect extra turn" }], { tolerateTextToolCalls: true });
  const result = await streamPi({ ...params, runTools, callbacks: { onToolCallStart, onStopNotice } }, adapter);
  expect(runTools).not.toHaveBeenCalled();
  // The chat engine can start delegated work directly in onToolCallStart.
  expect(onToolCallStart).not.toHaveBeenCalled();
  expect(onStopNotice).toHaveBeenCalledOnce();
  expect(result.fullText).toContain("output limit");
  expect(requests).toHaveLength(1);
});

it("does not announce or execute a call the provider emits despite tool_choice=none", async () => {
  const runTools = vi.fn(okRunTools);
  const onToolCallStart = vi.fn();
  const onToolInputStart = vi.fn();
  const { adapter } = await scriptedPi([{ calls: [tool("ignored", "d")] }]);
  await streamPi({ ...params, runTools, maxIterations: 1, finishWithoutToolsOnLastStep: true,
    callbacks: { onToolCallStart, onToolInputStart } }, adapter);
  expect(runTools).not.toHaveBeenCalled();
  expect(onToolCallStart).not.toHaveBeenCalled();
  expect(onToolInputStart).not.toHaveBeenCalled();
});

it("rejects an ambiguous parallel batch before any execution callback", async () => {
  const runTools = vi.fn(okRunTools);
  const onToolCallStart = vi.fn();
  const { adapter } = await scriptedPi([{ calls: [tool("duplicate", "first"), tool("duplicate", "second")] }, { text: "Unexpected" }]);
  await expect(streamPi({ ...params, runTools, callbacks: { onToolCallStart } }, adapter)).rejects.toThrow(/duplicate tool.call id/i);
  expect(runTools).not.toHaveBeenCalled();
  expect(onToolCallStart).not.toHaveBeenCalled();
});

it.each([
  { prefix: "", rejected: false }, { prefix: "Par", rejected: false },
  { prefix: "Partial answer", rejected: false }, { prefix: "", rejected: true },
])("forwards final Responses text missing from delta events ($prefix, rejection $rejected)", async ({ prefix, rejected }) => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
  const model = "gpt-6.1-sol";
  const answer = "Partial answer";
  const item = { type: "message", id: "msg", role: "assistant", status: "in_progress", content: [] };
  const finished = { ...item, status: "completed", content: [rejected ? { type: "refusal", refusal: answer } : { type: "output_text", text: answer, annotations: [] }] };
  const response = { id: "resp", model, created_at: 0, status: "completed", output: [finished] };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    ...(prefix ? [{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: prefix }] : []),
    { type: "response.output_item.done", output_index: 0, item: finished },
    { type: "response.completed", response },
  ];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(
    events.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } },
  )));
  const deltas: string[] = [];
  const followUp = vi.fn(() => null);
  const result = await streamWithProvider({ ...params, model, apiKeys: { openai: "fixture" }, followUp, callbacks: { onContentDelta: s => deltas.push(s) } });
  expect(followUp).toHaveBeenCalledTimes(rejected ? 0 : 1);
  expect(deltas.join("")).toBe(answer);
  expect(result.fullText).toBe(answer);
});

it("keeps hidden local reasoning out of a content-filtered one-shot result", async () => {
  vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("data: " + JSON.stringify({
    id: "c", object: "chat.completion.chunk", created: 0, model: "test",
    choices: [{ index: 0, delta: { content: "<think>private reasoning</think>Partial answer" }, finish_reason: "content_filter" }],
  }) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })));
  expect(await completeWithProvider({ model: "ollama/test", user: "test" })).toBe("Partial answer");
});
