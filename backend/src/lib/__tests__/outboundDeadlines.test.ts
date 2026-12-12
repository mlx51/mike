import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { createServerSupabase } from "../supabase";
import { createSupabaseStorageAdapter } from "../storage/supabase";
import { completeWithProvider } from "../llm/providers";
import { TEST_USAGE } from "../../__tests__/helpers/modelUsage";
import { supabaseFetch } from "../supabaseFetch";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("cuts off a silent peer for SQL, upload and one-shot generation", async () => {
  const requests: string[] = [];
  const server = createServer((req) => {
    requests.push(req.url!);
    req.resume();
    // Never send headers.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const url = "http://127.0.0.1:" + address.port;
    vi.stubEnv("SUPABASE_URL", url);
    vi.stubEnv("SUPABASE_SECRET_KEY", "test-key");
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
      timeout([30_000, 120_000, 300_000].includes(ms) ? 180 : ms));
    const query = await createServerSupabase().from("organizations").select("id");
    expect(query.error?.message).toContain("deadline exceeded");
    expect(clock).toHaveBeenCalledWith(30_000);
    clock.mockClear();
    await expect(createSupabaseStorageAdapter().uploadFile("a/b", new ArrayBuffer(1), "text/plain"))
      .rejects.toMatchObject({ name: "TimeoutError" });
    expect(clock).toHaveBeenCalledWith(300_000);
    clock.mockClear();
    const native = globalThis.fetch;
    vi.stubGlobal("fetch", (_: unknown, init: RequestInit) => native(url + "/model", init));
    await expect(completeWithProvider({
      model: "claude-haiku-4-5", user: "Test", apiKeys: { claude: "test-key" }, usage: TEST_USAGE,
    })).rejects.toThrow();
    expect(clock).toHaveBeenCalledWith(120_000);
    expect(requests.map(path => path.split("/")[1])).toEqual(["rest", "storage", "model"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 5000);

it("preserves an earlier caller cancellation", async () => {
  const reason = new Error("caller stopped");
  await expect(supabaseFetch("http://127.0.0.1", { signal: AbortSignal.abort(reason) }))
    .rejects.toBe(reason);
});
