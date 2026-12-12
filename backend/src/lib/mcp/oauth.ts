import crypto from "crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
    auth as runMcpOAuth,
    type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
    OAuthClientInformationMixed,
    OAuthClientMetadata,
    OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { AppError } from "../appError";
import { createServerSupabase } from "../supabase";
import {
    authConfigPatch,
    base64Url,
    decryptAuthConfig,
    decryptString,
    encryptString,
    guardedFetch,
    loadConnector,
    stateHash,
    validateRemoteMcpUrl,
} from "./client";
import { ConnectorSetupError } from "./errors";
import { mcpOAuthProviderFor } from "./providers";
import {
    CLIENT_INFO,
    OAUTH_STATE_TTL_MS,
    type ConnectorRow,
    type Db,
    type OAuthMetadata,
    type OAuthStateConfig,
    type OAuthTokenRow,
} from "./types";

export class McpOAuthRequiredError extends AppError {
    code = "oauth_required";
    /**
     * Whether re-running the same refresh could ever succeed. False only when
     * the authorization server had a transport-level or 5xx/429 hiccup; true
     * (the default, and every pre-existing throw site) when the grant itself
     * is dead — invalid_grant, invalid_client, a revoked or absent refresh
     * token — and nothing short of the user reconnecting will fix it.
     *
     * Nothing on the request path reads this: it exists so the background
     * mcp.refresh_token job can tell "retry me" from "stop retrying", instead
     * of burning its whole attempt budget replaying a rejected grant.
     */
    readonly permanent: boolean;
    /** The RFC 6749 `error` code from the token endpoint, when it sent one. */
    readonly oauthErrorCode: string | null;
    constructor(
        message = "OAuth authorization is required for this MCP server.",
        options: { permanent?: boolean; oauthErrorCode?: string | null } = {},
    ) {
        super("mcp.oauth_required", message);
        this.permanent = options.permanent ?? true;
        this.oauthErrorCode = options.oauthErrorCode ?? null;
    }
}

function parseWwwAuthenticate(value: string | null): string | null {
    if (!value) return null;
    const match = value.match(/resource_metadata=(?:"([^"]+)"|([^,\s]+))/i);
    return match?.[1] ?? match?.[2] ?? null;
}

async function fetchJson(url: string, init?: RequestInit) {
    // Route through the shared guarded egress helper so this call gets the same
    // HTTPS-only / private-IP / connect-time-pinned / no-redirect protections as
    // the connector transport (closes the raw-fetch SSRF gap in OAuth discovery).
    const response = await guardedFetch(url, init);
    if (!response.ok) {
        throw new Error(`Failed to fetch OAuth metadata (${response.status}).`);
    }
    const parsed = await response.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("OAuth metadata response was not an object.");
    }
    return parsed as Record<string, unknown>;
}

async function discoverProtectedResourceMetadataUrl(serverUrl: string) {
    // The MCP server URL is attacker-influenced, so both discovery probes go
    // through the shared guarded egress helper rather than raw fetch (previously
    // an unvalidated SSRF sink).
    const attempts: Array<() => Promise<Response>> = [
        () => guardedFetch(serverUrl, { method: "GET" }),
        () =>
            guardedFetch(serverUrl, {
                method: "POST",
                headers: {
                    Accept: "application/json, text/event-stream",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: "oauth-discovery",
                    method: "initialize",
                    params: {
                        protocolVersion: "2025-06-18",
                        capabilities: {},
                        clientInfo: CLIENT_INFO,
                    },
                }),
            }),
    ];
    for (const attempt of attempts) {
        const response = await attempt();
        if (response.status === 401) {
            const metadataUrl = parseWwwAuthenticate(
                response.headers.get("www-authenticate"),
            );
            if (metadataUrl) return new URL(metadataUrl, serverUrl).toString();
        }
    }

    const url = new URL(serverUrl);
    const candidates = [
        `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`,
        `${url.origin}/.well-known/oauth-protected-resource`,
    ];
    for (const candidate of candidates) {
        try {
            await fetchJson(candidate);
            return candidate;
        } catch {
            // Try the next well-known form.
        }
    }
    throw new Error("MCP server did not advertise OAuth metadata.");
}

