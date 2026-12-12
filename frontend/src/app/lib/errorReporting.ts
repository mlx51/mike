import { BACKEND_REPORTING_OWNER } from "@mike/client";
/**
 * Error reporting for the web app: a thin, testable layer over the Sentry
 * SDK. Application code calls these helpers instead of `@sentry/nextjs`
 * directly so the PII policy (see `@mike/client`'s sentryEvent) and the
 * explicit opt-out rule live in one place.
 */

import * as Sentry from "@sentry/nextjs";
import { browserFrameAttribution } from "./browserFrameAttribution";
import {
    privacyBoundaryIntegration,
    eventBudget,
    eventBudgetLimits,
    type Operation,
    MIKE_SENTRY_DSN,
    createEventScrubber,
    firstCommit,
    firstVersion,
    sentryEnvironment,
    installKind,
    isAbortError,
    normalizeApiPath,
    parseSampleRate,
    releaseName,
    resolveDsn,
} from "@mike/client";

export type ReportLevel = "fatal" | "error" | "warning";

/** Where the browser SDK posts envelopes; served by app/monitoring/route.ts. */
export const SENTRY_TUNNEL_PATH = "/monitoring";

export type ReportContext = {
    tags?: Record<string, string | number | boolean | null | undefined>;
    extra?: Record<string, unknown>;
    level?: ReportLevel;
    fingerprint?: string[];
};

// NEXT_PUBLIC_* is inlined into the browser bundle at build time; the Next
// server reads SENTRY_INSTALL at runtime. Anything but "official" is a
// community install and gets the minimised event shape.
const install = installKind(
    process.env.NEXT_PUBLIC_SENTRY_INSTALL ?? process.env.SENTRY_INSTALL,
);
const scrubber = createEventScrubber({ install });

/** `beforeSend` for every Sentry client in the web app (browser, server, edge). */
export const scrubEvent = scrubber.scrubEvent;

// Reporting callers and automatic-capture deduplication share one registry.
const markReported = scrubber.markReported;
export const isReported = scrubber.isReported;


function applyContext(scope: Sentry.Scope, context: ReportContext): void {
    if (context.level) scope.setLevel(context.level);
    if (context.fingerprint) scope.setFingerprint(context.fingerprint);
    for (const [key, value] of Object.entries(context.tags ?? {})) {
        if (value !== undefined && value !== null) scope.setTag(key, value);
    }
    for (const [key, value] of Object.entries(context.extra ?? {})) {
        scope.setExtra(key, value);
    }
}

/**
 * Report an error with structured context. Call it BEFORE any accompanying
 * console.error so the console bridge recognises the error as already sent.
 */
export function reportError(
    error: unknown,
    context: ReportContext = {},
): string | null {
    markReported(error);
    if (!Sentry.isEnabled()) return null;
    return Sentry.withScope((scope) => {
        applyContext(scope, context);
        return Sentry.captureException(error);
    });
}

/**
 * An error that is deliberately NOT sent (another runtime already reported
 * it), marked so the console bridge and the global handlers do not send it
 * either when a screen logs or rethrows it.
 */
export function markErrorHandled(error: unknown): void {
    // Same registry as a real report: `isReported` must also say yes, or a
    // screen's notifyError would file the incident the server already filed.
    markReported(error);
}

/**
 * A backend 5xx seen from the browser, reported immediately with the
 * operation known by its caller. The request id is the same one the backend
 * attached to its own event, so the two sides of one failure can be matched
 * in Sentry by searching `request_id:<id>`.
 *
 * Same rule as the Word add-in: only an explicit backend ownership marker
 * suppresses a duplicate. Codes and statuses alone do not prove ownership.
 */
