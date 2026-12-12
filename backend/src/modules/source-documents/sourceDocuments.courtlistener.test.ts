import express, { type RequestHandler } from "express";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";
import { sourceDocumentsRouter } from "./sourceDocuments.routes";

const guardedFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp/client", () => ({ guardedFetch }));
vi.mock("../../lib/mcpConnectors", () => ({}));
vi.mock("../../lib/supabase", () => ({ createServerSupabase: () => ({}) }));
vi.mock("../../lib/workspace", () => ({
  resolveWorkspaceFilter: async () => ({ ok: true, workspace: null }),
}));
vi.mock("../../middleware/auth", () => ({
  requireAuth: ((_req, res, next) => { res.locals.userId = "u"; next(); }) satisfies RequestHandler,
}));
vi.mock("../user/user.service", () => ({
  getUserModelSettings: async () => ({ api_keys: { courtlistener: "token" } }),
}));

const app = express().use("/documents", sourceDocumentsRouter);
afterEach(() => vi.unstubAllEnvs());

it("answers case throttling with a safe retry delay and no upstream body", async () => {
  vi.stubEnv("COURTLISTENER_BULK_DATA_ENABLED", "false");
  guardedFetch.mockResolvedValueOnce(Response.json({
    detail: "private upstream detail. Request available in 42 seconds.",
  }, { status: 429 }));
  const response = await request(app).get("/documents/case:123");
  expect(response.status).toBe(429);
  expect(response.body).toMatchObject({ code: "rate_limited", retry_after: 42 });
  expect(response.text).not.toContain("private upstream detail");
});

it("hydrates a complete opinion in the source panel", async () => {
  vi.stubEnv("COURTLISTENER_BULK_DATA_ENABLED", "false");
  const text = "a".repeat(55_000) + " final paragraph";
  guardedFetch.mockResolvedValueOnce(Response.json({ results: [{ id: 1, html: `<p>${text}</p>` }] }));
  const response = await request(app).get("/documents/case:123");
  expect(response.status).toBe(200);
  expect(response.body.subdocuments[0].html.endsWith(" final paragraph</p>")).toBe(true);
});
