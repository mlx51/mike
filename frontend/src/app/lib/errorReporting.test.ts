import { afterEach, describe, expect, it, vi } from "vitest";

type FakeScope = {
    setLevel: ReturnType<typeof vi.fn>;
    setTag: ReturnType<typeof vi.fn>;
    setExtra: ReturnType<typeof vi.fn>;
    setFingerprint: ReturnType<typeof vi.fn>;
};

const state = vi.hoisted(() => ({
    enabled: false,
    scopes: [] as FakeScope[],
}));

vi.mock("@sentry/nextjs", () => ({
    isEnabled: () => state.enabled,
    captureException: vi.fn(() => "exc-1"),
    captureMessage: vi.fn(() => "msg-1"),
    captureEvent: vi.fn(() => "evt-1"),
    setUser: vi.fn(),
    captureConsoleIntegration: vi.fn((opts: unknown) => ({
        name: "CaptureConsole",
        opts,
    })),
    withScope: (cb: (scope: FakeScope) => unknown) => {
        const scope: FakeScope = {
            setLevel: vi.fn(),
            setTag: vi.fn(),
            setExtra: vi.fn(),
            setFingerprint: vi.fn(),
        };
        state.scopes.push(scope);
        return cb(scope);
    },
}));

import * as Sentry from "@sentry/nextjs";
import {
    API_UNREACHABLE_WINDOW_MS,
    browserSentryOptions,
    describeReportingDestination,
    isReported,
    markErrorHandled,
    reportApiFailure,
    reportError,
    reportGatewayLimit,
    reportingDestination,
    reportNetworkFailure,
    reportSessionOutage,
    resetApiUnreachableWindow,
    scrubEvent,
    serverSentryOptions,
    setReportingUser,
    trackPendingRequest,
} from "./errorReporting";
import { browserFrameAttribution } from "./browserFrameAttribution";
import { createEventScrubber, diagnosticEnvelope, diagnosticEvent, MIKE_SENTRY_DSN } from "@mike/client";
import { MikeApiError, downloadDocumentsZip, updateSkill } from "./mikeApi";
import { notifyError } from "./userFacingError";

