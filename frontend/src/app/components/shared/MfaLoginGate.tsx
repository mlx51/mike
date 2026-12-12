"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { FullScreenLoader } from "@/app/components/shared/FullScreenLoader";
import { needsMfaVerification } from "../popups/MfaVerificationPopup";

export function MfaLoginGate({ children }: { children: ReactNode }) {
    const router = useRouter();
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const { user } = useAuth();
    const userId = user?.id;
    const { profile, loading } = useUserProfile();
    const [check, setCheck] = useState<{ userId: string; required: boolean } | null>(null);
    const required = check?.userId === userId ? check?.required : undefined;
    const protectedPage = profile?.mfaOnLogin && pathname !== "/verify-mfa";

    useEffect(() => {
        // The verification page checks assurance itself. Discard the previous
        // verdict and recheck the session when returning to the app.
        if (!userId || !protectedPage) {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- invalidate the previous session's assurance
            setCheck(null);
            return;
        }
        if (loading) return;

        let cancelled = false;
        async function checkLoginMfa(id: string) {
            // Fail closed. The verification page reports a persistent outage.
            const required = await needsMfaVerification().catch(() => true);
            if (!cancelled) setCheck({ userId: id, required });
        }

        void checkLoginMfa(userId);
        return () => {
            cancelled = true;
        };
    }, [loading, protectedPage, userId]);

    useEffect(() => {
        if (!userId || loading || !protectedPage || !required) return;
        const search = searchParams.toString();
        const next = `${pathname}${search ? `?${search}` : ""}`;
        router.replace(`/verify-mfa?next=${encodeURIComponent(next)}`);
    }, [loading, pathname, protectedPage, required, router, searchParams, userId]);

    if (user && required !== false && (loading || protectedPage)) {
        return <FullScreenLoader />;
    }
    return <>{children}</>;
}
