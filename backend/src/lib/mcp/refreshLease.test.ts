import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleMcpRefreshToken } from "../../modules/user/user.mcpJobs";
import type { DbJob } from "../dbq/types";
import { guardedFetch, encryptString, decryptString } from "./client";
import { DbMcpOAuthProvider, refreshOAuthAccessToken } from "./oauth";
import type { ConnectorRow, Db, OAuthTokenRow } from "./types";

vi.mock("./client", async original => ({
    ...(await original<typeof import("./client")>()),
    guardedFetch: vi.fn(),
}));

beforeEach(() => {
    vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-encryption");
    vi.mocked(guardedFetch).mockReset().mockImplementation(async () =>
        Response.json({ access_token: "new", refresh_token: "rotated", token_type: "Bearer", expires_in: 3600 }));
});
afterEach(() => vi.unstubAllEnvs());

function encrypted(prefix: string, value: string) {
    const { encrypted, iv, tag } = encryptString(value);
    return { [`encrypted_${prefix}_token`]: encrypted, [`${prefix}_token_iv`]: iv, [`${prefix}_token_tag`]: tag };
}

function fixture() {
    const connector = { id: crypto.randomUUID(), server_url: "https://mcp.example.com/mcp" } as ConnectorRow;
    const token = {
        connector_id: connector.id, grant_id: crypto.randomUUID(), client_id: "client",
        token_endpoint: "https://auth.example.com/token", expires_at: new Date(Date.now() - 1000).toISOString(),
        ...encrypted("access", "expired"), ...encrypted("refresh", "original"),
    } as OAuthTokenRow;
    let owner: string | null = null;
    const db = {
        from(table: string) {
            const query = {
                select: () => query,
                eq: () => query,
                maybeSingle: async () => ({ data: { ...token }, error: null }),
                update: () => query,
                upsert: async (patch: object) => {
                    if (table === "user_mcp_oauth_tokens") Object.assign(token, patch);
                    return { error: null };
                },
            };
            return query;
        },
        rpc: vi.fn(async (name: string, args: Record<string, string>) => {
            const match = args.p_connector === connector.id && args.p_grant === token.grant_id &&
                args.p_previous === token.encrypted_refresh_token;
            if (name === "claim_mcp_refresh" && match && !owner) {
                owner = args.p_owner; token.refresh_owner = owner;
                return { data: true, error: null };
            }
            if (name === "finish_mcp_refresh" && match && owner === args.p_owner) {
                if (args.p_patch) Object.assign(token, args.p_patch);
                owner = null; token.refresh_owner = null;
                return { data: true, error: null };
            }
            return { data: false, error: null };
        }),
    } as unknown as Db;
    const provider = new DbMcpOAuthProvider(db, connector, "user", "use", "https://app.example.com/callback");
    const job = { payload: { connectorId: connector.id } } as unknown as DbJob;
    return { db, token, provider, job };
}

it("deduplicates simultaneous refreshes and a stale retry", async () => {
    const { token, db } = fixture();
    const old = { ...token };
    await Promise.all([refreshOAuthAccessToken(old, db), refreshOAuthAccessToken(old, db)]);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    await refreshOAuthAccessToken(old, db);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(decryptString(token.encrypted_refresh_token, token.refresh_token_iv, token.refresh_token_tag)).toBe("rotated");
});

it("the SDK's lazy refresh and worker share a rotating grant and keep the winner", async () => {
    const { db, provider, job, token } = fixture();
    const saved = await provider.tokens();
    const grant = token.grant_id;
    const { refreshAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");
    const [outcome] = await Promise.all([
        refreshAuthorization(new URL("https://auth.example.com"), {
            refreshToken: saved!.refresh_token!,
            clientInformation: { client_id: "client" },
            fetchFn: provider.fetch,
        }),
        handleMcpRefreshToken(db, job),
    ]);
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(outcome.access_token).toBe("new");
    expect(outcome.refresh_token).toBe("rotated");
    const originalCipher = token.encrypted_access_token;
    await provider.saveTokens(outcome);
    expect(token.grant_id).toBe(grant);
    expect(token.encrypted_access_token).toBe(originalCipher);
});

it("does not overwrite an interactive reconnection during the exchange", async () => {
    const { token, db } = fixture();
    vi.mocked(guardedFetch).mockImplementationOnce(async () => {
        Object.assign(token, encrypted("access", "replacement"), encrypted("refresh", "other-grant"),
            { grant_id: crypto.randomUUID() });
        return Response.json({ access_token: "stale", token_type: "Bearer" });
    });
    await expect(refreshOAuthAccessToken({ ...token }, db)).rejects.toThrow(/lost ownership/);
    expect(decryptString(token.encrypted_access_token, token.access_token_iv, token.access_token_tag)).toBe("replacement");
});

it("releases a failed exchange, retries, and retains an omitted refresh token", async () => {
    const { token, db } = fixture();
    const before = token.encrypted_refresh_token;
    vi.mocked(guardedFetch).mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ access_token: "new", token_type: "Bearer" }));
    await expect(refreshOAuthAccessToken({ ...token }, db)).rejects.toMatchObject({ permanent: false });
    expect(token.refresh_owner).toBeNull();
    await refreshOAuthAccessToken({ ...token }, db);
    expect(token.encrypted_refresh_token).not.toBe(before);
    expect(decryptString(token.encrypted_refresh_token, token.refresh_token_iv, token.refresh_token_tag)).toBe("original");
});

it("reuses an intervening rotation when an earlier 401 finishes discovery", async () => {
    const { db, provider, job } = fixture();
    const sent = await provider.tokens();
    vi.mocked(guardedFetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await provider.fetch("https://mcp.example.com/mcp", {
        headers: { Authorization: "Bearer " + sent!.access_token },
    });
    await handleMcpRefreshToken(db, job);
    const fresh = await provider.tokens();
    const { refreshAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");
    const outcome = await refreshAuthorization(new URL("https://auth.example.com"), {
        refreshToken: fresh!.refresh_token!,
        clientInformation: { client_id: "client" },
        fetchFn: provider.fetch,
    });
    expect(outcome.access_token).toBe("new");
    expect(guardedFetch).toHaveBeenCalledTimes(2); // Original 401 and worker rotation.
});