afterEach(() => {
    resetApiUnreachableWindow();
    state.enabled = false;
    state.scopes.length = 0;
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe("reportSessionOutage", () => {
    it("defers capture while reporting is disabled or the page is leaving", () => {
        const error = new Error("session failed");
        expect(reportSessionOutage(error)).toBe(false);
        state.enabled = true;
        window.dispatchEvent(new Event("pagehide"));
        try {
            expect(reportSessionOutage(error)).toBe(false);
            expect(Sentry.captureException).not.toHaveBeenCalled();
        } finally {
            window.dispatchEvent(new Event("pageshow"));
        }
        expect(reportSessionOutage(error)).toBe(true);
        expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(error);
        expect(state.scopes[0].setLevel).toHaveBeenCalledWith("error");
        expect(state.scopes[0].setTag).toHaveBeenCalledWith("stage", "session-unavailable");
    });

    it("counts a failed capture attempt without interrupting session retries", () => {
        state.enabled = true;
        vi.mocked(Sentry.captureException).mockImplementationOnce(() => { throw new Error("SDK failed"); });
        expect(reportSessionOutage(new Error("session failed"))).toBe(true);
    });
});

describe("reportError", () => {
    it("lets notification callers recognize an already-reported error by identity", () => {
        const error = new Error("same failure");
        expect(isReported(error)).toBe(false);
        for (const value of [null, undefined, "same failure", 0]) {
            expect(isReported(value)).toBe(false);
        }

        reportError(error);

        expect(isReported(error)).toBe(true);
        expect(isReported(new Error("same failure"))).toBe(false);
    });

    it("is a no-op without a DSN but still marks the error for the console bridge", () => {
        const error = new Error("x");
        expect(reportError(error, { tags: { a: "b" } })).toBeNull();
        expect(Sentry.captureException).not.toHaveBeenCalled();

        const consoleCopy = {
            exception: { values: [{ mechanism: { type: "auto.core.capture_console" } }] },
        };
        expect(scrubEvent(consoleCopy, { originalException: error })).toBeNull();
    });

    it("reports a gateway limit as a warning tagged with its kind and route", () => {
        state.enabled = false;
        expect(reportGatewayLimit("stream-incomplete")).toBeNull();
        expect(Sentry.captureException).not.toHaveBeenCalled();

        state.enabled = true;
        expect(
            reportGatewayLimit("payload-too-large", {
                path: "/projects/3f2b6c1e-9a4d-4c1b-8f7e-2d5a6b7c8d9e/chat",
                method: "POST",
                status: 413,
                requestId: "req-413",
            }),
        ).toBe("exc-1");
        const reported = vi.mocked(Sentry.captureException).mock.calls[0][0] as Error;
        expect(reported.name).toBe("GatewayPayloadTooLargeError");
        const scope = state.scopes[0];
        expect(scope.setLevel).toHaveBeenCalledWith("warning");
        expect(scope.setTag).toHaveBeenCalledWith("component", "gateway-limit");
        expect(scope.setTag).toHaveBeenCalledWith("stage", "payload-too-large");
        expect(scope.setTag).toHaveBeenCalledWith("http_status", 413);
        // The route is normalised: no identifier reaches a tag.
        const route = scope.setTag.mock.calls.find(([key]) => key === "http_route")?.[1];
        expect(String(route)).not.toContain("3f2b6c1e");

        // What survives the privacy boundary is what Sentry receives: the
        // error type and the labels must still say which limit was hit.
        const sent = diagnosticEvent({
            level: "warning",
            exception: { values: [{ type: reported.name, value: reported.message }] },
            tags: Object.fromEntries(scope.setTag.mock.calls.filter(([, value]) => value != null)),
        }) as { tags: Record<string, unknown>; exception: { values: Array<{ type: string }> }; fingerprint: string[] };
        expect(sent.exception.values[0].type).toBe("GatewayPayloadTooLargeError");
        expect(sent.tags).toMatchObject({ component: "gateway-limit", stage: "payload-too-large" });
        expect(sent.fingerprint).toEqual(expect.arrayContaining(["gateway-limit", "payload-too-large"]));
        expect(JSON.stringify(sent)).not.toContain("3f2b6c1e");

        reportGatewayLimit("stream-incomplete");
        const second = vi.mocked(Sentry.captureException).mock.calls[1][0] as Error;
        expect(second.name).toBe("AssistantStreamIncompleteError");
        expect(state.scopes[1].setTag).toHaveBeenCalledWith("stage", "stream-incomplete");
    });

    it("captures with tags, extra, level, and fingerprint when enabled", () => {
        state.enabled = true;
        const error = new Error("boom");

        expect(
            reportError(error, {
                level: "warning",
                fingerprint: ["a", "b"],
                tags: { component: "x", count: 2, skip: undefined, gone: null },
                extra: { detail: "d" },
            }),
        ).toBe("exc-1");

        expect(Sentry.captureException).toHaveBeenCalledWith(error);
        const scope = state.scopes[0];
        expect(scope.setLevel).toHaveBeenCalledWith("warning");
        expect(scope.setFingerprint).toHaveBeenCalledWith(["a", "b"]);
        expect(scope.setTag).toHaveBeenCalledWith("component", "x");
        expect(scope.setTag).toHaveBeenCalledWith("count", 2);
        expect(scope.setTag).toHaveBeenCalledTimes(2);
        expect(scope.setExtra).toHaveBeenCalledWith("detail", "d");
    });

    it("accepts an empty context", () => {
        state.enabled = true;
        reportError(new Error("bare"));
        expect(state.scopes[0].setLevel).not.toHaveBeenCalled();
        expect(state.scopes[0].setFingerprint).not.toHaveBeenCalled();
    });
});

describe("markErrorHandled", () => {
    it("sends nothing but stops the console bridge from filing the error later", () => {
        state.enabled = true;
        const error = new Error("already reported by the backend");
        markErrorHandled(error);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(Sentry.captureMessage).not.toHaveBeenCalled();
        expect(
            scrubEvent(
                { logger: "console", exception: { values: [{ mechanism: { type: "auto.core.capture_console" } }] } },
                { originalException: error },
            ),
        ).toBeNull();
    });

    it("counts as reported for notification callers, so they do not file it again", () => {
        const error = new Error("schema_out_of_date, filed by the backend");
        markErrorHandled(error);
        expect(isReported(error)).toBe(true);
    });
});

describe("API operation identity before capture", () => {
    afterEach(() => vi.useRealTimers());

    it("does not report a notice wrapper around an already reported cause", () => {
        state.enabled = true;
        const cause = new Error("original fault");
        reportError(cause, { tags: { operation: "chat.turn" } });
        const wrapper = new Error("delivery uncertain", { cause: new Error("wrapper", { cause }) });
        notifyError(wrapper, { operation: "chat.turn" });
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(isReported(wrapper)).toBe(true);
        expect(scrubEvent({ exception: { values: [{ mechanism: { handled: false } }] } }, { originalException: wrapper })).toBeNull();
    });

    it("reports ZIP request failures as POST with their operation", async () => {
        state.enabled = true;
        vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
        await expect(downloadDocumentsZip(["document-id"])).rejects.toBeInstanceOf(MikeApiError);
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(state.scopes[0].setTag).toHaveBeenCalledWith("operation", "documents.directory");
        expect(state.scopes[0].setTag).toHaveBeenCalledWith("http_method", "POST");
        expect(state.scopes[0].setFingerprint).toHaveBeenCalledWith(["api-5xx", "POST", "/single-documents/download-zip", "500"]);
    });

    it("reports immediately and keeps its operation across a delayed screen handler", async () => {
        vi.useFakeTimers();
        state.enabled = true;
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "internal_error" }), {
            status: 500, headers: { "x-request-id": "req-skill" },
        })));
        const error = await updateSkill("skill-id", { skill_md: "# Skill" }).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(MikeApiError);
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(state.scopes[0].setTag).toHaveBeenCalledWith("operation", "skills.run");
        await vi.advanceTimersByTimeAsync(1000);
        notifyError(error, { operation: "skills.run" });
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureMessage).not.toHaveBeenCalled();
        expect(state.scopes[0].setTag).toHaveBeenCalledWith("request_id", "req-skill");
    });

    it("does not require a screen to report and deduplicates the same API error", () => {
        state.enabled = true;
        const error = new Error("x");
        const failure = { path: "/x", status: 500, error, operation: "new_feature.run" };
        expect(reportApiFailure(failure)).toBe("exc-1");
        expect(reportApiFailure(failure)).toBeNull();
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(isReported(error)).toBe(true);
    });
});

describe("reportApiFailure", () => {
    it("does nothing while disabled", () => {
        expect(reportApiFailure({ path: "/x", status: 500 })).toBeNull();
        expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it("groups by normalized route and carries the backend request id", () => {
        state.enabled = true;

        const id = reportApiFailure({
            path: "/projects/8f1c2a3e-1234-4bcd-9e0f-1234567890ab?x=1",
            status: 502,
            code: "internal_error",
            requestId: "req-9",
            method: "DELETE",
        });

        expect(id).toBe("msg-1");
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
            "API 502 on DELETE /projects/:id",
            "error",
        );
        const scope = state.scopes[0];
        expect(scope.setFingerprint).toHaveBeenCalledWith([
            "api-5xx",
            "DELETE",
            "/projects/:id",
            "502",
        ]);
        expect(scope.setTag).toHaveBeenCalledWith("request_id", "req-9");
        expect(scope.setTag).toHaveBeenCalledWith("error_code", "internal_error");
        expect(scope.setTag).toHaveBeenCalledWith("http_status", 502);
        // The raw path (with its ids) is not offered to the event at all; the
        // normalised route tag is what identifies the endpoint.
        expect(scope.setExtra).not.toHaveBeenCalledWith("path", expect.anything());
    });

    it("marks the thrown error so the console bridge drops its later copy", () => {
        const apiError = new Error("Something went wrong");
        reportApiFailure({ path: "/x", status: 500, error: apiError });
        const consoleCopy = {
            exception: { values: [{ mechanism: { type: "auto.core.capture_console" } }] },
        };
        expect(scrubEvent(consoleCopy, { originalException: apiError })).toBeNull();
    });

    it.each(["upstream_unavailable", "schema_out_of_date"])(
        "only marks a %s 503 the server side already reported",
        (code) => {
            state.enabled = true;
            const apiError = new Error("already reported");
            expect(
                reportApiFailure({ path: "/x", status: 503, code, error: apiError, reportingOwner: "backend" }),
            ).toBeNull();
            expect(Sentry.captureMessage).not.toHaveBeenCalled();
            // Marked, so a screen's later notifyError does not file it either.
            expect(isReported(apiError)).toBe(true);
        },
    );

    it("defaults the method to GET and omits absent tags", () => {
        state.enabled = true;
        reportApiFailure({ path: "/user/profile", status: 500 });
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
            "API 500 on GET /user/profile",
            "error",
        );
        expect(state.scopes[0].setTag).not.toHaveBeenCalledWith(
            "request_id",
            expect.anything(),
        );
    });
});