/**
 * Best-effort variant of {@link discoverProtectedResourceMetadataUrl} for
 * seeding the MCP SDK's discovery.
 *
 * The SDK's own RFC 9728 lookup tries the path-aware well-known form first
 * (`/.well-known/oauth-protected-resource/mcp`) and only falls back to the
 * root form on a 4xx. Slack answers the path-aware form with a 302 (an HTML
 * page), so the SDK never reaches the root document that actually exists —
 * it silently proceeds with no resource metadata, which drops both the
 * `scope` (resolved from the metadata's scopes_supported) and the RFC 8707
 * `resource` parameter from the authorization request. Slack then rejects
 * the scopeless request outright ("No scopes requested").
 *
 * Our own prober handles that server shape: it prefers the URL advertised in
 * the 401 WWW-Authenticate challenge and otherwise tries BOTH well-known
 * forms. Handing the resulting URL to the SDK via `resourceMetadataUrl`
 * makes its discovery deterministic. Returns undefined when the server has
 * no discoverable metadata — the SDK then behaves exactly as before.
 */
async function seedResourceMetadataUrl(
    serverUrl: string,
): Promise<URL | undefined> {
    try {
        return new URL(await discoverProtectedResourceMetadataUrl(serverUrl));
    } catch {
        return undefined;
    }
}