export function reportApiFailure(failure: {
    responseKind?: "non_json";
    path: string;
    status: number;
    code?: string | null;
    requestId?: string | null;
    method?: string;
    operation?: Operation;
    error?: unknown;
    reportingOwner?: typeof BACKEND_REPORTING_OWNER;
}): string | null {
    if (isReported(failure.error)) return null;
    markReported(failure.error);
    if (failure.reportingOwner === BACKEND_REPORTING_OWNER) return null;
    if (!Sentry.isEnabled()) return null;
    const route = normalizeApiPath(failure.path);
    const method = failure.method ?? "GET";
    return Sentry.withScope(scope => {
        applyContext(scope, {
            level: "error",
            tags: {
                component: "mike-api",
                operation: failure.operation,
                http_status: failure.status,
                http_method: method,
                http_route: route,
                request_id: failure.requestId,
                error_code: failure.code,
                response_kind: failure.responseKind,
                ...(route === "/observability/sentry-test" ? { diagnostic_test: "true" } : {}),
            },
            fingerprint: ["api-5xx", method, route, String(failure.status)],
        });
        return failure.error instanceof Error
            ? Sentry.captureException(failure.error)
            : Sentry.captureMessage(`API ${failure.status} on ${method} ${route}`, "error");
    });
}

/**
 * A limit of whatever sits in front of the API (a reverse proxy, or the host
 * running the web app's /api gateway) seen from the browser. Neither kind is
 * visible anywhere else: a request the proxy refuses never reaches the
 * gateway or the backend, and a response it cuts off ends like a finished
 * one. Reported at warning level, because the cause is the deployment's
 * configuration rather than a fault in the code. The privacy boundary groups
 * by component, stage and route, so an oversized request is one issue per
 * route (which says what to shrink) and a cut-off stream is one issue.
 *
 * - `payload-too-large`: a 413 that carries none of the backend's own codes,
 *   so the body was refused before the backend saw it (for example a
 *   serverless function's request-size cap).
 * - `stream-incomplete`: an assistant stream that ended without its `[DONE]`
 *   marker (for example a function time limit closing a long reply).
 */
class GatewayPayloadTooLargeError extends Error {
    override name = "GatewayPayloadTooLargeError";
    constructor() {
        super("A request was refused as too large before it reached the API.");
    }
}

class AssistantStreamIncompleteError extends Error {
    override name = "AssistantStreamIncompleteError";
    constructor() {
        super("An assistant stream ended before the turn finished.");
    }
}

export function reportGatewayLimit(
    kind: "payload-too-large" | "stream-incomplete",
    details: { path?: string; method?: string; status?: number; requestId?: string | null } = {},
): string | null {
    if (!Sentry.isEnabled()) return null;
    const error =
        kind === "payload-too-large"
            ? new GatewayPayloadTooLargeError()
            : new AssistantStreamIncompleteError();
    return reportError(error, {
        level: "warning",
        tags: {
            component: "gateway-limit",
            stage: kind,
            http_status: details.status,
            http_method: details.method,
            http_route: details.path ? normalizeApiPath(details.path) : undefined,
            request_id: details.requestId,
        },
    });
}

/**
 * When the page started to go away (reload, link to another document, tab
 * close), or null while it is live. A browser rejects every fetch still in
 * flight at that moment with the same bare "Failed to fetch" TypeError an
 * unreachable server produces, and no AbortSignal is involved, so the
 * request layer cannot tell the two apart from the error itself.
 */
let pageLeavingSince: number | null = null;
/**
 * `beforeunload` fires when a navigation starts but can be cancelled by a
 * "leave site?" prompt (the memory editor installs one); after this long
 * the page is treated as live again. `pagehide` is final until `pageshow`.
 */
const BEFOREUNLOAD_GRACE_MS = 3_000;
const hasWindow = () =>
    typeof window !== "undefined" && typeof window.addEventListener === "function";
if (hasWindow()) {
    window.addEventListener("pagehide", () => {
        pageLeavingSince = Number.POSITIVE_INFINITY;
    });
    window.addEventListener("pageshow", () => {
        pageLeavingSince = null;
    });
}

const onBeforeUnload = () => {
    pageLeavingSince = Date.now();
};
let pendingRequests = 0;
/**
 * Count a request as in flight until the returned release is called. The
 * `beforeunload` listener exists only while something is pending: Firefox
 * refuses to put a page with a `beforeunload` listener into its back/forward
 * cache, so keeping one installed on every page would make every back and
 * forward navigation rebuild the app. A page with no request in flight has
 * nothing this listener could protect.
 */