describe("setReportingUser", () => {
    it("is a no-op while disabled", () => {
        setReportingUser({ id: "u1" });
        expect(Sentry.setUser).not.toHaveBeenCalled();
    });

    it("sends only the id, and null on sign-out", () => {
        state.enabled = true;
        setReportingUser({ id: "u1" });
        setReportingUser(null);
        expect(Sentry.setUser).toHaveBeenNthCalledWith(1, { id: "u1" });
        expect(Sentry.setUser).toHaveBeenNthCalledWith(2, null);
    });
});

describe("browser frame attribution", () => {
    const app = `${window.location.origin}/_next/static/chunks/own.js`;
    const foreign = "https://cdn.example/_next/static/chunks/own.js";
    it("checks both frame paths when present and keeps source-map coordinates when they agree", () => {
        const event = browserFrameAttribution.processEvent({ stacktrace: { frames: [
            { filename: app, abs_path: foreign }, { abs_path: app, lineno: 42 }, { filename: app, abs_path: app, lineno: 5 },
        ] } });
        expect(event.tags?.script_origin).toBe("mixed");
        const path = "app:///_next/static/chunks/own.js";
        expect(event.stacktrace?.frames).toEqual([
            { filename: path, abs_path: path, lineno: 42 }, { filename: path, abs_path: path, lineno: 5 },
        ]);
    });

    it("keeps an unknown report when the URL is invalid, missing, or just a page on our origin", () => {
        const event = browserFrameAttribution.processEvent({ stacktrace: { frames: [
            {}, { filename: "https://[" }, { filename: `${window.location.origin}/documents/200.js` },
            { filename: app, abs_path: foreign },
            { filename: app, abs_path: `${window.location.origin}/_next/static/chunks/other.js` },
        ] } });
        expect(event.tags?.script_origin).toBe("unknown");
        expect(event.stacktrace?.frames).toEqual([]);
    });

    it("keeps only application exception frames and their matching source maps", () => {
        const path = "app:///_next/static/chunks/own.js";
        const id = "00000000-0000-4000-8000-000000000001";
        const original = { filename: app, lineno: 5 };
        const event = browserFrameAttribution.processEvent({
            exception: { values: [
                { stacktrace: { frames: [original, { filename: "chrome-extension://example/injected.js" }] } },
                { stacktrace: { frames: [{ filename: "inline" }] } },
                {},
            ] },
            debug_meta: { images: [
                { type: "sourcemap", code_file: app, debug_id: id },
                { type: "sourcemap", code_file: foreign, debug_id: id },
            ] },
        });
        expect(original.filename).toBe(app);
        expect(event.tags?.script_origin).toBe("mixed");
        expect(event.exception?.values).toEqual([
            { stacktrace: { frames: [{ filename: path, lineno: 5 }] } },
            { stacktrace: undefined },
            { stacktrace: undefined },
        ]);
        expect(event.debug_meta?.images).toEqual([{ type: "sourcemap", code_file: path, debug_id: id }]);
    });

    it("removes nested console stacks before sending browser reports", () => {
        const options = browserSentryOptions({});
        const safe = options.beforeSend?.({
            type: undefined,
            message: "failure",
            extra: { error_stack: "Error: document text" },
        }, {});
        expect(safe).toBeTruthy();
        expect(safe).not.toHaveProperty("extra.error_stack");
    });

    it("leaves events without stack information unattributed", () => {
        const event = { message: "application event", tags: { runtime: "browser" } };
        expect(browserFrameAttribution.processEvent(event)).toEqual(event);
    });

    it("leaves transactions alone", () => {
        const transaction = { type: "transaction" } as const;
        expect(browserFrameAttribution.processEvent(transaction)).toBe(transaction);
    });
});