async function fetchAuthorizationServerMetadata(
    authorizationServer: string,
): Promise<Record<string, unknown>> {
    const trimmed = authorizationServer.replace(/\/+$/, "");
    const candidates = authorizationServer.includes("/.well-known/")
        ? [authorizationServer]
        : [
              `${trimmed}/.well-known/oauth-authorization-server`,
              `${trimmed}/.well-known/openid-configuration`,
              authorizationServer,
          ];
    let lastError: unknown = null;
    for (const candidate of candidates) {
        try {
            return await fetchJson(candidate);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError instanceof Error
        ? lastError
        : new Error("Failed to discover OAuth authorization server metadata.");
}

export async function discoverOAuthMetadata(serverUrl: string): Promise<OAuthMetadata> {
    const metadataUrl = await discoverProtectedResourceMetadataUrl(serverUrl);
    const resourceMetadata = await fetchJson(metadataUrl);
    const authServers = resourceMetadata.authorization_servers;
    const authorizationServer =
        Array.isArray(authServers) && typeof authServers[0] === "string"
            ? authServers[0]
            : null;
    if (!authorizationServer) {
        throw new Error("MCP server did not advertise an OAuth authorization server.");
    }
    const authMetadata = await fetchAuthorizationServerMetadata(authorizationServer);
    const authorizationEndpoint = authMetadata.authorization_endpoint;
    const tokenEndpoint = authMetadata.token_endpoint;
    if (
        typeof authorizationEndpoint !== "string" ||
        typeof tokenEndpoint !== "string"
    ) {
        throw new Error("OAuth authorization server metadata is missing endpoints.");
    }
    return {
        authorizationServer,
        authorizationEndpoint,
        tokenEndpoint,
        registrationEndpoint:
            typeof authMetadata.registration_endpoint === "string"
                ? authMetadata.registration_endpoint
                : undefined,
        scopesSupported: Array.isArray(authMetadata.scopes_supported)
            ? authMetadata.scopes_supported.filter(
                  (scope): scope is string => typeof scope === "string",
              )
            : undefined,
    };
}

/**
 * Non-standard authorization-request parameters a given provider requires
 * (from the provider registry in providers.ts).
 *
 * The MCP SDK builds a spec-compliant authorization URL and exposes no hook for
 * adding provider-specific query parameters, so these are applied in
 * {@link DbMcpOAuthProvider.redirectToAuthorization} — the one point at which
 * the provider is handed the fully-built URL before the user is sent to it.
 */
export function providerAuthorizationParams(
    serverUrl: string,
): Record<string, string> {
    return mcpOAuthProviderFor(serverUrl)?.authorizationParams ?? {};
}

function oauthClientEnvFor(serverUrl: string) {
    const provider = mcpOAuthProviderFor(serverUrl);
    const prefix = provider?.envPrefix;
    return {
        clientId: prefix ? process.env[`${prefix}_CLIENT_ID`] : undefined,
        clientSecret: prefix
            ? process.env[`${prefix}_CLIENT_SECRET`]
            : undefined,
        scope:
            (prefix ? process.env[`${prefix}_SCOPE`] : undefined) ||
            process.env.MCP_OAUTH_DEFAULT_SCOPE,
    };
}

function hasConfiguredCredential(value: string | undefined): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/**
 * Returns operator setup guidance when a known provider cannot use dynamic
 * client registration and this deployment has no OAuth client configured.
 * Creation calls this before inserting a connector; OAuth start repeats the
 * check in case configuration changes between those requests.
 */
export function mcpConnectorSetupInstructions(
    serverUrl: string,
): string | null {
    const provider = mcpOAuthProviderFor(serverUrl);
    if (!provider?.setupInstructions) return null;
    const env = oauthClientEnvFor(serverUrl);
    if (
        hasConfiguredCredential(env.clientId) &&
        (!provider.requiresClientSecret ||
            hasConfiguredCredential(env.clientSecret))
    ) {
        return null;
    }
    return provider.setupInstructions();
}

export async function loadOAuthToken(connectorId: string, db: Db) {
    const { data, error } = await db
        .from("user_mcp_oauth_tokens")
        .select("*")
        .eq("connector_id", connectorId)
        .maybeSingle();
    if (error) throw error;
    return (data as OAuthTokenRow | null) ?? null;
}

function tokenSecretPatch(prefix: string, value?: string | null) {
    if (!value) {
        return {
            [`encrypted_${prefix}`]: null,
            [`${prefix}_iv`]: null,
            [`${prefix}_tag`]: null,
        };
    }
    const encrypted = encryptString(value);
    return {
        [`encrypted_${prefix}`]: encrypted.encrypted,
        [`${prefix}_iv`]: encrypted.iv,
        [`${prefix}_tag`]: encrypted.tag,
    };
}

/**
 * Pull the RFC 6749 `error` code out of a token-endpoint error response. The
 * spec puts it in a JSON body ({"error":"invalid_grant"}); anything else is
 * treated as "no code", and the HTTP status decides on its own.
 */
function oauthErrorCodeFrom(body: string): string | null {
    try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        return typeof parsed.error === "string" ? parsed.error : null;
    } catch {
        return null;
    }
}

/**
 * Codes that mean the grant is gone for good. `invalid_grant` is the one the
 * spec reserves for an expired/revoked/rejected refresh token, and the rest
 * describe a client registration that no longer works — replaying the request
 * gets the identical rejection every time.
 */
const PERMANENT_OAUTH_ERROR_CODES = new Set([
    "invalid_grant",
    "invalid_client",
    "unauthorized_client",
    "invalid_request",
    "invalid_scope",
    "unsupported_grant_type",
]);

function backgroundRefreshRequest(row: OAuthTokenRow, refreshToken: string) {
    if (!row.token_endpoint || !row.client_id) throw new McpOAuthRequiredError();
    const clientSecret = decryptString(
        row.encrypted_client_secret,
        row.client_secret_iv,
        row.client_secret_tag,
    );
    const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: row.client_id,
    });
    if (clientSecret) body.set("client_secret", clientSecret);
    if (row.resource) body.set("resource", row.resource);
    return {
        input: row.token_endpoint,
        init: {
            method: "POST",
            headers: {
                Accept: "application/json",
                "Content-Type": "application/x-www-form-urlencoded",
            },
            body,
        },
    };
}

type RefreshRequest = { input: Parameters<typeof fetch>[0]; init: RequestInit };

