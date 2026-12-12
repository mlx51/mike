import { fetchWithReporting, type FetchOptions } from "./fetchWithReporting";
import type { BACKEND_REPORTING_OWNER } from "@mike/client";
import { HttpError, readHttpFailure } from "./httpFailure";
import {
    markErrorHandled,
    reportApiFailure,
} from "@/app/lib/errorReporting";
import {
    reportedUpstreamMessage,
    type Operation,
} from "@mike/client";

export interface AuthUser {
    id: string;
    email: string;
    pendingEmail: string | null;
    createdWithGoogle: boolean;
}

export interface MfaFactor {
    id: string;
    friendly_name?: string | null;
    factor_type: string;
    status?: string;
}

export class AuthApiError extends HttpError {
    override name = "AuthApiError";

    constructor(
        status: number,
        code: string | null,
        message: string,
        requestId: string | null = null,
        reportingOwner?: typeof BACKEND_REPORTING_OWNER,
    ) {
        super({ message, status, code, requestId, reportingOwner });
    }
}

type AuthReporting = Pick<FetchOptions, "suppressFailure">;

async function authRequest<T>(
    operation: Operation,
    path: string,
    init?: RequestInit,
    { suppressFailure }: AuthReporting = {},
): Promise<T> {
    const url = `/api/auth${path}`;
    const method = init?.method ?? "GET";
    const response = await fetchWithReporting(url, {
        ...init,
        credentials: "include",
        cache: "no-store",
    }, { operation, suppressFailure, defaultJsonHeader: init?.body ? "Content-Type" : undefined });
    if (!response.ok) {
        const { status, code, detail, requestId, reportingOwner } = await readHttpFailure(response);
        const error = new AuthApiError(
            status,
            code,
            reportedUpstreamMessage(code) ?? detail ?? "Authentication could not be completed.",
            requestId,
            reportingOwner,
        );
        // A 4xx is the auth server's intentional answer (wrong password, a
        // spent link); a 5xx is a fault, reported under the same request id
        // the backend attached to its own event, unless the backend or the
        // gateway explicitly claims ownership in the response.
        if (suppressFailure?.(error)) markErrorHandled(error);
        else if (status >= 500) {
            reportApiFailure({
                operation,
                path: url,
                status,
                code,
                requestId,
                method,
                error,
                reportingOwner,
            });
        }
        throw error;
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
}

export async function getAuthSession(
    options: AuthReporting = {},
): Promise<AuthUser | null> {
    try {
        return (
            await authRequest<{ user: AuthUser }>("auth.session", "/session", undefined, options)
        ).user;
    } catch (error) {
        if (error instanceof AuthApiError && error.status === 401) return null;
        throw error;
    }
}

export async function login(email: string, password: string) {
    return authRequest<{ user: AuthUser }>("auth.signin", "/login", {
        method: "POST",
        body: JSON.stringify({ email, password }),
    });
}

export async function signup(email: string, password: string, next: string) {
    return authRequest<{
        user: AuthUser;
        requiresEmailConfirmation: boolean;
    }>("auth.signup", "/signup", {
        method: "POST",
        body: JSON.stringify({ email, password, next }),
    });
}

/** Which sign-in routes this deployment offers, and whether it still needs its first account. */
export interface SignInOptions {
    google: boolean;
    sso: boolean;
    setupRequired: boolean;
    /** False while email sign-up cannot work on this deployment (no email configured). */
    signup: boolean;
}

/**
 * Bounded: the login page holds its provider buttons back until this
 * answers, so a hung request must fall back to showing them (see
 * useSignInOptions) rather than leave them missing.
 */
export async function getSignInOptions() {
    return authRequest<SignInOptions>("auth.options", "/options", {
        signal: AbortSignal.timeout(8_000),
    });
}

/** First-run setup: create this deployment's first account and sign it in. */
export async function setupFirstAccount(email: string, password: string) {
    return authRequest<{ user: AuthUser }>("auth.setup", "/setup", {
        method: "POST",
        body: JSON.stringify({ email, password }),
    });
}

export async function startGoogleOAuth(next: string) {
    return authRequest<{ url: string }>("auth.signin", "/oauth", {
        method: "POST",
        body: JSON.stringify({ provider: "google", next }),
    });
}

export function startSso(next: string, email: string) {
    return authRequest<{ url: string }>("auth.signin", "/oauth", {
        method: "POST",
        body: JSON.stringify({ provider: "sso", next, email }),
    });
}

export async function exchangeAuthCode(code: string) {
    return authRequest<{ user: AuthUser }>("auth.signin", "/exchange", {
        method: "POST",
        body: JSON.stringify({ code }),
    });
}

export async function requestPasswordReset(email: string) {
    return authRequest<void>("auth.signin", "/password-reset", {
        method: "POST",
        body: JSON.stringify({ email }),
    });
}

export async function logout(scope: "local" | "global" = "local") {
    return authRequest<void>("auth.session", "/logout", {
        method: "POST",
        body: JSON.stringify({ scope }),
    });
}

export async function updateAuthEmail(email: string, next: string) {
    return authRequest<{ user: AuthUser }>("auth.session", "/email", {
        method: "PATCH",
        body: JSON.stringify({ email, next }),
    });
}

export async function updateAuthPassword(password: string, signOut = false) {
    return authRequest<{ user: AuthUser }>("auth.session", "/password", {
        method: "PATCH",
        body: JSON.stringify({ password, signOut }),
    });
}

export function listMfaFactors() {
    return authRequest<{ all: MfaFactor[]; totp: MfaFactor[] }>("auth.mfa", "/mfa/factors");
}

export function getMfaAssurance() {
    return authRequest<{
        currentLevel: string | null;
        nextLevel: string | null;
    }>("auth.mfa", "/mfa/assurance");
}

export function enrollMfa(friendlyName: string) {
    return authRequest<{
        id: string;
        totp: { qr_code: string; secret: string };
    }>("auth.mfa", "/mfa/enroll", {
        method: "POST",
        body: JSON.stringify({ friendlyName }),
    });
}

export function challengeMfa(factorId: string) {
    return authRequest<{ id: string }>("auth.mfa", "/mfa/challenge", {
        method: "POST",
        body: JSON.stringify({ factorId }),
    });
}

export function verifyMfa(factorId: string, challengeId: string, code: string) {
    return authRequest<unknown>("auth.mfa", "/mfa/verify", {
        method: "POST",
        body: JSON.stringify({ factorId, challengeId, code }),
    });
}

export function challengeAndVerifyMfa(factorId: string, code: string) {
    return authRequest<unknown>("auth.mfa", "/mfa/challenge-and-verify", {
        method: "POST",
        body: JSON.stringify({ factorId, code }),
    });
}

export function unenrollMfa(factorId: string) {
    return authRequest<unknown>(
        "auth.mfa",
        `/mfa/factors/${encodeURIComponent(factorId)}`,
        {
            method: "DELETE",
        },
    );
}

export function clearLegacyBrowserAuthStorage() {
    if (typeof window === "undefined") return;
    for (const storage of [window.localStorage, window.sessionStorage]) {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
            const key = storage.key(index);
            if (key && /(?:^|-)auth-token(?:$|-)|supabase.*auth/i.test(key)) {
                storage.removeItem(key);
            }
        }
    }
}
