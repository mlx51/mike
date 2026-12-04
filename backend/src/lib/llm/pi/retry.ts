import { setTimeout as sleep } from "node:timers/promises";
import type { AssistantMessageEvent } from "@earendil-works/pi-ai" with {
  "resolution-mode": "import",
};
import {
  isDeterministicProviderQuota,
  providerFailureKind,
  providerFailureStatus,
} from "../providerErrors";
import type { Provider } from "../types";
import { capturePiTransport } from "./errors";

/** Pi flattens even HTTP failures into terminal stream events. Retry transient
 * upstream failures here, before a step has exposed any output or tool input. */
export async function* retryPiStream(
  fetch: typeof globalThis.fetch,
  provider: Provider,
  signal: AbortSignal,
  start: (transport: ReturnType<typeof capturePiTransport>) => AsyncIterable<AssistantMessageEvent>,
): AsyncGenerator<AssistantMessageEvent> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const transport = capturePiTransport(fetch, provider);
    let started = false;
    let retry = false;
    for await (const event of start(transport)) {
      if (event.type === "error") {
        const failure = transport.failure(event.error.errorMessage);
        if (failure) {
          // Smithy's Bedrock client applies its own AWS retry budget before
          // it exposes an error to Pi. Starting a new stream repeats that budget.
          if (provider === "bedrock" || started || attempt >= 2) throw failure;
          const status = providerFailureStatus(failure);
          const temporary =
            status === 408 ||
            status === 409 ||
            status === 429 ||
            providerFailureKind(failure) === "chat.provider_unavailable";
          if (!temporary || isDeterministicProviderQuota(failure)) throw failure;
          retry = true;
          break;
        }
      } else if (event.type !== "start") {
        started = true;
      }
      yield event;
    }
    if (!retry) return;
    await sleep(transport.retryDelay(attempt), undefined, { signal });
  }
}