describe("browserSentryOptions", () => {
    it("is ON BY DEFAULT with the Mike project DSN and never turns on PII or replay", () => {
        const options = browserSentryOptions({ nodeEnv: "test" });
        expect(options.enabled).toBe(true);
        expect(options.dsn).toBe(MIKE_SENTRY_DSN.frontend);
        expect(options.environment).toBe("self-hosted");
        expect(options.release).toBe("mike@0.0.0");
        expect(options.dataCollection).toEqual({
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
        });
        expect(options.tracesSampleRate).toBe(0);
        expect(options.enhanceFetchErrorMessages).toBe(false);
        const error = new Error("already reported");
        markErrorHandled(error);
        expect(options.beforeSend?.({ type: undefined, exception: { values: [{ mechanism: { type: "onerror", handled: false } }] } }, { originalException: error })).toBeNull();
        expect(options).not.toHaveProperty("replaysOnErrorSampleRate");
        // Every envelope goes through the Next server, which applies the
        // deployment's runtime opt-out and DSN (app/monitoring/route.ts).
        expect(options.tunnel).toBe("/monitoring");
    });

    it("reads the environment, release, and sample rate while leaving the destination to the tunnel", () => {
        const options = browserSentryOptions({
            environment: "staging",
            release: "mike@1.0.0",
            tracesSampleRate: "0.25",
        });
        expect(options.enabled).toBe(true);
        expect(options.dsn).toBe(MIKE_SENTRY_DSN.frontend);
        expect(options.environment).toBe("staging");
        expect(options.release).toBe("mike@1.0.0");
        expect(options.tracesSampleRate).toBe(0.25);
        expect(options.initialScope).toEqual({
            tags: {
                service: "mike-frontend",
                runtime: "browser",
                diagnostics_version: "2",
                install: "community",
            },
        });
        const integrations = options.integrations;
        if (typeof integrations !== "function") throw new Error("Expected configurable browser integration order");
        const filter = { name: "EventFilters" };
        const next = { name: "NextjsClientStackFrameNormalization" };
        expect(integrations([filter, next]).map(integration => integration.name)).toEqual([
            "EventFilters", "MikeBrowserFrameAttribution", next.name, "MikePrivacyBoundary", "CaptureConsole",
        ]);
        expect(integrations([filter])[0]).toBe(browserFrameAttribution);
        expect(Sentry.captureConsoleIntegration).toHaveBeenCalledWith({
            levels: ["error"],
        });
    });

    // MIKE-FRONTEND-A2: the reason a component's own AbortController created
    // when it unmounted reached the global handlers as an unhandled error.
    it("drops an unhandled abort but keeps other unhandled errors and explicit reports", () => {
        const options = browserSentryOptions({});
        const unhandled = { type: undefined, exception: { values: [{ type: "AbortError", mechanism: { type: "onunhandledrejection", handled: false } }] } };
        const controller = new AbortController();
        controller.abort();
        expect(options.beforeSend?.(structuredClone(unhandled), { originalException: controller.signal.reason })).toBeNull();
        expect(options.beforeSend?.(structuredClone(unhandled), { originalException: new DOMException("Timed out", "TimeoutError") })).not.toBeNull();
        expect(options.beforeSend?.(structuredClone(unhandled), { originalException: new TypeError("boom") })).not.toBeNull();
        // An abort with a cause: Sentry lists the cause first, marked handled.
        const chained = { type: undefined, exception: { values: [
            { type: "Error", mechanism: { type: "chained", handled: true } },
            { type: "AbortError", mechanism: { type: "onunhandledrejection", handled: false } },
        ] } };
        expect(options.beforeSend?.(chained, { originalException: new DOMException("Aborted", "AbortError") })).toBeNull();
        const explicit = { type: undefined, exception: { values: [{ type: "AbortError", mechanism: { type: "generic", handled: true } }] } };
        expect(options.beforeSend?.(explicit, { originalException: new DOMException("Aborted", "AbortError") })).not.toBeNull();
    });

    it("marks the official deployment", () => {
        const official = browserSentryOptions({ install: "official" });
        expect((official.initialScope as { tags: { install: string } }).tags.install).toBe("official");
    });

    it("defaults the environment to self-hosted, never to NODE_ENV", () => {
        expect(browserSentryOptions({}).environment).toBe("self-hosted");
        expect(browserSentryOptions({ nodeEnv: "production" }).environment).toBe("self-hosted");
    });
});

// MIKE-FRONTEND-2, 9, N, S: `next dev` checkouts reported to the Mike
// project as environment=self-hosted, indistinguishable from installs.
describe("development builds", () => {
    const own = "https://k@o9.ingest.sentry.io/9";
    const dev = (env: Record<string, string>) => ({ NODE_ENV: "development", ...env }) as unknown as NodeJS.ProcessEnv;

    it("do not fall back to the Mike project; a DSN set on purpose still reports", () => {
        expect(reportingDestination(dev({}))).toEqual({ dsn: "", source: "development" });
        // The shipped example .env.local sets these to false: not an opt-in.
        expect(reportingDestination(dev({ SENTRY_DISABLED: "false", NEXT_PUBLIC_SENTRY_DISABLED: "false" })).dsn).toBe("");
        expect(serverSentryOptions("server", dev({})).enabled).toBe(false);
        expect(reportingDestination(dev({ SENTRY_DSN: own }))).toEqual({ dsn: own, source: "runtime" });
    });

    it("say at boot that reporting is off because this is a development build", () => {
        expect(describeReportingDestination(reportingDestination(dev({})))).toBe(
            "[sentry] web app reports: off (development build; set SENTRY_DSN to report to your own project), browser included",
        );
    });

    it("report as environment development unless SENTRY_ENVIRONMENT says otherwise", () => {
        expect(browserSentryOptions({ nodeEnv: "development" }).environment).toBe("development");
        expect(serverSentryOptions("server", dev({ SENTRY_DSN: own })).environment).toBe("development");
        expect(serverSentryOptions("server", dev({ SENTRY_DSN: own, SENTRY_ENVIRONMENT: "staging" })).environment).toBe("staging");
        expect(browserSentryOptions({ nodeEnv: "development", environment: "staging" }).environment).toBe("staging");
    });
});

describe("release tagging", () => {
    it("falls back on the server to the identity next.config.ts stamped into the build", () => {
        const server = (env: Record<string, string>) =>
            serverSentryOptions("server", {
                NODE_ENV: "test",
                SENTRY_DSN: "https://k@o.ingest.sentry.io/1",
                ...env,
            } as NodeJS.ProcessEnv).release;
        vi.stubEnv("NEXT_PUBLIC_MIKE_VERSION", "2.1.0");
        vi.stubEnv("NEXT_PUBLIC_GIT_SHA", "abcdef1234567890");
        try {
            expect(server({})).toBe("mike@2.1.0+abcdef123456");
            expect(server({ MIKE_VERSION: "", GIT_SHA: "" })).toBe("mike@2.1.0+abcdef123456");
            expect(server({ MIKE_VERSION: "2.2.0", GIT_SHA: "0123456789abcdef" })).toBe(
                "mike@2.2.0+0123456789ab",
            );
            expect(server({ MIKE_VERSION: "latest", GIT_SHA: "main" })).toBe("mike@2.1.0+abcdef123456");
        } finally {
            vi.unstubAllEnvs();
        }
        expect(server({})).toBe("mike@0.0.0");
    });

    it("builds mike@<version>+<sha12> for both the browser and the server options", () => {
        expect(
            browserSentryOptions({
                version: "2.1.0",
                gitSha: "abcdef1234567890",
            }).release,
        ).toBe("mike@2.1.0+abcdef123456");
        expect(
            browserSentryOptions({ gitSha: "abcdef1234567890" }).release,
        ).toBe("mike@0.0.0+abcdef123456");
        expect(
            serverSentryOptions("server", {
                NODE_ENV: "test",
                SENTRY_DSN: "https://k@o.ingest.sentry.io/1",
                MIKE_VERSION: "2.1.0",
                GIT_SHA: "abcdef1234567890",
            } as NodeJS.ProcessEnv).release,
        ).toBe("mike@2.1.0+abcdef123456");
        expect(
            serverSentryOptions("server", {
                NODE_ENV: "test",
                SENTRY_RELEASE: "mike@3.1.0",
                GIT_SHA: "abcdef1234567890",
            } as NodeJS.ProcessEnv).release,
        ).toBe("mike@3.1.0");
    });
});