export function trackPendingRequest(): () => void {
    let released = false;
    if (pendingRequests === 0 && hasWindow()) {
        window.addEventListener("beforeunload", onBeforeUnload);
    }
    pendingRequests += 1;
    return () => {
        if (released) return;
        released = true;
        pendingRequests -= 1;
        if (pendingRequests === 0 && hasWindow()) {
            window.removeEventListener("beforeunload", onBeforeUnload);
        }
    };
}

function pageIsBeingLeft(): boolean {
    if (pageLeavingSince === null) return false;
    if (pageLeavingSince === Number.POSITIVE_INFINITY) return true;
    return Date.now() - pageLeavingSince < BEFOREUNLOAD_GRACE_MS;
}

/**
 * When the page last came to the foreground (load, tab shown again,
 * back/forward restore), or null while hidden. A request that fails moments
 * after a laptop wakes or a tab is reopened is the device's connection coming
 * back, not the API going away.
 *
 * Kept on the page's own clock (performance.now), start to finish. The wall
 * clock moves when the device sleeps or its time is corrected, and a
 * difference of two wall-clock readings would count a night's sleep as time
 * in the foreground.
 *
 * A page that is visible when this module first runs has been visible since
 * it was opened, not since the bundle finished downloading. Browsers that
 * keep visibility history (Chromium) say when it was last shown, which also
 * covers a tab opened in the background and brought forward before this ran.
 */
let visibleSince: number | null =
    typeof document !== "undefined" && document.visibilityState === "visible"
        ? (performance.getEntriesByType?.("visibility-state").findLast((entry) => entry.name === "visible")?.startTime ?? 0)
        : null;
if (hasWindow() && typeof document !== "undefined") {
    const onVisibility = () => {
        visibleSince = document.visibilityState === "visible" ? performance.now() : null;
    };
    // Every navigation fires pageshow once the page has loaded. Only a restore
    // from the back/forward cache brings the page back to the foreground; an
    // ordinary one must not restart the clock on a tab that has been visible
    // all along.
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) onVisibility();
    });
    document.addEventListener("visibilitychange", onVisibility);
}

/** A duration as one of a few fixed labels: the event never carries a timing. */
function durationBucket(ms: number): string {
    if (ms < 100) return "lt_100ms";
    if (ms < 1_000) return "lt_1s";
    if (ms < 5_000) return "lt_5s";
    if (ms < 30_000) return "lt_30s";
    return "gte_30s";
}

/**
 * Coalesce background fan-out on a page. A failed sign-in gets its own window
 * so a session probe cannot hide the user’s failed attempt. Both still belong
 * to the same Sentry issue, with at most one event per window from each group.
 */
export const API_UNREACHABLE_WINDOW_MS = 60_000;
type FailureWindow = { reportedAt: number | null; suppressed: number };
const unreachableWindows: Record<"general" | "signIn", FailureWindow> = {
    general: { reportedAt: null, suppressed: 0 },
    signIn: { reportedAt: null, suppressed: 0 },
};

/** Test seam for the page-local report windows. */
export function resetApiUnreachableWindow(): void {
    for (const window of Object.values(unreachableWindows)) {
        window.reportedAt = null;
        window.suppressed = 0;
    }
}

/**
 * Called on rejection of a validated fetch, before any response exists.
 * Callers exclude aborts and handle HTTP errors and response reads separately.
 * A browser TypeError here means no response was available. The browser does
 * not say whether the cause was TLS, CORS, the server or a local connection.
 */