async function exchangeRefreshToken(request: RefreshRequest) {
    const deadline = AbortSignal.timeout(15_000);
    const signal = request.init.signal
        ? AbortSignal.any([deadline, request.init.signal]) : deadline;
    const response = await guardedFetch(request.input, { ...request.init, signal });
    if (!response.ok) {
        // Same error class and same user-facing message as before — only the
        // retryability metadata is new. A 5xx/429 is the authorization server
        // having a bad minute, so the background refresh job may try again;
        // any other status (or an explicit invalid_grant-family code) means
        // the grant is dead and retrying just replays the rejection.
        const detail = await response.text().catch(() => "");
        const oauthErrorCode = oauthErrorCodeFrom(detail);
        const transient =
            (response.status >= 500 || response.status === 429) &&
            !(oauthErrorCode && PERMANENT_OAUTH_ERROR_CODES.has(oauthErrorCode));
        throw new McpOAuthRequiredError(
            "OAuth token refresh failed. Please reconnect.",
            { permanent: !transient, oauthErrorCode },
        );
    }
    const token = OAuthTokensSchema.omit({ issuer: true }).parse(await response.json());
    if (!token.access_token) throw new Error("OAuth refresh omitted the access token.");
    return token;
}

// Worker and SDK requests compete for the same lease, including across
// processes. A retry that read an old ciphertext consumes the winner's row.
export async function refreshOAuthAccessToken(
    row: OAuthTokenRow, db: Db, request?: RefreshRequest,
): Promise<OAuthTokenRow> {
    const refreshToken = decryptString(row.encrypted_refresh_token, row.refresh_token_iv, row.refresh_token_tag);
    if (!refreshToken || !row.grant_id) throw new McpOAuthRequiredError();
    // Some older grants have no stored endpoint. Only the SDK can discover
    // it, so a worker lacking that information must not take the lease.
    const exchange = request ?? backgroundRefreshRequest(row, refreshToken);
    const claim = {
        p_connector: row.connector_id,
        p_grant: row.grant_id,
        p_previous: row.encrypted_refresh_token,
        p_owner: crypto.randomUUID(),
    };
    const { data: acquired, error } = await db.rpc("claim_mcp_refresh", claim);
    if (error) throw error;
    if (acquired) {
        try {
            const token = await exchangeRefreshToken(exchange);
            const { data: committed, error: saveError } = await db.rpc("finish_mcp_refresh", {
                ...claim,
                p_patch: {
                    ...tokenSecretPatch("access_token", token.access_token),
                    ...tokenSecretPatch("refresh_token", token.refresh_token || refreshToken),
                    token_type: token.token_type,
                    scope: token.scope,
                    expires_at: token.expires_in == null
                        ? null : new Date(Date.now() + token.expires_in * 1000).toISOString(),
                },
            });
            if (saveError) throw saveError;
            if (!committed) throw new Error("MCP refresh lost ownership. Retry with the current grant.");
        } catch (failure) {
            // A release after a lost commit acknowledgement cannot overwrite
            // the winner. A failed release is bounded by the database lease.
            try { await db.rpc("finish_mcp_refresh", { ...claim, p_patch: null }); }
            catch { /* preserve the original failure */ }
            throw failure;
        }
    }
    const until = performance.now() + 20_000;
    for (let delay = 50; ; delay = Math.min(500, delay * 2)) {
        const current = await loadOAuthToken(row.connector_id, db);
        if (!current || current.grant_id !== row.grant_id || !current.encrypted_access_token) {
            throw new McpOAuthRequiredError();
        }
        if (current.encrypted_refresh_token !== row.encrypted_refresh_token) return current;
        if (!current.refresh_owner || performance.now() >= until) {
            throw new Error("MCP refresh did not complete. Retry shortly.");
        }
        await sleep(delay);
    }
}

