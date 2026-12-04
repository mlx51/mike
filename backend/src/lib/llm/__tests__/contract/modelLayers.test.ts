import { afterEach, describe, expect, it, vi } from "vitest";
import { okRunTools, TOOLS } from "../mockLanguageModel";
import type { StreamChatParams } from "../../types";
import { piDriver } from "./piDriver";
import { aiSdkDriver } from "./modelDriver";

const base: StreamChatParams = {
  model: "test", messages: [{ role: "user", content: "Read the document" }],
  systemPrompt: "Answer carefully.", tools: TOOLS, runTools: okRunTools,
};
const call = (id: string) => ({ id, name: "read_document", args: { doc_id: id } });

afterEach(() => vi.unstubAllEnvs());

describe.each([["AI SDK", aiSdkDriver], ["Pi", piDriver]] as const)("%s chat contract", (_, driver) => {
  it.each([undefined, "Thought"])("streams visible text and closes reasoning (%s)", async (reasoning) => {
    const model = await driver([{ reasoning, text: "Answer" }]);
    const events: string[] = [];
    const result = await model.stream({ ...base, callbacks: {
      onContentDelta: t => events.push(t), onReasoningDelta: t => events.push(t),
      onReasoningBlockEnd: () => events.push("|"),
    } });
    expect(events.join("")).toBe((reasoning ? "Thought|" : "") + "Answer");
    expect(result.fullText).toBe("Answer");
  });

  it("sends parallel tool results into the next step, accounts for each step, and finishes", async () => {
    const model = await driver([{ calls: [call("a"), call("b")] }, { calls: [call("c")] }, { text: "Done" }]);
    const runTools = vi.fn(okRunTools);
    const onUsage = vi.fn();
    const starts: string[] = [];
    const inputs: string[] = [];
    const result = await model.stream({ ...base, runTools, callbacks: {
      onUsage, onToolCallStart: c => starts.push(c.id), onToolInputStart: c => inputs.push(c.id),
    } });
    expect(result.fullText).toBe("Done");
    expect(inputs).toEqual(["a", "b", "c"]);
    expect(starts).toEqual(["a", "b", "c"]);
    expect(runTools.mock.calls.flatMap(([calls]) => calls.map(c => c.id))).toEqual(["a", "b", "c"]);
    expect(onUsage.mock.calls.map(([, finishReason]) => finishReason)).toEqual(["tool-calls", "tool-calls", "stop"]);
    for (const [usage] of onUsage.mock.calls) expect(usage).toMatchObject({
      inputTokens: expect.any(Number), outputTokens: expect.any(Number),
    });
    expect(model.requests()[1].history).toContain("doc read_document");
    expect(model.requests()).toHaveLength(3);
  });

  it.each([
    { name: "read_document", args: '{"doc_id":' },
    { name: "read_document", args: { doc_id: 4 } },
    { name: "unknown_tool", args: {} },
  ])("returns an error for a rejected call and allows a corrected answer ($name / $args)", async (bad) => {
    vi.stubEnv("TOOL_INPUT_VALIDATION", "enforce");
    const model = await driver([{ calls: [{ id: "bad", ...bad }] }, { text: "Recovered" }]);
    const runTools = vi.fn(okRunTools);
    const onToolCallStart = vi.fn();
    expect((await model.stream({ ...base, runTools, callbacks: { onToolCallStart } })).fullText).toBe("Recovered");
    expect(runTools).not.toHaveBeenCalled();
    expect(onToolCallStart).toHaveBeenCalledWith(expect.objectContaining({ id: "bad", invalid: true }));
    expect(model.requests()[1].history).toMatch(/error/i);
  });

  it("ends a capped tool loop with a separate stop notice", async () => {
    const model = await driver([{ calls: [call("a")] }, { text: "Unreached" }]);
    const onStopNotice = vi.fn();
    const result = await model.stream({ ...base, maxIterations: 1, callbacks: { onStopNotice } });
    expect(result.fullText).toContain("Stopped after 1 tool-call rounds");
    expect(onStopNotice).toHaveBeenCalledExactlyOnceWith(result.fullText);
    expect(model.requests()).toHaveLength(1);
  });

  it("withdraws tool choice on the last step and skips the follow-up", async () => {
    const model = await driver([{ calls: [call("a")] }, { text: "Answer" }]);
    const followUp = vi.fn();
    const result = await model.stream({ ...base, maxIterations: 2, finishWithoutToolsOnLastStep: true, followUp });
    expect(result.fullText).toBe("Answer");
    expect(model.requests()[1].forbidTools).toBe(true);
    expect(followUp).not.toHaveBeenCalled();
  });

  it("runs only the requested follow-up tool and keeps its text and reasoning out of the answer", async () => {
    const model = await driver([{ text: "Answer" }, { reasoning: "Secret", text: "Unused", calls: [
      { id: "other", name: "other", args: {} }, call("follow"),
    ] }]);
    const runTools = vi.fn(okRunTools);
    const onUsage = vi.fn();
    const chunks: string[] = [];
    const result = await model.stream({ ...base, tools: [...TOOLS, { ...TOOLS[0], function: {
      ...TOOLS[0].function, name: "other",
    } }], runTools, callbacks: { onUsage, onContentDelta: s => chunks.push(s), onReasoningDelta: s => chunks.push(s) },
      followUp: () => ({ instruction: "Read it.", tool: "read_document" }),
    });
    expect(result.fullText).toBe("Answer");
    expect(chunks.join("")).toBe("Answer");
    expect(runTools.mock.calls.flatMap(([calls]) => calls.map(c => c.id))).toEqual(["follow"]);
    expect(onUsage.mock.calls.map(([, reason]) => reason)).toEqual(["stop", "follow-up"]);
    expect(model.requests()[1].history).toContain("Read it.");
  });

  it("reports the output limit outside the text", async () => {
    const model = await driver([{ text: "Partial", end: "length" }]);
    const onStopNotice = vi.fn();
    const chunks: string[] = [];
    const result = await model.stream({ ...base, callbacks: { onStopNotice, onContentDelta: s => chunks.push(s) } });
    expect(chunks.join("")).toBe("Partial");
    expect(onStopNotice.mock.calls[0][0]).toContain("output limit");
    expect(result.fullText).toBe("Partial" + onStopNotice.mock.calls[0][0]);
  });

  it.each(["", "Already visible"])("propagates provider failure with prior text %j", async (text) => {
    const model = await driver([{ text, error: "Fixture provider unavailable" }]);
    const chunks: string[] = [];
    await expect(model.stream({ ...base, callbacks: { onContentDelta: s => chunks.push(s) } })).rejects.toThrow(/Fixture provider unavailable/);
    expect(chunks.join("")).toBe(text);
    expect(model.requests()).toHaveLength(1);
  });

  it("reports a tool cancellation as a failure when the user did not cancel", async () => {
    const model = await driver([{ calls: [call("a")] }]);
    const cause = new DOMException("tool transport reset", "AbortError");
    await expect(model.stream({ ...base, runTools: async () => { throw cause; } })).rejects.toMatchObject({
      name: "Error", cause, message: "tool transport reset",
    });
    expect(model.requests()).toHaveLength(1);
  });

  it("stops waiting for an uncooperative tool when the caller cancels", async () => {
    const abort = new AbortController();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const model = await driver([{ calls: [call("a")] }]);
    const answer = model.stream({ ...base, abortSignal: abort.signal, runTools: async calls => {
      entered();
      await blocked;
      return okRunTools(calls);
    } });
    await started;
    abort.abort();
    try {
      await expect(answer).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      release();
    }
    expect(model.requests()).toHaveLength(1);
  });

  it("preserves a tool error when the executor aborts the caller and rejects", async () => {
    const abort = new AbortController(), error = new Error("document lookup failed");
    const model = await driver([{ calls: [call("a")] }]);
    await expect(model.stream({ ...base, abortSignal: abort.signal, runTools: async () => {
      abort.abort();
      throw error;
    } })).rejects.toBe(error);
  });

  it("stops an active turn when its caller aborts", async () => {
    const abort = new AbortController();
    const model = await driver([{ text: "Partial" }, { text: "Unreached" }]);
    const runTools = vi.fn(okRunTools);
    await expect(model.stream({ ...base, abortSignal: abort.signal, runTools,
      callbacks: { onContentDelta: () => abort.abort() },
    })).rejects.toThrow();
    expect(runTools).not.toHaveBeenCalled();
    expect(model.requests()).toHaveLength(1);
  });
});