export function reportNetworkFailure(
    error: unknown,
    /** `startedAt` is a performance.now() reading: the wall clock can move while a request is pending. */
    request: { method: string; url: string; operation?: Operation; startedAt?: number },
): string | null {
    markReported(error);
    if (!Sentry.isEnabled() || pageIsBeingLeft()) return null;
    const now = Date.now();
    const route = normalizeApiPath(request.url);
    let networkState = "unknown";
    let requestOrigin = "unknown";
    try {
        if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") {
            networkState = navigator.onLine ? "online" : "offline";
        }
        if (typeof window !== "undefined") {
            requestOrigin = new URL(request.url, window.location.href).origin === window.location.origin
                ? "same-origin" : "cross-origin";
        }
    } catch {
        // Missing browser state or malformed URLs must not break reporting.
    }
    if (networkState === "offline") return null;
    if (error instanceof TypeError) {
        const signIn = request.operation === "auth.signin";
        const window = unreachableWindows[signIn ? "signIn" : "general"];
        if (window.reportedAt !== null && now - window.reportedAt < API_UNREACHABLE_WINDOW_MS) {
            window.suppressed += 1;
            return null;
        }
        // This failure plus every one folded into the previous window.
        const failureCount = window.suppressed + 1;
        window.reportedAt = now;
        window.suppressed = 0;
        return Sentry.withScope((scope) => {
            applyContext(scope, {
                level: "warning",
                tags: {
                    component: "mike-api",
                    operation: request.operation,
                    stage: "api-unreachable",
                    failure_code: "fetch_failed",
                    network: true,
                    network_state: networkState,
                    request_origin: requestOrigin,
                    network_failure_count: failureCount,
                    // A refusal fails at once, a hung connection only after seconds.
                    request_elapsed: request.startedAt !== undefined
                        ? durationBucket(performance.now() - request.startedAt) : undefined,
                    visible_for: visibleSince !== null
                        ? durationBucket(performance.now() - visibleSince) : "hidden",
                },
                fingerprint: ["api-unreachable"],
            });
            // The fetch boundary owns this condition. Its original error text and
            // call-site stack cannot add a cause or improve grouping.
            // Sentry's client deduplication compares consecutive messages before
            // the privacy boundary rebuilds the outbound title and fingerprint.
            return Sentry.captureEvent({ message: signIn ? "Sign-in request unreachable" : "API unreachable", level: "warning" });
        });
    }
    return Sentry.withScope((scope) => {
        applyContext(scope, {
            level: "warning",
            tags: {
                component: "mike-api",
                network: true,
                network_state: networkState,
                request_origin: requestOrigin,
                http_method: request.method,
                http_route: route,
            },
            extra: { url: route },
            fingerprint: ["api-network", request.method, route],
        });
        return Sentry.captureException(error);
    });
}

/**
 * Record the effect of repeated session failures on this browser. The primary
 * availability signal comes from the external monitor. Return true once capture
 * was attempted so a continuing streak doesn't send another event.
 */
export function reportSessionOutage(error: unknown): boolean {
    if (pageIsBeingLeft() || (typeof navigator !== "undefined" && navigator.onLine === false)) return false;
    try {
        return reportError(error, {
            level: "error",
            tags: {
                component: "mike-api",
                operation: "auth.session",
                stage: "session-unavailable",
            },
        }) !== null;
    } catch {
        // A broken telemetry client must never interrupt session recovery.
        return true;
    }
}

/** Attach (or clear) the signed-in user's id — never the email. */
export function setReportingUser(user: { id: string } | null): void {
    if (!Sentry.isEnabled()) return;
    Sentry.setUser(user ? { id: user.id } : null);
}

/**
 * Browser SDK options. `NEXT_PUBLIC_*` values are inlined at build time, so
 * the caller (instrumentation-client.ts) reads them literally and passes
 * them in. Reporting policy and destination belong to the server tunnel.
 */
