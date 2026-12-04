// Default is the keyless loopback fixture. For the paid comparison:
// MIKE_E2E_OPENAI_KEY=... npm run e2e:pi-compare -- --live
import { fork } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { cpus, release } from "node:os";
import { once } from "node:events";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { packagedAppBinary } from "./helpers.mjs";
import { startFixture } from "./compare/fixture.mjs";
import { footprint, modelRates, report } from "./compare/report.mjs";
import { localEnvironment } from "../src/local/environment.js";

const flags = process.argv.slice(2);
if (flags.some((f) => !["--live", "--fixture"].includes(f)) || new Set(flags).size > 1)
  throw Error("Use --fixture or --live");
const mode = flags.includes("--live") ? "live" : "fixture";
if (mode === "live" && !process.env.MIKE_E2E_OPENAI_KEY)
  throw Error("--live requires MIKE_E2E_OPENAI_KEY");
const rounds = Number(process.env.MIKE_COMPARE_ROUNDS ?? 10);
if (!Number.isSafeInteger(rounds) || rounds < 10) throw Error("Use at least 10 paired rounds");
const desktop = resolve(import.meta.dirname, "..");
const binary = packagedAppBinary(desktop);
const backend = resolve(binary, "../../Resources/local-stack/app/backend");
if (!existsSync(join(backend, "dist/lib/llm/pi/index.js")))
  throw Error("Build and stage the new desktop package first");
const output = resolve(
  process.env.MIKE_COMPARE_OUTPUT || join(import.meta.dirname, "artifacts", "comparison"),
);
await mkdir(output, { recursive: true });
const fixture = await startFixture();
const children = new Map();
const coreDir = join(backend, "dist/lib/llm");
const signature = createHash("sha256");
const files = [
  ...readdirSync(coreDir).filter((f) => f.endsWith(".js")),
  ...readdirSync(join(coreDir, "pi"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => "pi/" + f),
].sort();
for (const file of files) signature.update(file).update(readFileSync(join(coreDir, file)));
signature.update(readFileSync(join(backend, "package-lock.json")));
const run = {
  mode,
  rounds,
  backendDigest: signature.digest("hex"),
  cpu: cpus()[0]?.model,
  kernel: release(),
  created: new Date().toISOString(),
  platform: `${process.platform}-${process.arch}`,
  start: {},
  sessions: [],
  footprint: footprint(backend, resolve(desktop, "../backend/src/lib/llm")),
};

async function freePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}
function response(child, timeout) {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      child.off("exit", exit);
      child.off("message", receive);
      child.off("error", fail);
    };
    const fail = (error) => {
      clean();
      reject(error);
    };
    const exit = (code) => fail(Error("Comparison worker exited with code " + code));
    const receive = (message) => {
      clean();
      if (message.fatal) reject(Error(message.fatal));
      else resolve(message);
    };
    const timer = setTimeout(() => fail(Error("Comparison worker timed out")), timeout);
    child.once("exit", exit);
    child.once("message", receive);
    child.once("error", fail);
  });
}

try {
  for (const layer of ["pi", "ai-sdk"]) {
    const child = fork(join(import.meta.dirname, "compare/worker.mjs"), [backend, mode], {
      execPath: binary,
      cwd: backend,
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: localEnvironment({
        ELECTRON_RUN_AS_NODE: "1",
        NODE_ENV: "development",
        HOST: "127.0.0.1",
        PORT: String(await freePort()),
        WORKERS_MODE: "none",
        MIKE_DESKTOP_BACKEND: "1",
        MIKE_DESKTOP_MODEL_LAYER: layer,
        OLLAMA_BASE_URL: fixture.origin + "/v1",
        SUPABASE_URL: fixture.origin,
        SUPABASE_PUBLISHABLE_KEY: "benchmark-anon",
        SUPABASE_SECRET_KEY: "benchmark-service",
        ...(mode === "live" && {
          MIKE_E2E_OPENAI_KEY: process.env.MIKE_E2E_OPENAI_KEY,
          MIKE_E2E_OPENAI_MODEL_ID: process.env.MIKE_E2E_OPENAI_MODEL_ID || "gpt-6-luna",
        }),
      }),
    });
    children.set(layer, child);
    run.start[layer] = await response(child, 90_000);
  }
  run.rates = await modelRates(backend, mode, run.start.pi.model, process.env.MIKE_COMPARE_RATES);
  for (let n = 0; n < rounds; n++) {
    for (const layer of n % 2 ? ["ai-sdk", "pi"] : ["pi", "ai-sdk"]) {
      const child = children.get(layer);
      const session = response(child, 90 * 60_000);
      child.send({ round: n + 1 });
      run.sessions.push(await session);
    }
    console.log(`Finished paired round ${n + 1}/${rounds}`);
  }
  const { markdown, summary } = report(run);
  const file = join(
    output,
    `${mode}-${run.created.replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`,
  );
  await Promise.all([
    writeFile(file + ".md", markdown),
    writeFile(file + ".json", JSON.stringify({ ...run, summary }, null, 2)),
  ]);
  console.log(`Comparison report: ${file}.md\nRaw measurements: ${file}.json`);
  if (
    Object.values(summary).some((row) =>
      ["pi", "ai-sdk"].some((layer) => row[layer].passes < rounds),
    )
  ) {
    process.exitCode = 1;
    console.error(
      "One or more scenarios failed a quality or provider check. The report includes all samples.",
    );
  }
} finally {
  for (const child of children.values()) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const closed = once(child, "exit");
    child.kill("SIGTERM");
    await closed;
  }
  await fixture.close();
}