function storedTokens(row: OAuthTokenRow | null): OAuthTokens | undefined {
    if (!row?.encrypted_access_token) return undefined;
    const accessToken = decryptString(
        row.encrypted_access_token,
        row.access_token_iv,
        row.access_token_tag,
    );
    if (!accessToken) return undefined;
    const refreshToken = decryptString(
        row.encrypted_refresh_token,
        row.refresh_token_iv,
        row.refresh_token_tag,
    );
    const expiresAt = row.expires_at ? Date.parse(row.expires_at) : null;
    const expiresIn = expiresAt
        ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
        : undefined;
    return {
        access_token: accessToken,
        token_type: row.token_type ?? "Bearer",
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
        ...(row.scope ? { scope: row.scope } : {}),
        ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
    };
}

export class DbMcpOAuthProvider implements OAuthClientProvider {
    public lastAuthorizeUrl: URL | null = null;

    constructor(
        private readonly db: Db,
        private readonly connector: ConnectorRow,
        private readonly userId: string,
        private readonly mode: "initiate" | "use",
        private readonly redirectUri: string,
        private readonly stateToken = base64Url(crypto.randomBytes(32)),
    ) {}

    get redirectUrl() {
        return this.redirectUri;
    }

    get clientMetadata(): OAuthClientMetadata {
        const env = oauthClientEnvFor(this.connector.server_url);
        return {
            client_name: "Mike",
            redirect_uris: [this.redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: env.clientSecret
                ? "client_secret_post"
                : "none",
            ...(env.scope ? { scope: env.scope } : {}),
        };
    }

    state() {
        return this.stateToken;
    }

    async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
        const token = await loadOAuthToken(this.connector.id, this.db);
        if (token?.client_id) {
            const clientSecret = decryptString(
                token.encrypted_client_secret,
                token.client_secret_iv,
                token.client_secret_tag,
            );
            return {
                client_id: token.client_id,
                ...(clientSecret ? { client_secret: clientSecret } : {}),
            };
        }
        const env = oauthClientEnvFor(this.connector.server_url);
        if (!env.clientId) return undefined;
        return {
            client_id: env.clientId,
            ...(env.clientSecret ? { client_secret: env.clientSecret } : {}),
        };
    }

    async saveClientInformation(info: OAuthClientInformationMixed) {
        // SDK issuer binding also calls this after a successful refresh.
        if (this.refreshSaved) return;
        const clientSecret =
            "client_secret" in info && typeof info.client_secret === "string"
                ? info.client_secret
                : undefined;
        const row = {
            connector_id: this.connector.id,
            client_id: info.client_id,
            ...tokenSecretPatch("client_secret", clientSecret),
            updated_at: new Date().toISOString(),
        };
        const { error } = await this.db
            .from("user_mcp_oauth_tokens")
            .upsert(row, { onConflict: "connector_id" });
        if (error) throw error;
    }

    private refreshSource: OAuthTokenRow | null = null;
    private rejected: OAuthTokenRow | null = null;
    private refreshSaved = false;
    private refreshError: Error | undefined;

    async tokens(): Promise<OAuthTokens | undefined> {
        this.refreshSource = await loadOAuthToken(this.connector.id, this.db);
        return storedTokens(this.refreshSource);
    }

    // The SDK builds the refresh POST only after a 401, including the
    // discovered endpoint and provider-specific client authentication.
    // Keep discovery, tool requests and authorization code exchange intact.
    readonly fetch: typeof fetch = async (input, init) => {
        if (!(init?.body instanceof URLSearchParams) || init.body.get("grant_type") !== "refresh_token") {
            const sent = this.refreshSource;
            const response = await guardedFetch(input, init);
            if (response.status === 401 && sent &&
                new Headers(init?.headers).get("authorization") === `Bearer ${storedTokens(sent)?.access_token}`) {
                this.rejected = sent;
            }
            return response;
        }
        try {
            const row = this.refreshSource;
            if (!row || storedTokens(row)?.refresh_token !== init.body.get("refresh_token") ||
                (this.rejected && this.rejected.grant_id !== row.grant_id)) {
                throw new McpOAuthRequiredError();
            }
            // The worker may already have rotated the token while the SDK
            // was discovering the endpoint after the earlier 401.
            const current = this.rejected && this.rejected.encrypted_refresh_token !== row.encrypted_refresh_token
                ? row : await refreshOAuthAccessToken(row, this.db, { input, init });
            this.rejected = null;
            this.refreshError = undefined;
            this.refreshSaved = true;
            return Response.json(storedTokens(current));
        } catch (error) {
            this.refreshError = error instanceof McpOAuthRequiredError && !error.permanent
                ? new Error("MCP token refresh temporarily unavailable.")
                : error instanceof Error ? error : new Error("MCP token refresh failed.");
            throw error;
        }
    };

