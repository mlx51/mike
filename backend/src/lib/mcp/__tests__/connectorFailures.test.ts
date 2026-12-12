import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Failures of a user's MCP connector that are not ours to fix must not file
// Sentry events, and one that is ours (a tool cache write that breaks a
// unique constraint) must not happen at all.
const mocks = vi.hoisted(() => ({
    connect: vi.fn(),
    callTool: vi.fn(),
    listTools: vi.fn(),
    guardedFetch: vi.fn(),
    reportError: vi.fn((..._args: unknown[]) => null),
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
    Client: class {
        connect = mocks.connect;
        callTool = mocks.callTool;
        listTools = mocks.listTools;
        close = async () => {};
    },
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
    StreamableHTTPClientTransport: class {},
}));
vi.mock("../client", async (original) => ({
    ...(await original<typeof import("../client")>()),
    validateRemoteMcpUrl: async (url: string) => url,
    guardedFetch: (...args: unknown[]) => mocks.guardedFetch(...args),
}));
vi.mock("../../observability/sentry", async (original) => ({
    ...(await original<Record<string, unknown>>()),
    reportError: (...args: unknown[]) => mocks.reportError(...args),
}));

import { executeMcpToolCall, refreshUserMcpConnectorTools } from "../servers";
import { openaiToolName } from "../client";
import type { ConnectorRow, Db } from "../types";
import { personalConnectorOwner } from "../../connectorOwner";

const SERVER = "https://mcp.example.com/mcp";

function connectorRow(): ConnectorRow {
    return {
        id: "b3423340-0000-0000-0000-000000000000",
        user_id: "u1",
        name: "Commenda Demo",
        transport: "streamable_http",
        server_url: SERVER,
        auth_type: "none",
        enabled: true,
        tool_policy: {},
        encrypted_auth_config: null,
        auth_config_iv: null,
        auth_config_tag: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
    } as ConnectorRow;
}

/** A tool-call fixture: every lookup returns the one connector and tool. */
function callDb() {
    const connector = connectorRow();
    const tool = {
        id: "t1",
        connector_id: connector.id,
        tool_name: "search",
        openai_tool_name: "mcp_demo_search",
        enabled: true,
        annotations: { readOnlyHint: true },
        requires_confirmation: false,
    };
    const chain = {
        select: () => chain,
        eq: () => chain,
        filter: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({
            data: { ...tool, user_mcp_connectors: connector },
            error: null,
        }),
        insert: async () => ({ error: null }),
    };
    return { db: { from: () => chain } as unknown as Db, tool };
}

type ToolRow = { id: string; tool_name: string; openai_tool_name: string };

/**
 * A tool cache that enforces the table's unique(openai_tool_name) the way
 * Postgres does: across the batch and against rows it does not update.
 */
function cacheDb(initial: ToolRow[] = []) {
    const connector = connectorRow();
    let rows = [...initial];
    const from = (table: string) => {
        const chain = {
            select: () => chain,
            eq: () => chain,
            order: () => chain,
            limit: () => chain,
            gt: () => chain,
            in: (_column: string, ids: string[]) => {
                rows = rows.filter((row) => !ids.includes(row.id));
                return Promise.resolve({ error: null });
            },
            delete: () => chain,
            single: async () => ({ data: connector, error: null }),
            maybeSingle: async () => ({ data: null, error: null }),
            upsert: async (batch: ToolRow[]) => {
                const kept = rows.filter(
                    (row) => !batch.some((b) => b.tool_name === row.tool_name),
                );
                const names = [...kept, ...batch].map((row) => row.openai_tool_name);
                if (new Set(names).size !== names.length)
                    return { error: { code: "23505", message: "duplicate key" } };
                rows = [
                    ...kept,
                    ...batch.map((b, i) => ({ ...b, id: `new-${i}` })),
                ];
                return { error: null };
            },
            then: (resolve: (value: unknown) => unknown) =>
                Promise.resolve({
                    data: table === "user_mcp_connector_tools" ? rows : [],
                    error: null,
                }).then(resolve),
        };
        return chain;
    };
    return { db: { from } as unknown as Db, rows: () => rows };
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue(undefined);
    mocks.guardedFetch.mockResolvedValue(new Response(null, { status: 404 }));
});
afterEach(() => vi.restoreAllMocks());

