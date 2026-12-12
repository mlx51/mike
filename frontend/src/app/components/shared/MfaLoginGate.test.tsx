import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MfaLoginGate } from "./MfaLoginGate";
import VerifyMfaPage from "@/app/verify-mfa/page";

vi.mock("@/app/components/site-logo", () => ({ SiteLogo: () => null }));
const params = new URLSearchParams();
const auth = vi.hoisted(() => ({
    pathname: "/assistant",
    user: { id: "alice" } as { id: string } | null,
    replace: vi.fn(),
    needsVerification: vi.fn(async () => true),
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace: auth.replace }),
    usePathname: () => auth.pathname,
    useSearchParams: () => params,
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: auth.user, authLoading: false }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: { mfaOnLogin: true }, loading: false }),
}));
vi.mock("../popups/MfaVerificationPopup", () => ({
    needsMfaVerification: auth.needsVerification,
}));
vi.mock("./FullScreenLoader", () => ({ FullScreenLoader: () => null }));

describe("MfaLoginGate", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        auth.pathname = "/assistant";
        params.delete("next");
        auth.user = { id: "alice" };
    });

    it("checks another user even in the same tab after verification", async () => {
        auth.needsVerification.mockResolvedValueOnce(false);
        const gate = () => <MfaLoginGate>Account</MfaLoginGate>;
        const view = render(gate());
        expect(await screen.findByText("Account")).toBeInTheDocument();
        auth.user = { id: "bob" };
        view.rerender(gate());
        await waitFor(() => expect(auth.replace).toHaveBeenCalledWith("/verify-mfa?next=%2Fassistant"));
        expect(screen.queryByText("Account")).toBeNull();
        expect(auth.needsVerification).toHaveBeenCalledTimes(2);
    });

    it("clears verification on sign-out before the same user returns", async () => {
        auth.needsVerification.mockResolvedValueOnce(false);
        const gate = () => <MfaLoginGate>Account</MfaLoginGate>;
        const view = render(gate());
        expect(await screen.findByText("Account")).toBeInTheDocument();
        auth.user = null;
        view.rerender(gate());
        auth.user = { id: "alice" };
        view.rerender(gate());
        await waitFor(() => expect(auth.replace).toHaveBeenCalled());
    });

    it.each([
        ["/\\other.example/login", "/assistant"],
        ["/projects/123?tab=files#document", "/projects/123?tab=files#document"],
    ])("returns a verified user to a safe destination for %s", async (next, destination) => {
        auth.pathname = "/verify-mfa";
        auth.needsVerification.mockResolvedValueOnce(false);
        params.set("next", next);
        render(<MfaLoginGate><VerifyMfaPage /></MfaLoginGate>);
        await waitFor(() => expect(auth.replace).toHaveBeenCalledWith(destination));
    });
});