export function browserSentryOptions(env: {
    install?: string;
    environment?: string;
    release?: string;
    version?: string;
    gitSha?: string;
    tracesSampleRate?: string;
    nodeEnv?: string;
}): Sentry.BrowserOptions {
    return {
        // The SDK requires a valid DSN even with a tunnel. This placeholder
        // never chooses the destination: /monitoring rewrites it. Always
        // initialize so a runtime override can enable a baked-off image.
        dsn: MIKE_SENTRY_DSN.frontend,
        enabled: true,
        environment: sentryEnvironment(env.environment, env.nodeEnv === "development"),
        release: releaseName(env.release, env.version, env.gitSha),
        // Every browser envelope goes through the Next server (see
        // app/monitoring/route.ts), which applies the deployment's runtime
        // opt-out and DSN before forwarding. The placeholder DSN above is only
        // what the SDK needs to be enabled; the server decides where it goes.
        tunnel: SENTRY_TUNNEL_PATH,
        tracesSampleRate: parseSampleRate(env.tracesSampleRate, 0),
        // Session replay is deliberately NOT enabled: it would record
        // privileged document text on screen.
        dataCollection: {
            userInfo: false,
            cookies: false,
            httpHeaders: { request: false, response: false },
            httpBodies: [],
            urlQueryParams: false,
            genAI: { inputs: false, outputs: false },
            databaseQueryData: false,
            queues: false,
            graphQL: { document: false, variables: false },
            stackFrameVariables: false,
            frameContextLines: 0,
        },
        // Keep destination hostnames out of third-party error messages.
        enhanceFetchErrorMessages: false,
        attachStacktrace: true,
        integrations: defaults => {
            // Keep the SDK's existing filters/deduplication on their original
            // inputs, then classify the URLs before Next erases their origins.
            const next = defaults.findIndex(integration => integration.name === "NextjsClientStackFrameNormalization");
            const ordered = [...defaults];
            ordered.splice(next < 0 ? 0 : next, 0, browserFrameAttribution);
            return [...ordered, privacyBoundaryIntegration(), Sentry.captureConsoleIntegration({ levels: ["error"] })];
        },
        initialScope: {
            tags: {
                service: "mike-frontend",
                runtime: "browser",
                build_mode: env.nodeEnv,
                diagnostics_version: "2",
                install: installKind(env.install),
            },
        },
        beforeSend: (event, hint) => {
            // An abort that reaches the global handlers is a cancelled
            // request (an unmount, a superseded load), not a failure.
            // With a `cause`, Sentry lists the cause first and marks it
            // handled; the abort itself comes after it.
            if (event.exception?.values?.some((value) => value.mechanism?.handled === false) && isAbortError(hint.originalException)) {
                return null;
            }
            const safe = scrubEvent(event, hint);
            // Nested console errors can add a raw stack here, after SDK
            // processors. Use the classified SDK frames for browser reports.
            if (safe?.extra) delete safe.extra.error_stack;
            return safe;
        },
    };
}

export type ReportingDestination = {
    /** Empty when reporting is off. */
    dsn: string;
    source: "disabled" | "runtime" | "build" | "default" | "development";
    /** For `source: "disabled"`: which variable switched reporting off. */
    disabledBy?: "runtime" | "build";
    /** Runtime overrides for every report; absent means "as built". */
    environment?: string;
    install?: ReturnType<typeof installKind>;
};

/**
 * The ONE place that decides where the web app's error reports go: the Next
 * server's own events and every browser envelope (tunneled through
 * app/monitoring/route.ts) use this, so they can never diverge. Read at
 * runtime on the Next server, in this order:
 *
 *   SENTRY_DISABLED=true          off, browser included
 *   NEXT_PUBLIC_SENTRY_DISABLED   baked default when SENTRY_DISABLED is empty
 *   SENTRY_DSN                    the deployment's project (FRONTEND_SENTRY_DSN in compose)
 *   NEXT_PUBLIC_SENTRY_DSN        the project baked in at image build, for images
 *                                 built with a DSN and run without the runtime one
 *   otherwise                     the built-in Mike project (community default)
 *
 * The result is printed at boot (sentry.server.config.ts) and answered by
 * GET /monitoring, so an operator can see which rule applied.
 */
