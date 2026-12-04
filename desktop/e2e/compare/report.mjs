import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { calculateCost } from "@earendil-works/pi-ai/models";

const readJson = (filename) => JSON.parse(readFileSync(filename, "utf8"));
const layerNames = ["pi", "ai-sdk"];

async function catalogRates(backend, model) {
  const pkg = join(backend, "node_modules/@earendil-works/pi-ai");
  const entry = readJson(join(pkg, "package.json")).exports["./providers/*"].import.replace(
    "*",
    "openai",
  );
  const { openaiProvider } = await import(pathToFileURL(join(pkg, entry)));
  return openaiProvider().getModels().find((item) => item.id === model)?.cost;
}

export async function modelRates(backend, mode, model, override) {
  if (mode === "fixture") return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rates = override ? JSON.parse(override) : await catalogRates(backend, model);
  const validRates = (row) => ["input", "output", "cacheRead", "cacheWrite"].every(
    (key) => Number.isFinite(row?.[key]) && row[key] >= 0,
  );
  if (
    !validRates(rates) ||
    (rates.tiers !== undefined && !(Array.isArray(rates.tiers) && rates.tiers.every(
      (tier) => validRates(tier) && Number.isSafeInteger(tier.inputTokensAbove) && tier.inputTokensAbove >= 0,
    )))
  ) {
    throw Error(
      "Specify valid per-million-token MIKE_COMPARE_RATES for this model and each input tier (input, output, cacheRead, cacheWrite)",
    );
  }
  return rates;
}

export function footprint(backend, source) {
  const packages = readJson(join(backend, "package-lock.json")).packages;
  const roots = Object.keys(packages[""].dependencies ?? {});
  const aiRoots = roots.filter(
    (x) => x === "ai" || x.startsWith("@ai-sdk/") || x === "@openrouter/ai-sdk-provider",
  );
  const piRoots = ["@earendil-works/pi-ai"];
  function transitive(names) {
    const found = new Set();
    function visit(name, parent = "") {
      let dir = parent,
        key;
      while (true) {
        key = join(dir, "node_modules", name);
        if (packages[key] && existsSync(join(backend, key))) break;
        if (!dir || dir === ".") return;
        dir = dirname(dir);
      }
      if (found.has(key)) return;
      found.add(key);
      const item = packages[key];
      for (const next of Object.keys({
        ...item.dependencies,
        ...item.optionalDependencies,
        ...item.peerDependencies,
      }))
        visit(next, key);
    }
    names.forEach((n) => visit(n));
    return found;
  }
  function ownBytes(dir) {
    let size = 0;
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.name === "node_modules" || file.isSymbolicLink()) continue;
      const pathname = join(dir, file.name);
      size += file.isDirectory() ? ownBytes(pathname) : statSync(pathname).size;
    }
    return size;
  }
  const rest = transitive(roots.filter((x) => !aiRoots.includes(x) && !piRoots.includes(x)));
  const layers = { pi: transitive(piRoots), "ai-sdk": transitive(aiRoots) };
  const sizes = new Map();
  const piFiles = readdirSync(join(source, "pi"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => join("pi", f));
  const files = {
    pi: piFiles,
    "ai-sdk": ["aiSdk.ts", "sdkProviders.ts", "localModelMiddleware.ts", "providerDeadlines.ts"],
  };
  return Object.fromEntries(
    layerNames.map((layer) => {
      const other = layers[layer === "pi" ? "ai-sdk" : "pi"];
      let allBytes = 0,
        uniqueBytes = 0;
      for (const key of layers[layer]) {
        if (!sizes.has(key)) sizes.set(key, ownBytes(join(backend, key)));
        allBytes += sizes.get(key);
        if (!other.has(key) && !rest.has(key)) uniqueBytes += sizes.get(key);
      }
      const lines = files[layer].reduce(
        (n, file) => n + readFileSync(join(source, file), "utf8").trimEnd().split("\n").length,
        0,
      );
      return [
        layer,
        {
          sourceLines: lines,
          directDependencies: (layer === "pi" ? piRoots : aiRoots).length,
          installedPackageLocations: layers[layer].size,
          transitiveBytes: allBytes,
          exclusiveBytes: uniqueBytes,
        },
      ];
    }),
  );
}

function percentile(samples, pct) {
  const sorted = samples.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * pct;
  return sorted[Math.floor(pos)] + (sorted[Math.ceil(pos)] - sorted[Math.floor(pos)]) * (pos % 1);
}
const sum = (values) => values.reduce((a, b) => a + b, 0);

