"use client";

import { createContext, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { createSkillPromptAutosave, type SkillPromptAutosave } from "@mike/client";
import { useWorkspaceIdentity } from "@/app/hooks/useWorkspaceIdentity";
import { updateSkill } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";

const Session = createContext<SkillPromptAutosave | null>(null);

function createSession(workspace: string) {
    return createSkillPromptAutosave({
        write: (id, update) => updateSkill(id, update),
        failed: (id, error, retry) => {
            notifyError(error, {
                action: "save your changes",
                operation: "skills.run",
                dedupeKey: `skill-autosave:${workspace}:${id}`,
                onRetry: retry,
            });
        },
    });
}

/** Skill routes can remount before an earlier PATCH completes. */
export function SkillPromptSession({ children }: { children: ReactNode }) {
    const workspace = useWorkspaceIdentity();
    const session = useMemo(() => createSession(workspace), [workspace]);
    useLayoutEffect(() => session.activate(), [session]);
    return <Session.Provider value={session}>{children}</Session.Provider>;
}

export function useSkillPromptSession() {
    const session = useContext(Session);
    // A standalone editor outside the authenticated route layout owns its queue.
    const [local] = useState(() => createSession("standalone"));
    return session ?? local;
}