    async saveTokens(tokens: OAuthTokens) {
        // A refresh was already published under the old-token fence. A
        // second, unconditional upsert could resurrect a disconnected grant.
        if (this.refreshSaved) return;
        const authConfig = decryptAuthConfig(this.connector, "update");
        const existing = await loadOAuthToken(this.connector.id, this.db);
        const existingRefresh = existing
            ? decryptString(
                  existing.encrypted_refresh_token,
                  existing.refresh_token_iv,
                  existing.refresh_token_tag,
              )
            : null;
        const env = oauthClientEnvFor(this.connector.server_url);
        const clientInfo = await this.clientInformation();
        const expiresIn =
            typeof tokens.expires_in === "number" ? tokens.expires_in : null;
        const row = {
            connector_id: this.connector.id,
            ...(this.mode === "initiate" ? {
                grant_id: crypto.randomUUID(), refresh_owner: null, refresh_until: null,
            } : {}),
            ...tokenSecretPatch("access_token", tokens.access_token),
            ...tokenSecretPatch(
                "refresh_token",
                tokens.refresh_token ?? existingRefresh,
            ),
            token_type: tokens.token_type ?? "Bearer",
            scope: tokens.scope ?? env.scope ?? null,
            expires_at: expiresIn
                ? new Date(Date.now() + expiresIn * 1000).toISOString()
                : null,
            client_id: clientInfo?.client_id ?? null,
            ...tokenSecretPatch(
                "client_secret",
                "client_secret" in (clientInfo ?? {}) &&
                    typeof clientInfo?.client_secret === "string"
                    ? clientInfo.client_secret
                    : undefined,
            ),
            resource: new URL(this.connector.server_url).toString(),
            updated_at: new Date().toISOString(),
        };
        const { error } = await this.db
            .from("user_mcp_oauth_tokens")
            .upsert(row, { onConflict: "connector_id" });
        if (error) throw error;
        const { error: connectorError } = await this.db
            .from("user_mcp_connectors")
            .update({
                auth_type: "oauth",
                ...authConfigPatch({ headers: authConfig.headers }),
                updated_at: new Date().toISOString(),
            })
            .eq("id", this.connector.id)
            .eq("user_id", this.userId);
        if (connectorError) throw connectorError;
    }

    async redirectToAuthorization(authorizationUrl: URL) {
        if (this.mode !== "initiate") {
            throw new McpOAuthRequiredError();
        }
        // Apply any provider-specific authorization parameters the SDK cannot
        // express on its own (e.g. Google's offline-access flags). Using `set`
        // keeps the SDK's own parameters intact and avoids duplicates.
        for (const [key, value] of Object.entries(
            providerAuthorizationParams(this.connector.server_url),
        )) {
            authorizationUrl.searchParams.set(key, value);
        }
        this.lastAuthorizeUrl = authorizationUrl;
    }