export function reportingDestination(env: NodeJS.ProcessEnv): ReportingDestination {
    const overrides = {
        ...(env.SENTRY_ENVIRONMENT?.trim() ? { environment: env.SENTRY_ENVIRONMENT.trim() } : {}),
        ...(env.SENTRY_INSTALL?.trim() ? { install: installKind(env.SENTRY_INSTALL) } : {}),
    };
    // An explicit runtime value (true or false) wins over the image's baked
    // default; the sample .env leaves it empty to preserve that default.
    const runtimeDisabled = env.SENTRY_DISABLED?.trim();
    const runtimeDsn = env.SENTRY_DSN?.trim();
    const buildDsn = env.NEXT_PUBLIC_SENTRY_DSN?.trim();
    // Same "what counts as off / which DSN" rule as the browser, backend and
    // add-in, so the four runtimes cannot drift apart.
    const resolved = resolveDsn({
        disabled: runtimeDisabled || env.NEXT_PUBLIC_SENTRY_DISABLED?.trim(),
        dsn: runtimeDsn || buildDsn,
        fallback: MIKE_SENTRY_DSN.frontend,
        // `next dev` runs with NODE_ENV=development; `next build`/`next
        // start` (every image) with production.
        development: env.NODE_ENV === "development",
    });
    if (resolved.source === "development") {
        return { dsn: "", source: "development", ...overrides };
    }
    if (resolved.source === "disabled") {
        return {
            dsn: "",
            source: "disabled",
            disabledBy: runtimeDisabled ? "runtime" : "build",
            ...overrides,
        };
    }
    if (resolved.source === "env") {
        return { dsn: resolved.dsn, source: runtimeDsn ? "runtime" : "build", ...overrides };
    }
    return { dsn: resolved.dsn, source: "default", ...overrides };
}

/** One line for the boot log: which rule applied, never the DSN's key. */
export function describeReportingDestination(destination: ReportingDestination): string {
    const project = (() => {
        try {
            return new URL(destination.dsn).pathname.replace(/^\/+/, "") || "?";
        } catch {
            return "?";
        }
    })();
    switch (destination.source) {
        case "disabled":
            return destination.disabledBy === "runtime"
                ? "[sentry] web app reports: off (SENTRY_DISABLED=true at runtime), browser included"
                : "[sentry] web app reports: off (NEXT_PUBLIC_SENTRY_DISABLED=true baked at build; set SENTRY_DISABLED=false to override), browser included";
        case "development":
            return "[sentry] web app reports: off (development build; set SENTRY_DSN to report to your own project), browser included";
        case "runtime":
            return `[sentry] web app reports → SENTRY_DSN project ${project} (runtime), browser included`;
        case "build":
            return `[sentry] web app reports → NEXT_PUBLIC_SENTRY_DSN project ${project} (baked at build; set SENTRY_DSN to change it at runtime), browser included`;
        default:
            return "[sentry] web app reports → Mike project Sentry (community default), browser included. Opt out with SENTRY_DISABLED=true or point SENTRY_DSN at your own project.";
    }
}

/** Server / edge SDK options; env is read at runtime on the Next server. */
export function serverSentryOptions(
    runtime: "server" | "edge",
    env: NodeJS.ProcessEnv,
): Sentry.NodeOptions {
    const { dsn } = reportingDestination(env);
    return {
        dsn: dsn || undefined,
        enabled: dsn.length > 0,
        environment: sentryEnvironment(env.SENTRY_ENVIRONMENT, env.NODE_ENV === "development"),
        integrations: [privacyBoundaryIntegration({ acceptEvent: eventBudget(eventBudgetLimits(env.SENTRY_MAX_REPEAT_EVENTS_PER_DAY, dsn, Object.values(MIKE_SENTRY_DSN))) })],
        // Runtime MIKE_VERSION and GIT_SHA win over the identity next.config.ts
        // stamped into the build (the literal references are inlined).
        release: releaseName(
            env.SENTRY_RELEASE,
            firstVersion(env.MIKE_VERSION, process.env.NEXT_PUBLIC_MIKE_VERSION),
            firstCommit(env.GIT_SHA, process.env.NEXT_PUBLIC_GIT_SHA),
        ),
        tracesSampleRate: parseSampleRate(env.SENTRY_TRACES_SAMPLE_RATE, 0),
        dataCollection: {
            userInfo: false,
            cookies: false,
            httpHeaders: { request: false, response: false },
            httpBodies: [],
            urlQueryParams: false,
            genAI: { inputs: false, outputs: false },
            databaseQueryData: false,
            queues: false,
            graphQL: { document: false, variables: false },
            stackFrameVariables: false,
            frameContextLines: 0,
        },
        attachStacktrace: true,
        initialScope: {
            tags: {
                service: "mike-frontend",
                runtime,
                build_mode: env.NODE_ENV,
                diagnostics_version: "2",
                install: installKind(env.SENTRY_INSTALL),
            },
        },
        beforeSend: scrubEvent,
    };
}
