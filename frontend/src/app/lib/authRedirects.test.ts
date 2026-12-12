import { afterEach, describe, expect, it, vi } from "vitest";
import {
    authErrorDescription,
    safeAuthNext,
    loginNext,
    safeMfaNext,
} from "./authRedirects";

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("safeAuthNext", () => {
    it("keeps a return path to an authenticated app page", () => {
        const chat = "/projects/p1/assistant/chat/c1?tab=files";
        expect(safeAuthNext(chat)).toBe(chat);
    });

    it("allows known internal destinations with query parameters", () => {
        expect(safeAuthNext("/settings?emailChange=processed")).toBe(
            "/settings?emailChange=processed",
        );
        expect(safeAuthNext("/reset-password")).toBe("/reset-password");
        expect(safeAuthNext("/onboarding/profile")).toBe("/onboarding/profile");
        expect(safeAuthNext("/onboarding/invitations")).toBe("/onboarding/invitations");
    });

    it.each([
        "assistant",
        "/projects/..//evil.example",
        "/projects/%2F%2Fevil.example",
        "/api/auth/logout",
        "https://evil.example",
        "//evil.example/path",
        "/unknown",
        "/settings\\evil",
        "/settings\n/assistant",
    ])("rejects unsafe destination %s", (candidate) => {
        expect(safeAuthNext(candidate)).toBe("/assistant");
    });

    it("uses a caller-provided fallback when no destination is supplied", () => {
        expect(safeAuthNext(undefined, "/login")).toBe("/login");
    });
});

describe("loginNext", () => {
    it.each([
        ["/login", "/projects/p1?tab=files", "/projects/p1?tab=files"],
        ["/login", "/skills/s1", "/skills/s1"],
        ["/login", "/workflows/s1", "/workflows/s1"],
        ["/login/sso", "/library", "/library"],
        ["/login", "/login", "/onboarding/profile"],
        ["/login", "https://example.org", "/onboarding/profile"],
        ["/signup", "/library", "/onboarding/profile"],
    ])("validates the return path from %s to %s", (pathname, next, expected) => {
        vi.stubGlobal("location", { pathname, search: new URLSearchParams({ next }).toString() });
        expect(loginNext()).toBe(expected);
    });
});

describe("safeMfaNext", () => {
    it.each([
        null,
        "/\\evil.example/login",
        "//evil.example",
        "/\n/evil.example",
        "/projects/..//evil.example",
        "/verify-mfa?next=/settings",
        "/projects/../verify-mfa",
    ])("rejects external and recursive redirects %s", (candidate) => {
        expect(safeMfaNext(candidate)).toBe("/assistant");
    });

    it("returns to the original deep link after MFA", () => {
        const path = "/projects/123?tab=files#document";
        expect(safeMfaNext(path)).toBe(path);
    });
});

describe("authErrorDescription", () => {
    it("uses provider codes first and does not mislabel SAML errors as spent links", () => {
        expect.soft(authErrorDescription("?error=server_error&error_description=Invalid+SAML+response", ""))
            .toBe("Authentication could not be completed. Please try again.");
        expect.soft(authErrorDescription("?error_code=signup_disabled&error_description=Signups+not+allowed", ""))
            .toBe("New accounts aren't open right now.");
        expect(authErrorDescription("", "#error_code=invalid_credentials")).toBe("The email or password is incorrect.");
    });

    it("reads provider errors from query parameters or implicit-flow hashes", () => {
        expect(
            authErrorDescription("?error_description=Expired+link", ""),
        ).toBe("This confirmation link is invalid or has expired.");
        expect(
            authErrorDescription("", "#error=access_denied"),
        ).toBe("Authentication was cancelled or denied.");
        expect(authErrorDescription("?error=query_error", "")).toBe(
            "Authentication could not be completed. Please try again.",
        );
        expect(
            authErrorDescription("", "#error_description=Invalid+request"),
        ).toBe("Authentication could not be completed. Please try again.");
        expect(authErrorDescription("", "")).toBeNull();
    });
});