    async saveCodeVerifier(codeVerifier: string) {
        // The SDK falls back to interactive authorization on a failed refresh.
        // A transient failure must not clear tokens or force a reconnect.
        if (this.refreshError && (this.mode === "use" ||
            !(this.refreshError instanceof McpOAuthRequiredError && this.refreshError.permanent))) {
            throw this.refreshError;
        }
        const encrypted = encryptString(
            JSON.stringify({
                codeVerifier,
                redirectUri: this.redirectUri,
            } satisfies OAuthStateConfig),
        );
        await this.db.from("user_mcp_oauth_states").delete().eq(
            "state_hash",
            stateHash(this.stateToken),
        );
        const { error } = await this.db.from("user_mcp_oauth_states").insert({
            user_id: this.userId,
            connector_id: this.connector.id,
            state_hash: stateHash(this.stateToken),
            encrypted_state_config: encrypted.encrypted,
            state_config_iv: encrypted.iv,
            state_config_tag: encrypted.tag,
            expires_at: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(),
        });
        if (error) throw error;
    }

    async codeVerifier() {
        const { config } = await loadOAuthState(this.userId, this.stateToken, this.db);
        return config.codeVerifier;
    }

    async validateResourceURL(serverUrl: string | URL, resource?: string) {
        await validateRemoteMcpUrl(String(serverUrl));
        if (!resource) return undefined;
        await validateRemoteMcpUrl(resource);
        return new URL(resource);
    }

    async invalidateCredentials(
        scope: "all" | "client" | "tokens" | "verifier" | "discovery",
    ) {
        if (scope === "verifier") {
            await this.db
                .from("user_mcp_oauth_states")
                .delete()
                .eq("state_hash", stateHash(this.stateToken));
            return;
        }
        if (scope === "all") {
            await this.db
                .from("user_mcp_oauth_tokens")
                .delete()
                .eq("connector_id", this.connector.id);
            return;
        }
        if (scope === "tokens") {
            // Null only the token columns instead of deleting the row. The row
            // does double duty: besides tokens it stores the client_id /
            // client_secret that `saveClientInformation` persisted after RFC
            // 7591 dynamic client registration. Deleting the whole row here
            // (mid-auth, right before the interactive redirect) would make
            // `clientInformation()` come back empty on the OAuth callback leg,
            // and the SDK refuses to exchange the authorization code without
            // the registered client — permanently breaking DCR-based servers.
            // `oauthConnected` only checks `encrypted_access_token`, so nulling
            // the token columns is exactly enough to keep it honest.
            await this.db
                .from("user_mcp_oauth_tokens")
                .update({
                    ...tokenSecretPatch("access_token"),
                    ...tokenSecretPatch("refresh_token"),
                    token_type: null,
                    scope: null,
                    expires_at: null,
                    updated_at: new Date().toISOString(),
                })
                .eq("connector_id", this.connector.id);
        }
    }
}

