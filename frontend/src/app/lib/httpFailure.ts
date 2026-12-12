import { BACKEND_REPORTING_OWNER, isAbortError } from "@mike/client";

/** Keep the same failure identity across HTTP clients, streams and inline notices. */
export class HttpError extends Error {
    status: number;
    code: string | null;
    resource?: "file" | "storage";
    requestId: string | null;
    reportingOwner?: typeof BACKEND_REPORTING_OWNER;

    constructor(args: {
        message: string;
        status: number;
        code?: string | null;
        resource?: "file" | "storage";
        requestId?: string | null;
        reportingOwner?: typeof BACKEND_REPORTING_OWNER;
    }) {
        super(args.message);
        this.status = args.status;
        this.code = args.code ?? null;
        this.resource = args.resource;
        this.requestId = args.requestId ?? null;
        this.reportingOwner = args.reportingOwner;
    }
}

function nonBlank(value: unknown): string | null {
    return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Consume an HTTP refusal once. A stream endpoint can return an open SSE
 * connection even on failure, so only read it when it promises JSON.
 * Ordinary API calls also accept JSON from gateways that omit the type.
 */
export async function readHttpFailure(response: Response, { stream = false } = {}) {
    let value: unknown;
    let responseKind: "non_json" | undefined;
    if (stream && !/json/i.test(response.headers.get("content-type") ?? "")) {
        // Do not wait for the remote stream to finish closing.
        void response.body?.cancel().catch(() => {});
    } else {
        try {
            value = await response.json();
        } catch (error) {
            if (isAbortError(error)) throw error;
            // Malformed or interrupted body. The status and headers still apply.
            responseKind = "non_json";
        }
    }
    const body = value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
    const reportingOwner: typeof BACKEND_REPORTING_OWNER | undefined = body.reporting_owner === BACKEND_REPORTING_OWNER
        ? BACKEND_REPORTING_OWNER
        : undefined;
    return {
        status: response.status,
        ...(responseKind && { responseKind }),
        code: nonBlank(body.code),
        resource: body.resource === "file" || body.resource === "storage"
            ? body.resource as "file" | "storage"
            : undefined,
        requestId: nonBlank(body.request_id) ?? nonBlank(response.headers.get("x-request-id")),
        reportingOwner,
        // Only client errors contain user-facing detail. Never attach the
        // server's diagnostic text or the raw payload to a thrown error.
        detail: response.status >= 400 && response.status < 500 ? nonBlank(body.detail) : null,
        provider: nonBlank(body.provider),
    };
}
