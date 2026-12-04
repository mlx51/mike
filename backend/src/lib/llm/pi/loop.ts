import type {
  AssistantMessage,
  Context,
  SimpleStreamOptions,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai" with { "resolution-mode": "import" };
import { logEvent } from "../../log";
import { safeError } from "../../safeError";
import {
  courtlistenerToolUsed,
  COURTLISTENER_CITATION_REMINDER,
  DEFAULT_MAX_ITERATIONS,
  FOLLOW_UP_FINISH_REASON,
  modelTurnError,
  stopNotice,
} from "../modelPolicy";
import { toProviderStreamError } from "../providerErrors";
import { loadToolInputChecker, type ToolInputCheck } from "../toolInputValidation";
import type { NormalizedToolCall, StreamCallbacks, StreamChatParams } from "../types";
import { readPiStep } from "./events";
import { conversation, toolResult } from "./messages";
import type { PiAdapter } from "./models";
import { createRawLlmStreamRecorder, logRawLlmStream } from "../rawStreamLog";

type ToolChecks = Map<string, ToolInputCheck | undefined>;

type CheckedCall = { call: NormalizedToolCall; error?: string };

function checkTool(tool: ToolCall, checks: ToolChecks): CheckedCall {
  let error = tool.argumentsError;
  if (!checks.has(tool.name)) error = "Unknown tool: " + tool.name;
  if (!error) {
    const result = checks.get(tool.name)?.(tool.arguments);
    if (result && !result.success) error = result.error.message;
  }
  return {
    call: {
      id: tool.id,
      name: tool.name,
      input: tool.arguments,
      ...(error ? { invalid: true } : {}),
    },
    error,
  };
}

/** The executor owns stopping its work. The turn must also stop waiting if
 * the executor ignores its caller. Give a simultaneous tool failure precedence
 * so a user-input pause or a concrete tool error retains its identity. */
async function runBatch(
  calls: NormalizedToolCall[],
  run: NonNullable<StreamChatParams["runTools"]>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const pending = run(calls);
  if (!signal) return pending;
  let rejectAbort!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const abort = () => queueMicrotask(() => rejectAbort(signal.reason));
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function executeCalls(
  calls: ToolCall[],
  params: StreamChatParams,
  checks: ToolChecks,
): Promise<ToolResultMessage[]> {
  const valid: NormalizedToolCall[] = [];
  const byId = new Map<string, ToolResultMessage>();
  const run = params.runTools;
  // Tool results and delegated runs are correlated by id. A provider can
  // emit malformed framing; reject the whole ambiguous batch before starting it.
  const ids = new Set<string>();
  for (const tool of calls) {
    if (!tool.id || ids.has(tool.id)) {
      throw new Error("The model returned an empty or duplicate tool-call id.");
    }
    ids.add(tool.id);
  }
  for (const tool of calls) {
    params.abortSignal?.throwIfAborted();
    const item = checkTool(tool, checks);
    params.callbacks?.onToolCallStart?.(item.call);
    if (item.error) byId.set(tool.id, toolResult(tool, item.error, true));
    else valid.push(item.call);
  }
  if (run && valid.length) {
    const batch = await runBatch(valid, run, params.abortSignal);
    const results = new Map(batch.map((r) => [r.tool_use_id, r.content]));
    for (const tool of calls) {
      if (byId.has(tool.id)) continue;
      const result = results.get(tool.id);
      if (result === undefined)
        throw new Error(`Tool ${tool.name} returned no result for call ${tool.id}.`);
      byId.set(tool.id, toolResult(tool, result));
    }
  }
  return calls.flatMap((tool) => byId.get(tool.id) ?? []);
}

function usage(message: AssistantMessage, reason: string, callbacks?: StreamCallbacks) {
  const { input, output, cacheRead, cacheWrite } = message.usage;
  if (input || output || cacheRead || cacheWrite)
    callbacks?.onUsage?.(
      {
        inputTokens: input + cacheRead + cacheWrite,
        outputTokens: output,
        ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
        ...(cacheWrite ? { cacheWriteTokens: cacheWrite } : {}),
      },
      reason,
    );
}

export async function runPiLoop(params: StreamChatParams, adapter: PiAdapter) {
  const checker = params.tools?.length ? await loadToolInputChecker() : undefined;
  const checks: ToolChecks = new Map(
    params.tools?.map(({ function: f }) => [f.name, checker?.(f.name, f.parameters)]),
  );
  const context = conversation(params, adapter);
  const max = Math.max(1, params.maxIterations ?? DEFAULT_MAX_ITERATIONS);
  const recorder = createRawLlmStreamRecorder({
    provider: adapter.provider,
    model: adapter.modelId,
  });
  let fullText = "";
  let step = 0;
  let reason = "";
  let rawReason: string | undefined;
  const callbacks: StreamCallbacks = {
    ...params.callbacks,
    onContentDelta: (text) => {
      fullText += text;
      params.callbacks?.onContentDelta?.(text);
    },
  };

  async function request(
    ctx: Context,
    overrides: SimpleStreamOptions,
    visible: StreamCallbacks,
    selectedTool?: string,
  ) {
    const options = adapter.options(params);
    const iteration = step++;
    try {
      const result = await readPiStep(
        adapter,
        params,
        ctx,
        iteration,
        {
          ...options,
          ...overrides,
          onProviderStreamEvent(payload) {
            const entry = { iteration, label: "pi_raw", payload };
            logRawLlmStream({ ...entry, provider: adapter.provider, model: adapter.modelId });
            recorder?.record(entry);
          },
        },
        visible,
        selectedTool,
      );
      // onToolCallStart can immediately start a delegated run. Publish completed
      // calls only after the provider has accepted the whole step.
      const calls = !result.filtered && result.stopReason !== "length" && overrides.toolChoice !== "none"
        ? result.content.filter((part): part is ToolCall =>
            part.type === "toolCall" && (!selectedTool || part.name === selectedTool))
        : [];
      return { result, calls };
    } catch (error) {
      params.abortSignal?.throwIfAborted();
      throw toProviderStreamError(error, adapter);
    }
  }

  try {
    while (step < max) {
      const forbid = params.finishWithoutToolsOnLastStep && step === max - 1;
      const { result, calls } = await request(
        context,
        forbid ? { toolChoice: "none" } : {},
        callbacks,
      );
      reason = result.filtered
        ? "content-filter"
        : result.stopReason === "toolUse"
          ? "tool-calls"
          : result.stopReason;
      rawReason = result.rawStopReason;
      context.messages.push(result);
      const results = await executeCalls(calls, params, checks);
      usage(result, reason, callbacks);
      context.messages.push(...results);
      params.abortSignal?.throwIfAborted();
      if (!calls.length || results.length !== calls.length) break;
      if (
        adapter.courtlistenerCitationReminder &&
        calls.some((call) => courtlistenerToolUsed(call.name))
      ) {
        context.systemPrompt = params.systemPrompt + "\n\n" + COURTLISTENER_CITATION_REMINDER;
      }
    }

    const notice = stopNotice(step, max, reason, rawReason);
    if (notice) {
      fullText += notice;
      (callbacks.onStopNotice ?? params.callbacks?.onContentDelta)?.(notice);
    } else if (reason === "stop" && !(params.finishWithoutToolsOnLastStep && step >= max)) {
      const follow = params.followUp?.(fullText);
      if (follow && checks.has(follow.tool)) {
        context.messages.push({ role: "user", content: follow.instruction, timestamp: Date.now() });
        try {
          const { result, calls } = await request(
            context,
            {},
            { onToolInputStart: callbacks.onToolInputStart },
            follow.tool,
          );
          await executeCalls(calls, params, checks);
          usage(result, FOLLOW_UP_FINISH_REASON, callbacks);
          params.abortSignal?.throwIfAborted();
        } catch (error) {
          params.abortSignal?.throwIfAborted();
          logEvent("warn", "llm/follow-up", "follow-up step failed; answer kept", {
            provider: adapter.provider,
            category: safeError(error).category,
          });
        }
      }
    }
    await recorder?.flush("completed");
    return { fullText };
  } catch (error) {
    const failure = modelTurnError(error, adapter.label, params.abortSignal);
    await recorder?.flush("error", failure);
    throw failure;
  }
}