export async function startUserMcpConnectorOAuth(
    userId: string,
    connectorId: string,
    redirectUri: string,
    db: Db = createServerSupabase(),
): Promise<{ authorizationUrl: string | null; alreadyAuthorized: boolean; stateTtlMs?: number }> {
    const connector = await loadConnector(userId, connectorId, db);
    const provider = new DbMcpOAuthProvider(
        db,
        connector,
        userId,
        "initiate",
        redirectUri,
    );
    const env = oauthClientEnvFor(connector.server_url);
    // Some providers (Google, Slack) do not implement RFC 7591 dynamic client
    // registration, so without a pre-configured OAuth client the SDK's normal
    // "no client? register one" fallback dead-ends deep inside the flow with a
    // message no operator can act on. Fail here instead, with the provider's
    // concise setup guidance. Deployment-specific steps live in the connector
    // guide linked by the frontend warning.
    const setupInstructions = mcpConnectorSetupInstructions(
        connector.server_url,
    );
    if (setupInstructions) {
        const stored = await loadOAuthToken(connector.id, db);
        const provider = mcpOAuthProviderFor(connector.server_url);
        if (
            !stored?.client_id ||
            (provider?.requiresClientSecret &&
                !stored.encrypted_client_secret)
        ) {
            throw new ConnectorSetupError(setupInstructions);
        }
    }
    // Scope is intentionally left to the SDK when not explicitly configured: it
    // resolves it as `scope || resourceMetadata.scopes_supported ||
    // clientMetadata.scope`, i.e. it already falls back to the scopes the MCP
    // server advertises in its protected-resource metadata. Passing a scope
    // derived from the *authorization server* metadata here would wrongly take
    // priority over that and request the wrong scopes (e.g. Google's generic
    // OIDC scopes instead of the Drive/Gmail scopes the connector needs).
    // For that fallback to actually fire, the SDK must FIND the resource
    // metadata — which its own discovery can miss (see
    // seedResourceMetadataUrl), so seed it with the URL we discover ourselves.
    const resourceMetadataUrl = await seedResourceMetadataUrl(
        connector.server_url,
    );
    const result = await runMcpOAuth(provider, {
        serverUrl: connector.server_url,
        ...(env.scope ? { scope: env.scope } : {}),
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        fetchFn: provider.fetch,
    });
    if (result === "AUTHORIZED") {
        return { authorizationUrl: null, alreadyAuthorized: true };
    }
    if (!provider.lastAuthorizeUrl) {
        throw new Error("OAuth authorization URL was not returned by the MCP SDK.");
    }
    // We are about to send the user through an interactive authorization
    // redirect, which means the SDK did not (and could not) complete the flow
    // from stored credentials — typically because the only token row is an
    // expired access token with no usable refresh token. That stale row must
    // not survive: `oauthConnected` (client.ts) is `!!encrypted_access_token`
    // with no expiry check, so leaving the row in place makes the frontend
    // completion poll resolve immediately on a token that is already dead,
    // closing the consent popup mid-flow and looping the connector forever.
    // Invalidating "tokens" here makes `oauthConnected` an honest "this
    // authorization attempt has completed" signal: it flips to true only once a
    // fresh token is persisted by the OAuth callback.
    await provider.invalidateCredentials("tokens");
    return {
        authorizationUrl: provider.lastAuthorizeUrl.toString(),
        stateTtlMs: OAUTH_STATE_TTL_MS,
        alreadyAuthorized: false,
    };
}

// Both completion and the SDK's PKCE lookup must use the signed-in user's state.
async function loadOAuthState(userId: string, state: string, db: Db) {
    const { data, error } = await db
        .from("user_mcp_oauth_states")
        .select("*")
        .eq("state_hash", stateHash(state))
        .eq("user_id", userId)
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error("OAuth state is invalid or expired.");
    const row = data as {
        id: string;
        connector_id: string;
        encrypted_state_config: string;
        state_config_iv: string;
        state_config_tag: string;
    };
    const decrypted = decryptString(
        row.encrypted_state_config,
        row.state_config_iv,
        row.state_config_tag,
    );
    if (!decrypted) throw new Error("OAuth state could not be decrypted.");
    const config = JSON.parse(decrypted) as OAuthStateConfig;
    return { id: row.id, connectorId: row.connector_id, config };
}

export async function completeMcpConnectorOAuthAuthorization(
    completingUserId: string,
    state: string,
    code: string,
    db: Db = createServerSupabase(),
): Promise<{ userId: string; connectorId: string }> {
    const { id, connectorId, config } = await loadOAuthState(completingUserId, state, db);
    const connector = await loadConnector(completingUserId, connectorId, db);
    const provider = new DbMcpOAuthProvider(
        db,
        connector,
        completingUserId,
        "initiate",
        config.redirectUri,
        state,
    );
    // Seed discovery on the code-exchange leg too: RFC 8707 wants the same
    // `resource` indicator in the token request as in the authorization
    // request, and without the metadata the SDK would omit it here even
    // though the authorization leg (seeded above) included it.
    const resourceMetadataUrl = await seedResourceMetadataUrl(
        connector.server_url,
    );
    const result = await runMcpOAuth(provider, {
        serverUrl: connector.server_url,
        authorizationCode: code,
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        fetchFn: provider.fetch,
    });
    if (result !== "AUTHORIZED") {
        throw new Error("OAuth authorization did not complete.");
    }
    await db.from("user_mcp_oauth_states").delete().eq("id", id);
    return { userId: completingUserId, connectorId };
}