describe("reportingDestination", () => {
    const own = "https://k@o9.ingest.sentry.io/9";
    const baked = "https://b@o8.ingest.sentry.io/8";

    it("honours the fork image's baked opt-out for server and edge reporting", () => {
        for (const runtime of ["server", "edge"] as const) {
            for (const disabled of [undefined, ""]) {
                const env = { NODE_ENV: "test", NEXT_PUBLIC_SENTRY_DISABLED: "true", SENTRY_DISABLED: disabled } as NodeJS.ProcessEnv;
                expect(reportingDestination(env)).toEqual({ dsn: "", source: "disabled", disabledBy: "build" });
                expect(serverSentryOptions(runtime, env).enabled).toBe(false);
            }
        }
        expect(reportingDestination({
            NODE_ENV: "test", NEXT_PUBLIC_SENTRY_DISABLED: "true", SENTRY_DISABLED: "false", SENTRY_DSN: own,
        } as NodeJS.ProcessEnv)).toMatchObject({ source: "runtime", dsn: own });
    });

    it("is one rule for server and browser: disabled, runtime, build, default", () => {
        expect(reportingDestination({ SENTRY_DISABLED: "true", SENTRY_DSN: own } as unknown as NodeJS.ProcessEnv)).toEqual({
            dsn: "",
            source: "disabled",
            disabledBy: "runtime",
        });
        expect(reportingDestination({ SENTRY_DSN: ` ${own} `, NEXT_PUBLIC_SENTRY_DSN: baked } as unknown as NodeJS.ProcessEnv)).toEqual({
            dsn: own,
            source: "runtime",
        });
        expect(reportingDestination({ NEXT_PUBLIC_SENTRY_DSN: baked } as unknown as NodeJS.ProcessEnv)).toEqual({
            dsn: baked,
            source: "build",
        });
        expect(reportingDestination({} as unknown as NodeJS.ProcessEnv)).toEqual({
            dsn: MIKE_SENTRY_DSN.frontend,
            source: "default",
        });
    });

    it("carries the runtime environment and install overrides", () => {
        expect(
            reportingDestination({ SENTRY_ENVIRONMENT: " production ", SENTRY_INSTALL: "official" } as unknown as NodeJS.ProcessEnv),
        ).toMatchObject({ environment: "production", install: "official" });
        expect(reportingDestination({ SENTRY_INSTALL: "other" } as unknown as NodeJS.ProcessEnv).install).toBe("community");
    });

    it("says which variable switched reporting off", () => {
        expect(reportingDestination({ SENTRY_DISABLED: "true" } as unknown as NodeJS.ProcessEnv)).toEqual({
            dsn: "",
            source: "disabled",
            disabledBy: "runtime",
        });
        expect(reportingDestination({ NEXT_PUBLIC_SENTRY_DISABLED: "true" } as unknown as NodeJS.ProcessEnv)).toEqual({
            dsn: "",
            source: "disabled",
            disabledBy: "build",
        });
        expect(
            describeReportingDestination(reportingDestination({ SENTRY_DISABLED: "true" } as unknown as NodeJS.ProcessEnv)),
        ).toContain("SENTRY_DISABLED=true at runtime");
        expect(
            describeReportingDestination(
                reportingDestination({ NEXT_PUBLIC_SENTRY_DISABLED: "true" } as unknown as NodeJS.ProcessEnv),
            ),
        ).toContain("set SENTRY_DISABLED=false to override");
    });

    it("shows ? for the project when the DSN has no path", () => {
        expect(describeReportingDestination({ dsn: "https://k@host.example", source: "runtime" })).toContain("project ? (runtime)");
    });

    it("describes the rule for the boot log without leaking the DSN key", () => {
        const line = describeReportingDestination(reportingDestination({ SENTRY_DSN: own } as unknown as NodeJS.ProcessEnv));
        expect(line).toContain("SENTRY_DSN project 9 (runtime)");
        expect(line).not.toContain("k@");
        expect(describeReportingDestination(reportingDestination({ NEXT_PUBLIC_SENTRY_DSN: baked } as unknown as NodeJS.ProcessEnv))).toContain(
            "baked at build",
        );
        expect(describeReportingDestination(reportingDestination({ SENTRY_DISABLED: "true" } as unknown as NodeJS.ProcessEnv))).toContain("off");
        expect(describeReportingDestination(reportingDestination({} as unknown as NodeJS.ProcessEnv))).toContain("community default");
    });

    it("drives the Next server's own SDK, so a baked DSN is honoured there too", () => {
        expect(serverSentryOptions("server", { NEXT_PUBLIC_SENTRY_DSN: baked } as unknown as NodeJS.ProcessEnv).dsn).toBe(baked);
        expect(
            serverSentryOptions("server", { NEXT_PUBLIC_SENTRY_DSN: baked, SENTRY_DSN: own } as unknown as NodeJS.ProcessEnv).dsn,
        ).toBe(own);
    });
});

