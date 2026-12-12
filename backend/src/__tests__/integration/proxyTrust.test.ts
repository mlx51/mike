import request from "supertest";
import { expect, it, vi } from "vitest";

vi.hoisted(() => {
    process.env.TRUST_PROXY_HOPS = "0";
    process.env.RATE_LIMIT_GENERAL_MAX = "1";
});

import { app } from "../../app";

it("keeps a direct caller in one IP bucket when forwarding headers change", async () => {
    const first = await request(app).get("/health").set("X-Forwarded-For", "203.0.113.1");
    const second = await request(app).get("/health").set("X-Forwarded-For", "203.0.113.2");
    expect(first.status).toBe(200);
    expect(second.status).toBe(429);
});
