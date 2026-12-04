import assert from "node:assert/strict";
import { it } from "node:test";
import { modelRates, report } from "../../e2e/compare/report.mjs";
import { resolve } from "node:path";

const rates = {
  input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1,
  tiers: [{ inputTokensAbove: 100, input: 3, output: 5, cacheRead: 1, cacheWrite: 4 }],
};

function comparison(turns) {
  const run = { mode: "live", rounds: 1, rates, sessions: [], footprint: {}, start: {} };
  for (const layer of ["pi", "ai-sdk"]) {
    run.start[layer] = { httpReadyMs: 1, preloadReadyMs: 1, initialRss: 0, model: "fixture" };
    run.footprint[layer] = { transitiveBytes: 0, exclusiveBytes: 0 };
    run.sessions.push({
      layer, rss: 0,
      scenarios: [{ name: "tool calls", expectedTurns: turns.length, turns }],
    });
  }
  return report(run);
}

it("prices each model request at its own input tier, including cached tokens", () => {
  const steps = [
    { inputTokens: 100, cacheReadTokens: 20, outputTokens: 10, elapsedMs: 1 },
    { inputTokens: 101, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 10, elapsedMs: 1 },
  ];
  const expected = (110 + 318) / 1e6;
  const { summary } = comparison([{ steps, elapsedMs: 2, requests: 2, passed: true }]);
  assert.deepEqual(summary["tool calls"].pi.cost.map(cost => Number(cost.toFixed(9))), [expected, expected]);
});

it("leaves missing token counts and costs unknown when a live request fails", () => {
  const { summary, markdown } = comparison([{ steps: [], elapsedMs: 1, requests: 1, failure: "request failed" }]);
  const row = summary["tool calls"].pi;
  for (const key of ["input", "output", "cached", "written", "cost"]) {
    assert.deepEqual(row[key], [null, null]);
  }
  assert.deepEqual(row.usageRounds, { complete: 0, partial: 0, missing: 1 });
  assert.match(markdown, /0 partial, 1 missing/);
});

it("preserves reported zeroes and labels a subtotal when a later tool step fails", () => {
  const step = { inputTokens: 20, outputTokens: 0, cacheReadTokens: 4, elapsedMs: 1 };
  const complete = comparison([{ steps: [step], elapsedMs: 1, requests: 1, passed: true }]).summary["tool calls"].pi;
  assert.deepEqual(complete.output, [0, 0]);
  assert.deepEqual(complete.usageRounds, { complete: 1, partial: 0, missing: 0 });
  const { summary, markdown } = comparison([{ steps: [step], elapsedMs: 2, requests: 2, failure: "request failed" }]);
  const row = summary["tool calls"].pi;
  assert.deepEqual(row.input, [20, 20]);
  assert.deepEqual(row.output, [0, 0]);
  assert.deepEqual(row.cached, [4, 4]);
  assert.deepEqual(row.cost, [null, null]);
  assert.deepEqual(row.usageRounds, { complete: 0, partial: 1, missing: 0 });
  assert.match(markdown, /1 partial, 0 missing/);
  const interruptedSession = comparison([
    { steps: [step], elapsedMs: 1, requests: 1, passed: true },
    { steps: [], elapsedMs: 1, requests: 1, failure: "request failed" },
  ]).summary["tool calls"].pi;
  assert.deepEqual(interruptedSession.input, row.input);
  assert.deepEqual(interruptedSession.usageRounds, row.usageRounds);
});

it("rejects incomplete pricing tier overrides before the benchmark runs", async () => {
  const backend = resolve(import.meta.dirname, "../../../backend");
  const invalid = { ...rates, tiers: [{ inputTokensAbove: 100, input: 3 }] };
  await assert.rejects(modelRates(backend, "live", "fixture", JSON.stringify(invalid)), /rates|tier/i);
});
