import assert from "node:assert/strict";
import { it } from "node:test";
import { modelRates, report } from "../../e2e/compare/report.mjs";
import { resolve } from "node:path";

const rates = {
  input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1,
  tiers: [{ inputTokensAbove: 100, input: 3, output: 5, cacheRead: 1, cacheWrite: 4 }],
};

function costs(turns) {
  const run = { mode: "live", rounds: 1, rates, sessions: [], footprint: {}, start: {} };
  for (const layer of ["pi", "ai-sdk"]) {
    run.start[layer] = { httpReadyMs: 1, preloadReadyMs: 1, initialRss: 0, model: "fixture" };
    run.footprint[layer] = { transitiveBytes: 0, exclusiveBytes: 0 };
    run.sessions.push({
      layer, rss: 0,
      scenarios: [{ name: "tool calls", expectedTurns: turns.length, turns }],
    });
  }
  return report(run).summary["tool calls"].pi.cost;
}

it("prices each model request at its own input tier, including cached tokens", () => {
  const steps = [
    { inputTokens: 100, cacheReadTokens: 20, outputTokens: 10, elapsedMs: 1 },
    { inputTokens: 101, cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 10, elapsedMs: 1 },
  ];
  const expected = (110 + 318) / 1e6;
  assert.deepEqual(costs([{ steps, elapsedMs: 2, requests: 2, passed: true }])
    .map(cost => Number(cost.toFixed(9))), [expected, expected]);
});

it("leaves the price unknown when a live turn fails without usage", () => {
  assert.deepEqual(costs([{ steps: [], elapsedMs: 1, requests: 1, failure: "request failed" }]), [null, null]);
});

it("rejects incomplete pricing tier overrides before the benchmark runs", async () => {
  const backend = resolve(import.meta.dirname, "../../../backend");
  const invalid = { ...rates, tiers: [{ inputTokensAbove: 100, input: 3 }] };
  await assert.rejects(modelRates(backend, "live", "fixture", JSON.stringify(invalid)), /rates|tier/i);
});
