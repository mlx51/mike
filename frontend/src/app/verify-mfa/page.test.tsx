import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import VerifyMfaPage from "./page";
import { MfaLoginGate } from "@/app/components/shared/MfaLoginGate";

const {
    authState,
    router,
    searchParams,
    challengeAndVerifyMfa,
    listMfaFactors,
    needsMfaVerification,
    replace,
    signOut,
} = vi.hoisted(() => ({
    authState: {
        user: { id: "user-1" },
        authLoading: false,
        pathname: "/verify-mfa",
    },
    router: { replace: undefined as unknown as ReturnType<typeof vi.fn> },
    searchParams: new URLSearchParams(),
    challengeAndVerifyMfa: vi.fn(),
    listMfaFactors: vi.fn(),
    needsMfaVerification: vi.fn(),
    replace: vi.fn(),
    signOut: vi.fn(),
}));

router.replace = replace;

vi.mock("next/navigation", () => ({
    usePathname: () => authState.pathname,
    useRouter: () => router,
    useSearchParams: () => searchParams,
}));

vi.mock("@/app/lib/authApi", () => ({
    challengeAndVerifyMfa,
    listMfaFactors,
}));

// Stable identities: a fresh router or user object on each render would
// re-run the page's load effect and wipe the typed code between keystrokes.
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ ...authState, signOut }),
}));

vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    needsMfaVerification,
    VerificationCodeInput: ({
        value,
        onChange,
    }: {
        value: string;
        onChange: (next: string) => void;
    }) => (
        <input
            aria-label="Code"
            value={value}
            onChange={(event) => onChange(event.target.value)}
        />
    ),
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ loading: false, profile: { mfaOnLogin: true } }),
}));

vi.mock("@/app/components/shared/FullScreenLoader", () => ({ FullScreenLoader: () => null }));

vi.mock("@/app/components/site-logo", () => ({
    SiteLogo: () => <div>Mike</div>,
}));

async function enterCode() {
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    return user;
}

describe("VerifyMfaPage", () => {
    beforeEach(() => {
        authState.pathname = "/verify-mfa";
        challengeAndVerifyMfa.mockReset();
        listMfaFactors.mockReset();
        needsMfaVerification.mockReset();
        replace.mockReset();
        searchParams.delete("next");
        signOut.mockReset();
        needsMfaVerification.mockResolvedValue(true);
        listMfaFactors.mockResolvedValue({
            all: [],
            totp: [{ id: "factor-1", factor_type: "totp" }],
        });
    });

    it.for(["after a failed assurance check", "when session storage is full"])(
        "returns to the project without a verification loop %s",
        async (scenario, { onTestFinished }) => {
            if (scenario === "after a failed assurance check") {
                needsMfaVerification.mockRejectedValueOnce(new TypeError("offline")).mockResolvedValue(false);
            } else {
                const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
                    throw new DOMException("full", "QuotaExceededError");
                });
                onTestFinished(() => { storage.mockRestore(); });
                challengeAndVerifyMfa.mockImplementation(async () => {
                    needsMfaVerification.mockResolvedValue(false);
                });
            }
            authState.pathname = "/projects/123";
            const project = <MfaLoginGate>Project content</MfaLoginGate>;
            const { rerender } = render(project);
            await waitFor(() => expect(replace).toHaveBeenCalledWith("/verify-mfa?next=%2Fprojects%2F123"));
            authState.pathname = "/verify-mfa";
            searchParams.set("next", "/projects/123");
            rerender(<MfaLoginGate><VerifyMfaPage /></MfaLoginGate>);
            if (scenario === "when session storage is full") await enterCode();
            await waitFor(() => expect(replace).toHaveBeenLastCalledWith("/projects/123"));
            authState.pathname = "/projects/123";
            searchParams.delete("next");
            rerender(project);
            expect(replace).toHaveBeenLastCalledWith("/projects/123");
            expect(await screen.findByText("Project content")).toBeVisible();
            expect(replace).toHaveBeenCalledTimes(2);
        },
    );

    it("rejects a backslash redirect when verification is already satisfied", async () => {
        needsMfaVerification.mockResolvedValue(false);
        searchParams.set("next", "/\\evil.example/login");
        render(<VerifyMfaPage />);

        await waitFor(() => expect(replace).toHaveBeenCalledWith("/assistant"));
    });

    it("names the reason a code was refused", async () => {
        challengeAndVerifyMfa.mockRejectedValue(
            Object.assign(new Error("Invalid TOTP code entered"), {
                status: 422,
                code: "mfa_verification_failed",
            }),
        );
        render(<VerifyMfaPage />);

        await enterCode();

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "That code is incorrect. Enter the current six-digit code from your authenticator app.",
        );
    });

    it("separates a dropped connection from a wrong code", async () => {
        challengeAndVerifyMfa.mockRejectedValue(new TypeError("Failed to fetch"));
        render(<VerifyMfaPage />);

        await enterCode();

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Mike couldn't reach the server. Check your connection and try again.",
        );
    });

    it("explains why the authenticator list could not load", async () => {
        listMfaFactors.mockRejectedValue(
            Object.assign(new Error("boom"), { status: 500 }),
        );
        render(<VerifyMfaPage />);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Something went wrong on our side. Try again.",
        );
        expect(
            screen.getByRole("link", { name: "Contact support" }),
        ).toHaveAttribute("href", expect.stringContaining("support@mikeoss.com"));
    });
});