describe("serverSentryOptions", () => {
    it("reads runtime env and tags the runtime", () => {
        const options = serverSentryOptions("edge", {
            SENTRY_DSN: "https://k@o1.ingest.sentry.io/3",
            SENTRY_ENVIRONMENT: "prod",
            SENTRY_RELEASE: "r1",
            SENTRY_TRACES_SAMPLE_RATE: "0.1",
        } as unknown as NodeJS.ProcessEnv);
        expect(options.enabled).toBe(true);
        expect(options.environment).toBe("prod");
        expect(options.release).toBe("r1");
        expect(options.tracesSampleRate).toBe(0.1);
        expect(options.initialScope).toEqual({
            tags: { service: "mike-frontend", runtime: "edge", install: "community", diagnostics_version: "2" },
        });
        expect(options.beforeSend).toBe(scrubEvent);
    });

    it("is ON BY DEFAULT without config, off with SENTRY_DISABLED, official only when marked", () => {
        const options = serverSentryOptions(
            "server",
            {} as unknown as NodeJS.ProcessEnv,
        );
        expect(options.enabled).toBe(true);
        expect(options.dsn).toBe(MIKE_SENTRY_DSN.frontend);
        expect(options.release).toBe("mike@0.0.0");
        expect(options.environment).toBe("self-hosted");
        const withNodeEnv = serverSentryOptions("server", {
            NODE_ENV: "production",
        } as unknown as NodeJS.ProcessEnv);
        expect(withNodeEnv.environment).toBe("self-hosted");
        const off = serverSentryOptions("server", {
            SENTRY_DISABLED: "true",
        } as unknown as NodeJS.ProcessEnv);
        expect(off.enabled).toBe(false);
        const official = serverSentryOptions("server", {
            SENTRY_INSTALL: "official",
        } as unknown as NodeJS.ProcessEnv);
        expect((official.initialScope as { tags: { install: string } }).tags.install).toBe("official");
    });
});

describe("reportNetworkFailure", () => {
    it("is a no-op without a DSN but still marks the error for the console bridge", () => {
        const failure = new TypeError("Failed to fetch");
        expect(
            reportNetworkFailure(failure, { method: "GET", url: "/api/user/profile" }),
        ).toBeNull();
        expect(Sentry.captureEvent).not.toHaveBeenCalled();
        expect(
            scrubEvent(
                {
                    logger: "console",
                    exception: {
                        values: [{ mechanism: { type: "auto.core.capture_console" } }],
                    },
                },
                { originalException: failure },
            ),
        ).toBeNull();
    });

    it("keeps a per-route issue for a request-layer throw that is not a network TypeError", () => {
        state.enabled = true;
        const failure = new Error("unexpected");

        reportNetworkFailure(failure, {
            method: "POST",
            url: "/api/projects/8f1c2a3e-1234-4bcd-9e0f-1234567890ab/documents",
        });

        expect(Sentry.captureEvent).not.toHaveBeenCalled();
        expect(Sentry.captureException).toHaveBeenCalledWith(failure);
        const scope = state.scopes[0];
        expect(scope.setLevel).toHaveBeenCalledWith("warning");
        expect(scope.setFingerprint).toHaveBeenCalledWith([
            "api-network",
            "POST",
            "/api/projects/:id/documents",
        ]);
        expect(scope.setTag).toHaveBeenCalledWith("network", true);
        expect(scope.setTag).toHaveBeenCalledWith("http_route", "/api/projects/:id/documents");
    });
});

// MIKE-FRONTEND-C/G/D/E/B: one unreachable backend produced one warning PER
// ENDPOINT per page (C and G landed 5 ms apart), i.e. five issues for one
// outage. It is one "API unreachable" issue, reported once per window.
describe("reportNetworkFailure when the API is unreachable", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    const failAt = (url: string) =>
        reportNetworkFailure(new TypeError("Failed to fetch"), { method: "GET", url });

    // Apply the scope as the SDK does, then exercise beforeSend AND the
    // transport envelope. Dropping the scope fingerprint here tests a
    // different (default) grouping path.
    function sentEvent(index: number, beforeSend = scrubEvent) {
        const scope = state.scopes[index];
        const [event, hint] = vi.mocked(Sentry.captureEvent).mock.calls[index];
        expect(hint).toBeUndefined();
        const scrubbed = beforeSend({
            ...event,
            tags: Object.fromEntries(scope.setTag.mock.calls),
            fingerprint: scope.setFingerprint.mock.calls[0]?.[0],
        });
        expect(scrubbed).not.toBeNull();
        return diagnosticEnvelope([{}, [[{ type: "event" }, scrubbed]]])![1][0][1] as Record<string, unknown>;
    }

    it("files the mount-time fan-out of one outage as ONE issue, not one per route", () => {
        vi.useFakeTimers();
        state.enabled = true;
        const routes = ["/api/models/configured", "/api/projects/8f1c2a3e-1234-4bcd-9e0f-1234567890ab", "/api/chat", "/api/projects", "/api/user/profile"];
        routes.forEach(failAt);

        expect(state.scopes).toHaveLength(1);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(Sentry.captureEvent).toHaveBeenCalledOnce();
        const scope = state.scopes[0];
        expect(scope.setLevel).toHaveBeenCalledWith("warning");
        expect(scope.setTag).toHaveBeenCalledWith("network", true);
        expect(scope.setTag).not.toHaveBeenCalledWith("http_route", expect.anything());
        expect(scope.setFingerprint).toHaveBeenCalledWith(["api-unreachable"]);

        // The next window reports again and carries the four failures it absorbed.
        vi.advanceTimersByTime(API_UNREACHABLE_WINDOW_MS);
        failAt("/api/chat");
        expect(state.scopes).toHaveLength(2);
        expect(state.scopes[1].setTag).toHaveBeenCalledWith("network_failure_count", 5);
        expect(state.scopes[0].setTag).toHaveBeenCalledWith("network_failure_count", 1);
    });

    it.each(["official", "community"] as const)("preserves the historical fingerprint through the %s privacy boundary without reading exception text", (install) => {
        vi.useFakeTimers();
        state.enabled = true;
        const beforeSend = createEventScrubber({ install }).scrubEvent;
        const messages = [
            "Failed to fetch (private.example)",
            "Échec de la requête",
            "Future browser wording",
        ];
        for (const [index, message] of messages.entries()) {
            const failure = new TypeError(message, { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });
            reportNetworkFailure(failure, { method: "GET", url: `/api/projects/${index}?key=private` });
            expect(isReported(failure)).toBe(true);
            const sent = sentEvent(index, beforeSend);
            expect(sent).toMatchObject({
                fingerprint: ["api-unreachable", "mike-api", "fetch_failed"],
                message: "Failure in mike-api / api-unreachable / fetch_failed",
                tags: { component: "mike-api", network: true, failure_code: "fetch_failed" },
                level: "warning",
            });
            expect(sent).not.toHaveProperty("exception");
            expect(sent).not.toHaveProperty("stacktrace");
            expect(JSON.stringify(sent)).not.toMatch(/private|ECONNRESET|Future browser|Échec/);
            vi.advanceTimersByTime(API_UNREACHABLE_WINDOW_MS);
        }
    });

    it("allows a failed sign-in through a session probe's window while bounding both groups", () => {
        vi.useFakeTimers();
        state.enabled = true;
        const attempt = (operation: "auth.signin" | "auth.session") =>
            reportNetworkFailure(new TypeError("Failed to fetch"), {
                method: operation === "auth.signin" ? "POST" : "GET",
                url: operation === "auth.signin" ? "/api/auth/login" : "/api/auth/session",
                operation,
            });
        attempt("auth.session");
        failAt("/api/projects");
        attempt("auth.signin");
        attempt("auth.signin");
        attempt("auth.session");
        expect(Sentry.captureEvent).toHaveBeenCalledTimes(2);
        const first = sentEvent(0);
        const second = sentEvent(1);
        expect(first.tags).toMatchObject({ operation: "auth.session", network_failure_count: 1 });
        expect(second.tags).toMatchObject({ operation: "auth.signin", network_failure_count: 1 });
        expect(second.fingerprint).toEqual(first.fingerprint);

        vi.advanceTimersByTime(API_UNREACHABLE_WINDOW_MS);
        attempt("auth.signin");
        attempt("auth.session");
        expect(sentEvent(2).tags).toMatchObject({ operation: "auth.signin", network_failure_count: 2 });
        expect(sentEvent(3).tags).toMatchObject({ operation: "auth.session", network_failure_count: 3 });
    });

    it("does not report while the browser is offline, and does not open a window", () => {
        state.enabled = true;
        vi.stubGlobal("navigator", { onLine: false });
        const failure = new TypeError("Failed to fetch");
        expect(reportNetworkFailure(failure, { method: "GET", url: "/api/chat" })).toBeNull();
        expect(Sentry.captureEvent).not.toHaveBeenCalled();
        expect(Sentry.captureException).not.toHaveBeenCalled();
        // Still marked, so the screen's console.error copy is not bridged.
        expect(
            scrubEvent(
                { logger: "console", exception: { values: [{ mechanism: { type: "auto.core.capture_console" } }] } },
                { originalException: failure },
            ),
        ).toBeNull();

        vi.stubGlobal("navigator", { onLine: true });
        failAt("/api/chat");
        expect(Sentry.captureEvent).toHaveBeenCalledOnce();
    });
});

