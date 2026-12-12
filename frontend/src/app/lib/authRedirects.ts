import { AUTH_ERROR_MESSAGES, type AuthErrorCode } from "./authMessages";

// App pages use slug or ID path segments. Exclude API routes, arbitrary
// return paths and encoded separators even when the URL is same-origin.
const APP_PATH = /^\/(?:assistant|history|ide|library|organizations|playbooks|projects|settings|skills|tabular-reviews|workflows)(?:\/[A-Za-z0-9_-]+)*\/?$/;

const AUTH_REDIRECT_PATHS = new Set([
    "/login",
    "/reset-password",
    "/onboarding/profile",
    "/onboarding/practice",
    "/onboarding/invitations",
    "/onboarding/plan",
]);

function internalAuthDestination(candidate: string | null | undefined): URL | null {
    if (!candidate?.startsWith("/") || candidate.startsWith("//")) return null;
    if (candidate.includes("\\") || /[\u0000-\u001f\u007f]/.test(candidate)) {
        return null;
    }

    const base = new URL("https://auth.mike.local");
    const resolved = new URL(candidate, base);
    // Dot segments can normalize an internal path into a network-path
    // reference when the pathname is passed back to the router.
    if (resolved.origin !== base.origin || resolved.pathname.startsWith("//")) {
        return null;
    }
    return resolved;
}

export function safeAuthNext(
    candidate: string | null | undefined,
    fallback = "/assistant",
): string {
    const resolved = internalAuthDestination(candidate);
    if (!resolved || (!AUTH_REDIRECT_PATHS.has(resolved.pathname) && !APP_PATH.test(resolved.pathname))) {
        return fallback;
    }
    return `${resolved.pathname}${resolved.search}`;
}

/** Read at sign-in time, so the cached login page stays independent of the URL. */
export function loginNext(fallback = "/onboarding/profile"): string {
    const { pathname, search } = window.location;
    if (pathname !== "/login" && pathname !== "/login/sso") return fallback;
    const next = safeAuthNext(new URLSearchParams(search).get("next"), "");
    // Callback-only destinations such as /login would loop here.
    return APP_PATH.test(next.split("?")[0]) ? next : fallback;
}

// MFA can interrupt any page, including a deep link to a project or chat.
export function safeMfaNext(candidate: string | null): string {
    const resolved = internalAuthDestination(candidate);
    if (!resolved || resolved.pathname.startsWith("/verify-mfa")) return "/assistant";
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
}

export function authErrorDescription(
    search: string,
    hash: string,
): string | null {
    const query = new URLSearchParams(search);
    const fragment = new URLSearchParams(hash.replace(/^#/, ""));
    const code = query.get("error_code") || fragment.get("error_code");
    if (code && Object.hasOwn(AUTH_ERROR_MESSAGES, code)) {
        return AUTH_ERROR_MESSAGES[code as AuthErrorCode];
    }
    const error = (
        query.get("error_description") ||
        query.get("error") ||
        fragment.get("error_description") ||
        fragment.get("error") ||
        code
    );
    if (!error) return null;
    if (/expired|invalid/i.test(error) && /\b(?:link|confirmation|otp)\b/i.test(error)) {
        return "This confirmation link is invalid or has expired.";
    }
    if (/access.denied|cancel/i.test(error)) {
        return "Authentication was cancelled or denied.";
    }
    return "Authentication could not be completed. Please try again.";
}