function requestCost(step, rates) {
  const cacheRead = step.cacheReadTokens ?? 0;
  const cacheWrite = step.cacheWriteTokens ?? 0;
  const usage = {
    input: step.inputTokens - cacheRead - cacheWrite,
    output: step.outputTokens,
    cacheRead,
    cacheWrite,
    cost: {},
  };
  return calculateCost({ cost: rates }, usage).total;
}

function summarize(s, rates) {
  const steps = s.turns.flatMap((t) => t.steps);
  const tokens = (key) => steps.length ? sum(steps.map((x) => x[key] ?? 0)) : null;
  // An HTTP attempt can fail before the model reports usage. The request
  // counter alone cannot establish how many tokens that attempt consumed.
  const completeUsage = steps.length > 0 && s.turns.every(
    (turn) => !turn.failure && turn.steps.length > 0 && turn.steps.length === turn.requests,
  );
  const input = tokens("inputTokens"),
    cached = tokens("cacheReadTokens"),
    written = tokens("cacheWriteTokens"),
    output = tokens("outputTokens");
  return {
    ms: sum(s.turns.map((t) => t.elapsedMs)),
    ttft: s.turns[0]?.firstTextMs,
    perStep: steps.map((step) => step.elapsedMs),
    input,
    cached,
    written,
    output,
    completeUsage,
    cost: rates && completeUsage
      ? sum(steps.map((step) => requestCost(step, rates)))
      : null,
    errors: s.turns.filter((t) => t.failure).length,
    retries: sum(
      s.turns.map((t) => Math.max(0, t.requests - (t.steps.length + (t.failure ? 1 : 0)))),
    ),
    passed: s.turns.length === s.expectedTurns && s.turns.every((t) => t.passed),
  };
}

/** Two-sided exact paired sign test; discard ties. This avoids assuming
 * normally distributed request durations for ten interleaved samples. */
function signTest(differences) {
  const up = differences.filter((d) => d > 0).length;
  const down = differences.filter((d) => d < 0).length;
  const n = up + down;
  let probability = 2 ** -n;
  let tail = probability;
  for (let k = 1; k <= Math.min(up, down); k++) {
    probability *= (n - k + 1) / k;
    tail += probability;
  }
  return Math.min(1, 2 * tail);
}

