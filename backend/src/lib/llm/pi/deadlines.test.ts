import { afterEach, expect, it, vi } from "vitest";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};
import { withPiDeadlines } from "./deadlines";
import { providerFailureKind } from "../providerErrors";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.each([
  ["start", "First chunk", 10_000],
  ["text_delta", "Chunk", 5_000],
] as const)(
  "bounds the wait after %s even when the provider ignores abort",
  async (type, label, ms) => {
    vi.useFakeTimers();
    vi.stubEnv("STREAM_FIRST_CHUNK_TIMEOUT_MS", "10000");
    vi.stubEnv("STREAM_CHUNK_TIMEOUT_MS", "5000");
    let signal: AbortSignal | undefined;
    const activity = vi.fn();
    const events = withPiDeadlines(
      async function* (s) {
        signal = s;
        yield { type } as AssistantMessageEvent;
        await new Promise(() => {});
      },
      undefined,
      activity,
    );
    await events.next();
    const result = events.next().catch((error) => error);
    await vi.advanceTimersByTimeAsync(ms);
    const error = await result;
    expect(error.message).toBe(`${label} timeout of ${ms}ms exceeded`);
    expect(providerFailureKind(error)).toBe("chat.provider_unavailable");
    expect(activity).toHaveBeenCalledTimes(type === "text_delta" ? 1 : 0);
    expect(signal?.aborted).toBe(true);
  },
);
