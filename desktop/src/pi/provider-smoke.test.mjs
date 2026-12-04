// Exercise the live runner's same-origin requests and response assertions with
// synthetic HTTP event streams. No provider credentials or packaged app needed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { comparisonSearchResult, countWords, quality } from "../../e2e/compare/session.mjs";
import { verifyProviderInWorkspace } from "../../e2e/pi-live-provider.mjs";

const profile = { provider: "azure", model: "azure/demo", key: "fixture-key", settings: { endpoint: "demo" } };
const delta = text => ({ type: "content_delta", text });
const tool = { type: "tool_call_start", name: "list_workflows" };
const steps = [
  [delta("PINEAPPLE")],
  [tool, delta("Clause comparison")],
  [{ type: "reasoning_delta", text: "13 rows times 17." }, delta("217")],
  [{ type: "error", safe_to_display: true, code: "invalid_api_key" }],
];

function harness(t, replacements = {}, done = true) {
  const requests = [];
  let turn = 0;
  t.mock.method(globalThis, "fetch", async (route, options) => {
    const body = options.body && JSON.parse(options.body);
    requests.push({ route, method: options.method, body });
    if (route === "/api/workflows?type=assistant") return Response.json([{ title: "Clause comparison" }]);
    if (route !== "/api/chat") return Response.json({});
    const events = replacements[turn] ?? steps[turn];
    turn++;
    const frames = events.map(event => "data: " + JSON.stringify(event));
    if (done) frames.push("data: [DONE]");
    return new Response(frames.join("\r\n\r\n"), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  });
  return { requests, page: { evaluate: (callback, args) => callback(args) } };
}

describe("live provider smoke assertions against fixture streams", () => {
  it("saves the account model, runs distinct turns and checks the rejected credential", async t => {
    const { page, requests } = harness(t);
    assert.deepEqual(await verifyProviderInWorkspace(page, profile), { reasoningDeltas: true });
    const [saved, configured] = requests;
    assert.deepEqual(saved, {
      method: "PUT", route: "/api/user/api-keys/azure",
      body: { api_key: profile.key, settings: profile.settings },
    });
    assert.deepEqual(configured.body, { azureModels: ["demo"] });
    const chats = requests.filter(({ route }) => route === "/api/chat");
    assert.deepEqual(chats.map(({ body }) => body.reasoning), ["none", "none", "high", "none"]);
    assert.ok(chats.every(({ body }) => body.model === profile.model && body.messages.length === 1));
    assert.notEqual(requests.at(-2).body.api_key, profile.key);
  });
  it("requires the stream terminator even after an apparently complete answer", async t => {
    const { page } = harness(t, {}, false);
    await assert.rejects(verifyProviderInWorkspace(page, profile), /without its final event/);
  });
  it("rejects an invented workflow name after a tool-start event", async t => {
    const { page } = harness(t, { 1: [tool, delta("A name absent from the workspace")] });
    await assert.rejects(verifyProviderInWorkspace(page, profile), /Workflow tool round trip failed/);
  });
  it("rejects unrelated provider failures in the bad-key scenario", async t => {
    const { page } = harness(t, { 3: [{ type: "error", message: "Service unavailable" }] });
    await assert.rejects(verifyProviderInWorkspace(page, profile), /bad-key error/);
  });
});

it("requires a court URL in both the retrieved sources and the answer", () => {
  const passes = (text, officialResult = true) => quality("web search", text, { officialResult });
  assert.ok(passes("[Official website](https://www.supremecourt.uk/cases)"));
  assert.ok(passes("See https://supremecourt.uk."));
  assert.equal(passes("See https://supremecourt.uk.example.org"), false);
  assert.equal(passes("[https://supremecourt.uk](https://example.org)"), false);
  assert.equal(passes("See https://supremecourt.uk", false), false);
});

it("returns a failed desktop search to the model without crediting an unverified URL", () => {
  const facts = { officialResult: false };
  const content = JSON.stringify({ error_code: "failed", retryable: true });
  const call = { id: "c1", name: "web_search", input: { query: "fixture query" } };
  const result = comparisonSearchResult(call.id, {
    content,
    event: { type: "web_search", error_code: "failed", query: call.input.query, results: [] },
  }, facts);
  assert.deepEqual(result, { tool_use_id: "c1", content });
  assert.deepEqual(facts, { officialResult: false, searchErrorCode: "failed" });
  assert.equal(quality("web search", "https://supremecourt.uk", facts), false);
});

it("records the same word count used by the long-answer quality gate", () => {
  assert.equal(countWords("  \n "), 0);
  for (const n of [649, 650, 950, 951]) {
    const text = " word\n".repeat(n);
    assert.equal(countWords(text), n);
    assert.equal(quality("long", text, {}), n >= 650 && n <= 950);
  }
});
