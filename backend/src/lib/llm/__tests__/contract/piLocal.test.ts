import { describe, expect, it, vi } from "vitest";
import { completePiText, streamPi } from "../../pi";
import { scriptedPi } from "./piDriver";
import { okRunTools, TOOLS } from "../mockLanguageModel";
import type { StreamChatParams } from "../../types";

const params: StreamChatParams = {
  model: "local", systemPrompt: "S", messages: [{ role: "user", content: "question" }],
  tools: TOOLS, runTools: okRunTools,
};
const tolerant = { tolerateTextToolCalls: true };
describe("Pi compatible model tolerance", () => {
  it("moves inline thought to reasoning across deltas and preserves ordinary markup", async () => {
    const { adapter } = await scriptedPi([{ text: "<think>weigh</think><p>answer</p>" }], tolerant);
    const chunks: string[] = [];
    const ends = vi.fn();
    const result = await streamPi({ ...params, callbacks: {
      onReasoningDelta: t => chunks.push(t), onReasoningBlockEnd: ends,
    } }, adapter);
    expect(chunks.join("")).toBe("weigh");
    expect(ends).toHaveBeenCalledOnce();
    expect(result.fullText).toBe("<p>answer</p>");
  });

  it.each([
    '<tool_call>{"name":"read_document","arguments":{"doc_id":"Doc"}}</tool_call>',
    '<tool_call>{"read_document":{"doc_id":"Doc"}}</tool_call>',
    '<tool_call><function=read_document><doc_id>Doc</doc_id></function></tool_call>',
    '<｜DSML｜tool_calls><｜DSML｜invoke name="read_document"><｜DSML｜parameter name="doc_id">Doc</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜tool_calls>',
  ])("recovers calls with their tool results in history (%s)", async markup => {
    const { adapter, requests } = await scriptedPi([{ text: "Looking. " + markup }, { text: "Done." }], tolerant);
    const runTools = vi.fn(okRunTools);
    expect((await streamPi({ ...params, runTools }, adapter)).fullText).toBe("Looking. Done.");
    expect(runTools).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ name: "read_document", input: { doc_id: "Doc" } })]);
    expect(requests[1].history).toContain("doc read_document");
    expect(requests[1].history).not.toContain(markup);
  });

  it("uses structured calls in preference to textual ones", async () => {
    const runTools = vi.fn(okRunTools);
    const { adapter } = await scriptedPi([{
      text: '<tool_call>{"name":"other","arguments":{}}</tool_call>',
      calls: [{ name: "read_document", id: "native", args: { doc_id: "Doc" } }],
    }, { text: "Done." }], tolerant);
    expect((await streamPi({ ...params, runTools }, adapter)).fullText).toBe("Done.");
    expect(runTools).toHaveBeenCalledExactlyOnceWith([{ name: "read_document", id: "native", input: { doc_id: "Doc" } }]);
  });

  it("keeps an explicitly requested JSON tool-call example as the user's answer", async () => {
    const example = '{"name":"read_document","arguments":{"doc_id":"Doc"}}';
    const { adapter, requests } = await scriptedPi([{ text: example }], tolerant);
    const runTools = vi.fn(okRunTools);
    const chunks: string[] = [];
    const result = await streamPi({
      ...params, requireTools: true, runTools,
      messages: [{ role: "user", content: "Show an example tool call as a JSON object." }],
      callbacks: { onContentDelta: text => chunks.push(text) },
    }, adapter);
    expect(result.fullText).toBe(example);
    expect(chunks.join("")).toBe(example);
    expect(runTools).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it("surfaces a malformed textual call without running a tool", async () => {
    const { adapter } = await scriptedPi([{ text: "<tool_call>{???}</tool_call>" }], tolerant);
    const runTools = vi.fn(okRunTools);
    await expect(streamPi({ ...params, runTools }, adapter)).rejects.toThrow(/executable tool|could not recover/);
    expect(runTools).not.toHaveBeenCalled();
  });

  it("returns only visible text from short one-shot completions", async () => {
    const { adapter, requests } = await scriptedPi([{ reasoning: "hidden", text: "<think>more thought</think>A title" }], tolerant);
    expect(await completePiText({ user: "Title?", systemPrompt: "System", maxTokens: 65 }, adapter)).toBe("A title");
    expect(requests[0]).toMatchObject({ maxTokens: 65 });
    expect(requests[0].history).toContain("System");
  });

  it("preserves a tool pause instance, including a status that resembles a key rejection", async () => {
    const pause = Object.assign(new Error("pause"), { statusCode: 401 });
    const { adapter, requests } = await scriptedPi([{ calls: [{ name: "read_document", id: "pause", args: {} }] }]);
    await expect(streamPi({ ...params, runTools: async () => { throw pause; } }, adapter)).rejects.toBe(pause);
    expect(requests).toHaveLength(1);
  });

  it("adds the citation reminder after a CourtListener read", async () => {
    const tool = "courtlistener_read_case";
    const { adapter, requests } = await scriptedPi([{ calls: [{ name: tool, id: "c", args: {} }] }, { text: "Case" }], { courtlistenerCitationReminder: true });
    await streamPi({ ...params, tools: [{ ...TOOLS[0], function: { ...TOOLS[0].function, name: tool } }] }, adapter);
    expect(requests[1].history).toContain("COURTLISTENER CITATION REMINDER");
  });
});
