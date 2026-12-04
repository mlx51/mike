import type { Provider } from "../types";
import { PiHttpError } from "../providerErrors";

/** Pi's normalized error event usually carries only a string. Keep the transport
 * evidence on the individual step so parallel users cannot inherit it. */
export function capturePiTransport(baseFetch: typeof fetch, provider: Provider) {
  let requestFailure: Error | undefined;
  let status: number | undefined;
  let body = "";
  let headers: Headers | undefined;
  const fetch: typeof baseFetch = async (input, init) => {
    try {
      const response = await baseFetch(input, init);
      status = response.status;
      headers = response.headers;
      if (!response.ok && response.body) {
        // The provider also consumes its response. Stop retaining diagnostic
        // data after a small error envelope even if a proxy sends a large page.
        const reader = response.clone().body!.getReader();
        const decoder = new TextDecoder();
        let remaining = 16_384;
        try {
          while (remaining > 0) {
            const next = await reader.read();
            if (next.done) break;
            body += decoder.decode(next.value.subarray(0, remaining), { stream: true });
            remaining -= next.value.length;
          }
          body += decoder.decode();
        } finally {
          void reader.cancel().catch(() => {});
        }
      }
      return response;
    } catch (error) {
      requestFailure =
        error instanceof Error ? error : new Error("Provider transport failed", { cause: error });
      throw error;
    }
  };
  return {
    fetch,
    onResponse(response: { status: number; headers?: Record<string, string> }) {
      status = response.status;
      headers ??= new Headers(response.headers);
    },
    retryDelay(attempt: number): number {
      const ms = headers?.get("retry-after-ms");
      const retryAfter = headers?.get("retry-after");
      let delay: number | undefined;
      if (ms) delay = Number(ms);
      else if (retryAfter) {
        const seconds = Number(retryAfter);
        delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      }
      return delay !== undefined && delay >= 0 && delay < 60_000 ? delay : 2000 * 2 ** attempt;
    },
    failure(message?: string): Error | undefined {
      if (requestFailure) return requestFailure;
      if (status !== undefined && status >= 400) {
        return new PiHttpError(provider, status, body || message || "", message);
      }
      return undefined;
    },
  };
}
