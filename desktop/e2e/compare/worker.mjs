import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import {
  CLAUSE, COURT, DOCUMENT, SCENARIOS, codeAt, comparisonSearchResult, countWords, inputs,
  isCourtWebsite, quality,
} from "./session.mjs";

const [backend, mode] = process.argv.slice(2);
const requireBackend = createRequire(join(backend, "package.json"));
const model =
  mode === "fixture"
    ? "ollama/compare-fixture"
    : process.env.MIKE_E2E_OPENAI_MODEL_ID || "gpt-6-luna";
const layer = process.env.MIKE_DESKTOP_MODEL_LAYER;
const nativeFetch = globalThis.fetch;
let attempts;
// Observe the requests issued by the two provider SDKs. Only a monotonic start
// time is retained; headers, bodies and user data never enter the report.
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (
    attempts &&
    (url.pathname.endsWith("/chat/completions") || url.pathname.endsWith("/responses"))
  ) {
    attempts.push(performance.now());
  }
  return nativeFetch(input, init);
};

// Run the actual packaged HTTP backend. Only its boot-time schema probe is a
// loopback fixture. Neither worker queues nor the persistent chat journal are
// necessary to measure calls to its two model-layer entry points.
requireBackend("./dist/index.js");
const ready = "http://127.0.0.1:" + process.env.PORT + "/health";
for (let polls = 0; ; polls++) {
  if (
    await nativeFetch(ready).then(
      (r) => r.ok,
      () => false,
    )
  )
    break;
  if (polls > 1000) throw new Error("Backend did not become healthy");
  await sleep(10);
}
const httpReadyMs = performance.now();
const { preloadDesktopModelTransport } = requireBackend("./dist/lib/llm/desktopMode.js");
await preloadDesktopModelTransport();
const preloadReadyMs = performance.now();
const initialRss = process.memoryUsage().rss;
const { streamWithProvider } = requireBackend("./dist/lib/llm/providers.js");
const { verifyQuoteAgainstSource } = requireBackend(
  "./dist/modules/chat/engine/verifyCitations.js",
);
const { createWebTurnState, runWebToolCall } = requireBackend(
  "./dist/modules/chat/engine/tools/webSearchTools.js",
);
const { defaultWebSearchSettings } = requireBackend("./dist/lib/webSearch/settings.js");
const { webSearchPlanFor, webSearchAccountFor } = requireBackend("./dist/lib/webSearch/plan.js");

process.send({ ready: true, httpReadyMs, preloadReadyMs, initialRss, model });

async function sample(name) {
  const messages = [];
  const conversationId = randomUUID();
  const turns = name === "20 turns" ? 20 : 1;
  const turnStats = [];
  const apiKeys = mode === "live" ? { openai: process.env.MIKE_E2E_OPENAI_KEY } : {};
  for (let turn = 1; turn <= turns; turn++) {
    const { prompt, systemPrompt, tools } = inputs(name, turn);
    messages.push({ role: "user", content: prompt });
    const plan =
      name === "web search" && mode === "live"
        ? webSearchPlanFor(defaultWebSearchSettings(), model, apiKeys)
        : null;
    const signal = AbortSignal.timeout(180_000);
    let searchContext;
    const facts = {
      tools: [],
      slots: [],
      steps: [],
      reasoning: false,
      officialResult: false,
      citationVerified: false,
    };
    let firstTextMs;
    let lastStep;
    const start = performance.now();
    const requestStarts = [];
    attempts = requestStarts;
    let passed = false;
    let failure;
    let wordCount;
    try {
      const { fullText } = await streamWithProvider({
        model,
        apiKeys,
        systemPrompt,
        messages,
        conversationId,
        reasoning: name === "reasoning" ? "medium" : "none",
        tools: plan === "provider" ? [] : tools,
        maxIterations: 8,
        providerWebSearch: plan === "provider" ? { maxSearches: 1 } : null,
        abortSignal: signal,
        callbacks: {
          onContentDelta(text) {
            if (text) firstTextMs ??= performance.now() - start;
          },
          onReasoningDelta() {
            facts.reasoning = true;
          },
          onUsage(usage, finishReason) {
            const now = performance.now();
            facts.steps.push({ ...usage, finishReason, elapsedMs: now - (lastStep ?? start) });
            lastStep = now;
          },
          onWebSearch(event) {
            if (event.kind === "cited_source") facts.officialResult ||= isCourtWebsite(event.source.url);
            if (event.kind === "search_finished")
              facts.officialResult ||= event.results.some((s) => isCourtWebsite(s.url));
          },
        },
        runTools: async (calls) =>
          Promise.all(
            calls.map(async (call) => {
              facts.tools.push(call.name);
              let value;
              if (call.name === "lookup_code") {
                facts.slots.push(call.input.slot);
                value = codeAt(call.input.slot);
              } else if (call.name === "read_document") value = { text: DOCUMENT };
              else if (call.name === "cite_source") {
                const quote = call.input.quote;
                facts.citationVerified =
                  typeof quote === "string" &&
                  quote.includes(CLAUSE) &&
                  verifyQuoteAgainstSource(DOCUMENT, quote).verified;
                value = { verified: facts.citationVerified, ref: 1 };
              } else if (call.name === "web_search") {
                if (mode === "fixture") {
                  const results = [{ title: "UK Supreme Court", url: COURT }];
                  return comparisonSearchResult(call.id, {
                    content: JSON.stringify(results),
                    event: { results },
                  }, facts);
                }
                searchContext ??= {
                  state: createWebTurnState(prompt),
                  account: webSearchAccountFor(plan, apiKeys),
                  nonce: randomUUID(),
                  signal,
                  write() {},
                };
                const result = await runWebToolCall(call, searchContext);
                return comparisonSearchResult(call.id, result, facts);
              } else throw new Error("Unexpected tool");
              return { tool_use_id: call.id, content: JSON.stringify(value) };
            }),
          ),
      });
      messages.push({ role: "assistant", content: fullText });
      if (name === "long") wordCount = countWords(fullText);
      passed = quality(name, fullText, facts, turn);
    } catch (error) {
      // Avoid retaining arbitrary text or HTTP bodies from a failed live turn.
      failure = error?.name === "TimeoutError" ? "timeout" : "request failed";
    } finally {
      attempts = undefined;
      turnStats.push({
        firstTextMs,
        elapsedMs: performance.now() - start,
        steps: facts.steps,
        passed,
        failure,
        requests: requestStarts.length,
        reasoningEmitted: facts.reasoning,
        ...(wordCount !== undefined && { wordCount }),
        ...(name === "web search" && {
          officialSource: facts.officialResult,
          searchSource: mode === "fixture" ? "fixture" : plan,
          ...(facts.searchErrorCode && { searchErrorCode: facts.searchErrorCode }),
        }),
        ...(name === "document citation" && { verifiedCitation: facts.citationVerified }),
      });
    }
    if (failure) break;
  }
  return { name, turns: turnStats, expectedTurns: turns };
}

process.on("message", async ({ round }) => {
  try {
    const scenarios = [];
    for (const name of SCENARIOS) scenarios.push(await sample(name));
    process.send({ round, layer, scenarios, rss: process.memoryUsage().rss });
  } catch {
    process.send({ fatal: "Could not measure this session" });
  }
});
