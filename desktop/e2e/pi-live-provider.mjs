// Runs through authenticated routes in a fresh packaged workspace, using the
// same profile, tool permissions and streamed events as the desktop composer.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { launchWorkspace, openAssistant } from "./pi-workspace.mjs";

const profileFields = {
  openrouter: "openRouterModels",
  vercel: "vercelModels",
  "opencode-go": "openCodeGoModels",
  bedrock: "bedrockModels",
  azure: "azureModels",
  "azure-foundry": "azureFoundryModels",
  vertex: "vertexModels",
  xai: "xaiModels",
  custom: "customModels",
};

function rejectedKey(provider, key) {
  if (provider !== "vertex") return "sk-invalid-mike-live-test-0000000000000000000000000000";
  // A valid service-account document with a mismatched signing key exercises
  // token rejection at Google instead of failing local JSON validation.
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return JSON.stringify({
    ...JSON.parse(key),
    private_key: privateKey.export({ format: "pem", type: "pkcs8" }),
  });
}

// Serialized by Playwright and executed in the same-origin browser context.
// Return only HTTP status for settings writes, never the credential status body.
async function workspaceRequest({ route, method, body }) {
  const response = await fetch("/api" + route, {
    method,
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...(route === "/chat" && { Accept: "text/event-stream" }),
    },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`Workspace rejected ${route} with HTTP ${response.status}`);
  if (method === "GET") return response.json();
  if (route !== "/chat") return;
  if (!response.headers.get("Content-Type")?.startsWith("text/event-stream")) {
    throw new Error("Chat did not return an event stream");
  }
  const frames = (await response.text())
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  if (frames.pop() !== "[DONE]") throw new Error("Chat ended without its final event");
  try {
    const events = frames.map((frame) => JSON.parse(frame));
    return {
      text: events
        .filter((event) => event.type === "content_delta")
        .map((event) => event.text)
        .join(""),
      tools: events.filter((event) => event.type === "tool_call_start").map((event) => event.name),
      errors: events
        .filter((event) => event.type === "error")
        .map((event) => ({
          code: event.code,
          safe: event.safe_to_display === true,
        })),
      reasoning: events.some((event) => event.type === "reasoning_delta" && event.text),
    };
  } catch {
    throw new Error("Chat returned a malformed event");
  }
}

export async function verifyProviderInWorkspace(page, { provider, model, key, settings }) {
  const request = (route, method, body) => page.evaluate(workspaceRequest, { route, method, body });
  const saveKey = (value) =>
    request("/user/api-keys/" + provider, "PUT", {
      api_key: value,
      ...(settings && { settings }),
    });
  const turn = (content, reasoning = "none") =>
    request("/chat", "POST", {
      model,
      reasoning,
      messages: [{ role: "user", content }],
    });

  await saveKey(key);
  if (profileFields[provider]) {
    assert.ok(
      model.startsWith(provider + "/"),
      "Account models include their Mike provider prefix",
    );
    await request("/user/profile", "PATCH", {
      [profileFields[provider]]: [model.slice(provider.length + 1)],
    });
  }

  const plain = await turn(
    "Join PINE and APPLE in capitals. Reply with the single resulting word.",
  );
  assert.ok(!plain.errors.length && /\bPINEAPPLE\b/.test(plain.text), "Plain response failed");

  const tool = await turn(
    "Call list_workflows now, then reply with the exact title of one returned workflow.",
  );
  const workflows = await request("/workflows?type=assistant", "GET");
  const includesWorkflow = workflows.some(
    ({ title }) =>
      typeof title === "string" &&
      title.trim() &&
      tool.text.toLowerCase().includes(title.toLowerCase()),
  );
  assert.ok(
    !tool.errors.length && tool.tools.includes("list_workflows") && includesWorkflow,
    "Workflow tool round trip failed",
  );

  const reasoned = await turn(
    "A box holds 13 rows of 17 pens. Four pens are removed. How many remain?",
    "high",
  );
  assert.ok(
    !reasoned.errors.length && /\b217\b/.test(reasoned.text),
    "Reasoning-prompt answer failed",
  );

  await saveKey(rejectedKey(provider, key));
  const invalid = await turn("Hello");
  assert.ok(
    invalid.errors.some((error) => error.code === "invalid_api_key" && error.safe) && !invalid.text,
    "A rejected credential must produce Mike's bad-key error",
  );
  return { reasoningDeltas: reasoned.reasoning };
}

export async function checkLiveProvider(provider) {
  assert.ok(
    ["openai", "claude", "gemini", "mistral", ...Object.keys(profileFields)].includes(provider),
    "Choose a Mike provider with request-scoped credentials",
  );
  const prefix = "MIKE_E2E_" + provider.replaceAll("-", "_").toUpperCase();
  const key = process.env[prefix + "_KEY"];
  const model = process.env[prefix + "_MODEL_ID"];
  assert.ok(key && model, `Set ${prefix}_KEY and ${prefix}_MODEL_ID (the Mike model ID)`);
  const settings = JSON.parse(process.env[prefix + "_SETTINGS"] || "null");
  const userData = await mkdtemp(path.join(tmpdir(), "Mike provider smoke "));
  let app;
  try {
    app = await launchWorkspace(userData);
    const page = await openAssistant(app);
    const { reasoningDeltas } = await verifyProviderInWorkspace(page, {
      provider,
      model,
      key,
      settings,
    });
    console.log(
      `${provider} passed plain answer, workflow tool, reasoning prompt and rejected credential. Reasoning deltas observed: ${reasoningDeltas}.`,
    );
  } finally {
    try {
      await app?.close();
    } finally {
      await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
