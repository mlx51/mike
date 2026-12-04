// Run in a fresh Node process. require.cache alone misses ESM dependencies.
const assert = require("node:assert/strict");
const { registerHooks } = require("node:module");
const loaded = new Set();
registerHooks({
  load(url, context, next) {
    if (/\/node_modules\/(?:ai\/|@ai-sdk\/|@openrouter\/ai-sdk-provider\/)/.test(url))
      loaded.add(url);
    return next(url, context);
  },
});

async function run() {
  const { preloadDesktopModelTransport } = require("../../desktopMode.ts");
  const { streamWithProvider, completeWithProvider } = require("../../providers.ts");
  await preloadDesktopModelTransport();
  global.fetch = async (_input, init) => {
    const request = JSON.parse(init.body);
    const model = request.model;
    if (!request.stream)
      return Response.json({
        id: "test",
        object: "chat.completion",
        created: 1,
        model,
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
      });
    const events = [{ role: "assistant", content: "ok" }, {}].map((delta, index) => ({
      id: "test",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: index ? "stop" : null }],
    }));
    return new Response(
      events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const model = "ollama/module-check";
  assert.equal(
    (
      await streamWithProvider({
        model,
        systemPrompt: "",
        messages: [{ role: "user", content: "hello" }],
      })
    ).fullText,
    "ok",
  );
  assert.equal(await completeWithProvider({ model, user: "hello" }), "ok");
  const cache = Object.keys(require.cache).filter((url) =>
    /\/node_modules\/(?:ai\/|@ai-sdk\/)/.test(url),
  );
  if (process.env.MIKE_DESKTOP_MODEL_LAYER === "ai-sdk")
    assert.ok(loaded.size + cache.length > 0, "positive control loads AI SDK");
  else assert.deepEqual([...loaded, ...cache], []);
}
run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