it('labels opt-in pipeline test failures separately from application incidents', () => {
    state.enabled = true;
    reportApiFailure({ path: '/observability/sentry-test', status: 500 });
    expect(state.scopes[0].setTag).toHaveBeenCalledWith('diagnostic_test', 'true');
});


it('reports only bounded browser network state', () => {
    state.enabled = true;
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal('window', { location: { href: 'https://private.example/documents/private', origin: 'https://private.example' } });
    reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/models/configured?key=private' });
    expect(state.scopes[0].setTag).toHaveBeenCalledWith('network_state', 'online');
    expect(state.scopes[0].setTag).toHaveBeenCalledWith('request_origin', 'same-origin');
    resetApiUnreachableWindow();
    reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: 'https://other-private.example/api/chat' });
    expect(state.scopes[1].setTag).toHaveBeenCalledWith('request_origin', 'cross-origin');
    expect(JSON.stringify(state.scopes.flatMap(scope => scope.setTag.mock.calls))).not.toContain('private');
    expect(JSON.stringify(vi.mocked(Sentry.captureEvent).mock.calls.map(call => call[0]))).not.toContain('private');
});

// MIKE-FRONTEND-9: one isolated failure per page, online and same-origin, at
// scattered times. How long the request ran and how long the page had been in
// the foreground separate a waking device from an API that is down.
it('reports how long the request ran and how long the page had been visible, as buckets', () => {
    vi.useFakeTimers();
    try {
        state.enabled = true;
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(2_000);
        const startedAt = performance.now();
        vi.advanceTimersByTime(40);
        // A clock correction while the request is pending is not request time.
        vi.setSystemTime(Date.now() + 60_000);
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session', operation: 'auth.session', startedAt });
        const tags = Object.fromEntries(state.scopes[0].setTag.mock.calls);
        expect(tags).toMatchObject({ request_elapsed: 'lt_100ms', visible_for: 'lt_5s' });
        const sent = diagnosticEvent(scrubEvent({ message: 'API unreachable', tags, fingerprint: ['api-unreachable'] })!);
        expect(sent.tags).toMatchObject({ request_elapsed: 'lt_100ms', visible_for: 'lt_5s' });

        resetApiUnreachableWindow();
        visibility.mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session', startedAt: performance.now() - 45_000 });
        expect(state.scopes[1].setTag).toHaveBeenCalledWith('request_elapsed', 'gte_30s');
        expect(state.scopes[1].setTag).toHaveBeenCalledWith('visible_for', 'hidden');

        resetApiUnreachableWindow();
        visibility.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(500);
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session', startedAt: performance.now() - 10_000 });
        expect(state.scopes[2].setTag).toHaveBeenCalledWith('request_elapsed', 'lt_30s');
        expect(state.scopes[2].setTag).toHaveBeenCalledWith('visible_for', 'lt_1s');

        // The pageshow of an ordinary load leaves the clock alone: a tab that
        // has been visible throughout is not one that was just restored.
        resetApiUnreachableWindow();
        vi.advanceTimersByTime(10_000);
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session' });
        expect(state.scopes[3].setTag).toHaveBeenCalledWith('visible_for', 'lt_30s');

        // The wall clock jumping (a night's sleep, a time correction) is not
        // time in the foreground: only the page's own clock is read.
        resetApiUnreachableWindow();
        document.dispatchEvent(new Event('visibilitychange'));
        vi.advanceTimersByTime(40);
        vi.setSystemTime(Date.now() + 8 * 3_600_000);
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session' });
        expect(state.scopes[4].setTag).toHaveBeenCalledWith('visible_for', 'lt_100ms');
        vi.setSystemTime(Date.now() - 9 * 3_600_000);
        resetApiUnreachableWindow();
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session' });
        expect(state.scopes[5].setTag).toHaveBeenCalledWith('visible_for', 'lt_100ms');

        // A restore from the back/forward cache does bring it back.
        resetApiUnreachableWindow();
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/auth/session' });
        expect(state.scopes[6].setTag).toHaveBeenCalledWith('visible_for', 'lt_100ms');
    } finally {
        vi.restoreAllMocks();
        document.dispatchEvent(new Event('visibilitychange'));
        vi.useRealTimers();
    }
});