describe("MCP tool calls in Sentry", () => {
    it("does not report a tool error result the server returned", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        mocks.callTool.mockResolvedValue({
            isError: true,
            content: [{ type: "text", text: "Unknown jurisdiction" }],
        });
        const { db, tool } = callDb();

        const { event } = await executeMcpToolCall(
            personalConnectorOwner("u1"),
            tool.openai_tool_name,
            {},
            db,
        );

        expect(event.status).toBe("error");
        expect(event.error).toBe("Unknown jurisdiction");
        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            "[mcp-connectors] tool call rejected by server",
            expect.objectContaining({ toolName: "search" }),
        );
    });

    it("does not report a connector that needs authorization", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        mocks.connect.mockRejectedValue(Object.assign(new Error("Unauthorized"), { code: 401 }));
        mocks.guardedFetch.mockImplementation(async (url: string) => {
            if (url === SERVER)
                return new Response(null, {
                    status: 401,
                    headers: {
                        "www-authenticate":
                            'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
                    },
                });
            if (url.includes("oauth-protected-resource"))
                return Response.json({ authorization_servers: ["https://auth.example.com"] });
            return Response.json({
                authorization_endpoint: "https://auth.example.com/authorize",
                token_endpoint: "https://auth.example.com/token",
            });
        });
        const { db, tool } = callDb();

        const { event } = await executeMcpToolCall(
            personalConnectorOwner("u1"),
            tool.openai_tool_name,
            {},
            db,
        );

        expect(event.status).toBe("error");
        expect(event.error).toContain("OAuth authorization is required");
        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            "[mcp-connectors] tool call needs authorization",
            expect.objectContaining({ toolName: "search" }),
        );
    });

    it("reports the real failure, not OAuth, when the server has no OAuth metadata", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const transportError = new Error("socket hang up");
        mocks.connect.mockRejectedValue(transportError);
        const { db, tool } = callDb();

        const { event } = await executeMcpToolCall(
            personalConnectorOwner("u1"),
            tool.openai_tool_name,
            {},
            db,
        );

        expect(event.error).not.toContain("OAuth");
        expect(mocks.reportError).toHaveBeenCalledTimes(1);
        expect(mocks.reportError.mock.calls[0][0]).toMatchObject({
            kind: "mcp.call_failed",
            cause: transportError,
        });
    });
});

describe("MCP tool cache names", () => {
    const longA = "get_indirect_tax_registration_status";
    const longB = "get_indirect_tax_registration_details";

    it("refreshes a server whose tool names collide once slugged", async () => {
        mocks.listTools.mockResolvedValue({
            tools: [
                { name: longA, inputSchema: { type: "object" } },
                { name: longB, inputSchema: { type: "object" } },
                { name: "Search-Docs", inputSchema: { type: "object" } },
                { name: "search_docs", inputSchema: { type: "object" } },
            ],
        });
        const cache = cacheDb();

        await refreshUserMcpConnectorTools("u1", connectorRow().id, cache.db);

        expect(cache.rows().map((row) => row.tool_name).sort()).toEqual(
            ["Search-Docs", longB, longA, "search_docs"].sort(),
        );
        expect(mocks.reportError).not.toHaveBeenCalled();
    });

    it("refreshes a server that renamed a tool to one with the same slug", async () => {
        const plain = openaiToolName(connectorRow(), "search_docs");
        mocks.listTools.mockResolvedValue({
            tools: [{ name: "search_docs", inputSchema: { type: "object" } }],
        });
        const cache = cacheDb([{ id: "old", tool_name: "Search-Docs", openai_tool_name: plain }]);

        await refreshUserMcpConnectorTools("u1", connectorRow().id, cache.db);

        expect(cache.rows()).toEqual([
            expect.objectContaining({ tool_name: "search_docs", openai_tool_name: plain }),
        ]);
        expect(mocks.reportError).not.toHaveBeenCalled();
    });
});