export function report(run) {
  const lines = [
    "# Desktop model-layer comparison",
    "",
    `Mode **${run.mode}** · ${run.platform} · model \`${run.start.pi.model}\` · ${run.rounds} alternating rounds per layer · ${run.created}`,
    "",
    `Host ${run.cpu}, kernel ${run.kernel}. Packaged model code and dependency lock SHA-256 \`${run.backendDigest}\`.`,
    "",
    "Each round runs the same synthetic session in two persistent packaged Electron backend processes. The HTTP server, model entry points and callbacks are from the packaged application. The schema probe is stubbed and background workers are off. Times are milliseconds. Token and cost figures are per scenario. Fixture usage is synthesized by the loopback server. Costs use per-million-token rates from the packaged catalog or the supplied rates. A dash indicates unavailable data.",
    "",
    "| Scenario | Layer | Passes | First text p50/p90 | Total p50/p90 | Step p50/p90 | Input p50/p90 | Output p50/p90 | Cache read/write p50/p90 | USD p50/p90 | Errors / retries |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  const names = run.sessions[0].scenarios.map((s) => s.name);
  const deltas = [];
  const usageNotes = [];
  const summary = {};
  for (const name of names) {
    const results = {};
    for (const layer of layerNames) {
      const rows = run.sessions
        .filter((s) => s.layer === layer)
        .map((s) =>
          summarize(
            s.scenarios.find((x) => x.name === name),
            run.rates,
          ),
        );
      const summarizeValues = (key) => {
        const values = rows.flatMap((r) => r[key] ?? []);
        return [percentile(values, 0.5), percentile(values, 0.9)];
      };
      const pct = Object.fromEntries(
        ["ttft", "ms", "perStep", "input", "output", "cached", "written", "cost"].map((key) => [
          key,
          summarizeValues(key),
        ]),
      );
      const pair = (key, digits = 1) =>
        pct[key].map((x) => (x == null ? "–" : Number(x.toFixed(digits)))).join("/");
      const errors = sum(rows.map((r) => r.errors)),
        retries = sum(rows.map((r) => r.retries)),
        passes = rows.filter((r) => r.passed).length;
      const complete = rows.filter((r) => r.completeUsage).length;
      const missing = rows.filter((r) => r.input === null).length;
      const partial = rows.length - complete - missing;
      const usageRounds = { complete, partial, missing };
      const row = { passes, errors, retries, ...pct, usageRounds };
      if (partial || missing) {
        usageNotes.push(`- **${name}, ${layer}** · ${complete} complete, ${partial} partial, ${missing} missing.`);
      }
      (summary[name] ??= {})[layer] = row;
      results[layer] = rows;
      lines.push(
        `| ${name} | ${layer} | ${passes}/${rows.length} | ${pair("ttft")} | ${pair("ms")} | ${pair("perStep")} | ${pair("input", 0)} | ${pair("output", 0)} | ${pair("cached", 0)} · ${pair("written", 0)} | ${pair("cost", 6)} | ${errors} / ${retries} |`,
      );
    }
    const diffs = results.pi.map((row, i) => row.ms - results["ai-sdk"][i].ms);
    const delta = 100 * (summary[name].pi.ms[0] / summary[name]["ai-sdk"].ms[0] - 1);
    const uncertainty = signTest(diffs);
    summary[name].pairedSignP = uncertainty;
    const invalid = [...results.pi, ...results["ai-sdk"]].some((r) => !r.passed);
    deltas.push(
      `- **${name}** · Pi median ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%${delta > 10 ? " · exceeds 10% slower threshold" : ""}${uncertainty >= 0.05 ? " · direction is unresolved at this sample size" : ""} · paired sign-test p=${uncertainty.toFixed(3)}${invalid ? " · failed quality checks limit interpretation" : ""}.`,
    );
  }
  if (usageNotes.length) {
    lines.push(
      "", "## Token measurements", "",
      "Token percentiles include the reported subtotals for partial rounds. Rounds with no reported steps are omitted. Cost percentiles include only completed rounds with a usage record for every observed model request.",
      "", ...usageNotes,
    );
  }
  lines.push(
    "",
    "## Paired total time",
    "",
    "Paired two-sided sign tests use one total time per layer per round. A p-value of 0.05 or higher means this sample cannot distinguish a consistent direction from run-to-run noise. Differences are descriptive, with no correction for multiple scenarios.",
    "",
    ...deltas,
    "",
    "## Search and answer quality",
    "",
    run.mode === "fixture"
      ? "Both layers use the same offline search fixture. This measures layer overhead and citation handling only."
      : "Pi uses DuckDuckGo and the AI SDK uses OpenAI provider search. This row compares search systems. It is excluded from layer-only interpretation.",
    "",
    "Search passes require an official source in a search result or citation event and the court URL in the answer. The document scenario checks the exact quote against the source with Mike’s verifier and checks the answer for the citation marker. The reasoning scenario checks the numeric answer and records whether the provider exposed reasoning. Each 20-turn session must answer all 20 turns. Raw quality outcomes and step samples are in JSON.",
    "",
    "## Backend process and package",
    "",
    "| Layer | HTTP ready ms | Model preload ready ms | RSS after startup MiB | RSS after session MiB | Source lines | Direct / transitive packages | Dependency MiB | Exclusive MiB |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const layer of layerNames) {
    const start = run.start[layer],
      end = run.sessions.filter((s) => s.layer === layer).at(-1);
    const f = run.footprint[layer];
    const mb = (value) => (value / 1048576).toFixed(1);
    lines.push(
      `| ${layer} | ${start.httpReadyMs.toFixed(1)} | ${start.preloadReadyMs.toFixed(1)} | ${mb(start.initialRss)} | ${mb(end.rss)} | ${f.sourceLines} | ${f.directDependencies} / ${f.installedPackageLocations} | ${mb(f.transitiveBytes)} | ${mb(f.exclusiveBytes)} |`,
    );
  }
  lines.push(
    "",
    "HTTP readiness is elapsed process time to the first successful /health response (10 ms polling). Preload readiness additionally waits for the selected layer’s ordinary startup preload, which is a no-op for the AI SDK. RSS is sampled in that same backend after preload and at the end of its final round. Source lines exclude shared code and tests. Transitive size counts installed package files; exclusive size excludes packages used by the other layer or by any other direct backend dependency.",
    "",
    "## Verification scope",
    "",
    run.mode === "fixture"
      ? "Both layers exercised the loopback OpenAI-compatible fixture. No external provider was contacted."
      : `OpenAI was contacted on both layers. Scenario pass counts above indicate which behaviors were verified live for ${run.start.pi.model}.`,
    "",
    "Desktop Pi supplies Mike's DuckDuckGo search tools. The AI SDK switch can supply the provider's native search and citation events. The remaining scenarios exercise the same public stream, tool, and usage callbacks.",
    "",
  );
  return { summary, markdown: lines.join("\n") };
}