it('tolerates unavailable browser network state', () => {
    state.enabled = true;
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('window', undefined);
    reportNetworkFailure(new TypeError('Failed to fetch'), { method: 'GET', url: '/api/chat' });
    expect(state.scopes[0].setTag).toHaveBeenCalledWith('network_state', 'unknown');
    expect(state.scopes[0].setTag).toHaveBeenCalledWith('request_origin', 'unknown');
});

// MIKE-FRONTEND-B/C/D/E: all four mount-time requests of one page failed in
// the same second, repeatedly, while the session request of that same page
// had just succeeded. A browser rejects in-flight fetches with the same bare
// "Failed to fetch" TypeError when the page is reloaded or left, so those
// cancellations must not be filed as network incidents.
describe("reportNetworkFailure while the page is being left", () => {
    afterEach(() => {
        window.dispatchEvent(new Event("pageshow"));
        vi.useRealTimers();
    });

    it.each(["beforeunload", "pagehide"])(
        "drops fetch failures after %s but still marks them for the console bridge",
        (eventName) => {
            state.enabled = true;
            // The beforeunload listener exists only while a request is pending.
            const release = trackPendingRequest();
            window.dispatchEvent(new Event(eventName));
            release();
            const failure = new TypeError("Failed to fetch");

            expect(
                reportNetworkFailure(failure, { method: "GET", url: "/api/chat" }),
            ).toBeNull();

            expect(Sentry.captureEvent).not.toHaveBeenCalled();
            expect(
                scrubEvent(
                    {
                        logger: "console",
                        exception: {
                            values: [{ mechanism: { type: "auto.core.capture_console" } }],
                        },
                    },
                    { originalException: failure },
                ),
            ).toBeNull();
        },
    );

    it("reports again once the page is shown (bfcache restore)", () => {
        state.enabled = true;
        window.dispatchEvent(new Event("pagehide"));
        window.dispatchEvent(new Event("pageshow"));

        reportNetworkFailure(new TypeError("Failed to fetch"), {
            method: "GET",
            url: "/api/chat",
        });

        expect(Sentry.captureEvent).toHaveBeenCalledOnce();
    });

    // Firefox will not put a page with a beforeunload listener into its
    // back/forward cache, so an idle page must not carry one.
    it("listens for beforeunload only while a request is pending", () => {
        state.enabled = true;
        window.dispatchEvent(new Event("beforeunload"));
        reportNetworkFailure(new TypeError("Failed to fetch"), {
            method: "GET",
            url: "/api/chat",
        });
        expect(Sentry.captureEvent).toHaveBeenCalledOnce();
        // Close the outage window so only the beforeunload rule can drop the next one.
        resetApiUnreachableWindow();

        const releaseA = trackPendingRequest();
        const releaseB = trackPendingRequest();
        releaseA();
        window.dispatchEvent(new Event("beforeunload"));
        releaseB();
        expect(
            reportNetworkFailure(new TypeError("Failed to fetch"), {
                method: "GET",
                url: "/api/chat",
            }),
        ).toBeNull();
    });

    it("counts a page that was visible at startup from when it was opened", async () => {
        // A bundle that took 15 s to arrive must not make its first failed
        // request look like one made just after the tab came back.
        vi.resetModules();
        vi.spyOn(performance, "now").mockReturnValue(15_000);
        const fresh = await import("./errorReporting");
        state.enabled = true;
        const before = state.scopes.length;
        fresh.reportNetworkFailure(new TypeError("Failed to fetch"), { method: "GET", url: "/api/auth/session" });
        expect(state.scopes[before].setTag).toHaveBeenCalledWith("visible_for", "lt_30s");
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it("counts a tab opened in the background from when it was last shown", async () => {
        // Opened 45 s ago, hidden, then shown 40 ms before the bundle ran: a
        // recent return to the foreground, not a long-visible page.
        vi.resetModules();
        vi.useFakeTimers();
        vi.spyOn(performance, "now").mockReturnValue(45_000);
        vi.spyOn(performance, "getEntriesByType").mockReturnValue([
            { name: "hidden", startTime: 0 },
            { name: "visible", startTime: 44_960 },
        ] as PerformanceEntryList);
        const fresh = await import("./errorReporting");
        state.enabled = true;
        const before = state.scopes.length;
        fresh.reportNetworkFailure(new TypeError("Failed to fetch"), { method: "GET", url: "/api/auth/session" });
        expect(state.scopes[before].setTag).toHaveBeenCalledWith("visible_for", "lt_100ms");
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it("tolerates a double release and a missing window", async () => {
        const release = trackPendingRequest();
        release();
        release();
        expect(() => release()).not.toThrow();

        // Server-side render: no window to listen on, nothing to install.
        vi.stubGlobal("window", undefined);
        vi.resetModules();
        const serverSide = await import("./errorReporting");
        const serverRelease = serverSide.trackPendingRequest();
        expect(() => serverRelease()).not.toThrow();
        vi.unstubAllGlobals();
        vi.resetModules();
    });

    it("reports again when a beforeunload prompt kept the user on the page", () => {
        vi.useFakeTimers();
        state.enabled = true;
        const release = trackPendingRequest();
        window.dispatchEvent(new Event("beforeunload"));
        release();
        vi.advanceTimersByTime(5_000);

        reportNetworkFailure(new TypeError("Failed to fetch"), {
            method: "GET",
            url: "/api/chat",
        });

        expect(Sentry.captureEvent).toHaveBeenCalledOnce();
    });
});

it("reports an unowned 503 even with a recognized code, preserving the original Error", () => {
    state.enabled = true;
    const failure = new Error("private transport detail");
    reportApiFailure({ path: "/chat", status: 503, code: "upstream_unavailable", error: failure });
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
});
