import type { AssistantMessageEvent } from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};
import { abortable } from "../../abortable";
import { streamChunkTimeouts } from "../../runtimeConfig";

/** A deadline surrounds one provider step. Running a Mike tool takes place
 * outside this iterator and has its own cancellation policy. */
export async function* withPiDeadlines(
  start: (signal: AbortSignal) => AsyncIterable<AssistantMessageEvent>,
  parent?: AbortSignal,
  onActivity?: () => void,
): AsyncGenerator<AssistantMessageEvent> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const { firstChunkMs, chunkMs } = streamChunkTimeouts();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function arm(label: string, ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new DOMException(`${label} timeout of ${ms}ms exceeded`, "TimeoutError"));
    }, ms);
    timer.unref?.();
  }

  signal.throwIfAborted();
  arm("First chunk", firstChunkMs);
  let iterator: AsyncIterator<AssistantMessageEvent> | undefined;
  try {
    iterator = start(signal)[Symbol.asyncIterator]();
    while (true) {
      const next = await abortable(iterator.next(), signal);
      if (next.done) return;
      const event = next.value;
      switch (event.type) {
        case "text_delta":
        case "thinking_delta":
        case "toolcall_delta":
        case "toolcall_end":
          arm("Chunk", chunkMs);
          onActivity?.();
          break;
        case "done":
        case "error":
          yield event;
          return;
      }
      yield event;
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (iterator?.return) void iterator.return().catch(() => {});
  }
}
