type SkillPromptRevision = { prompt_revision?: string };
type SkillPromptUpdate = { skill_md: string; expected_prompt_revision?: string };

type Draft = {
    markdown: string;
    failed: boolean;
    conflict?: true;
};

type PendingSave = {
    latest: Draft;
    revision?: string;
    writing: boolean;
    timer?: ReturnType<typeof setTimeout>;
};

type SavedPrompt = SkillPromptRevision & { skill_md: string };
type Listener = {
    saved: (id: string, prompt: SavedPrompt) => void;
    /** Return true if the editor displays the failure inline. */
    failed: (id: string, error: unknown, conflict: boolean) => boolean;
};

/**
 * One queue per signed-in workspace, above route/section changes. A prompt
 * PATCH replaces the entire prompt. Serialize writes per skill and base
 * each on the revision actually read or acknowledged, never on a later GET
 * which could contain another editor's work.
 */
export function createSkillPromptAutosave(callbacks: {
    write: (id: string, update: SkillPromptUpdate) => Promise<SkillPromptRevision>;
    failed: (id: string, error: unknown, retry?: () => void) => void;
}) {
    const pending = new Map<string, PendingSave>();
    const listeners = new Set<Listener>();
    const reads = new Set<Map<string, SavedPrompt>>();
    let active = true;

    async function write(id: string, entry: PendingSave): Promise<void> {
        if (!active || pending.get(id) !== entry) return;
        if (entry.writing || entry.timer !== undefined || entry.latest.conflict) return;
        const draft = entry.latest;
        entry.writing = true;
        draft.failed = false;
        try {
            const update: SkillPromptUpdate = { skill_md: draft.markdown };
            if (entry.revision !== undefined) update.expected_prompt_revision = entry.revision;
            const result = await callbacks.write(id, update);
            // An intermediate success advances the next queued edit's base,
            // even when newer typing means the UI must not say Saved yet.
            entry.revision = result?.prompt_revision ?? entry.revision;
        } catch (error) {
            if (!active || pending.get(id) !== entry) return;
            const conflict = !!error && typeof error === "object" &&
                "status" in error && error.status === 409;
            if (conflict || draft === entry.latest) {
                entry.latest.failed = true;
                if (conflict) {
                    clearTimeout(entry.timer);
                    entry.timer = undefined;
                    entry.latest.conflict = true;
                }
                let handled = false;
                for (const listener of listeners) {
                    if (listener.failed(id, error, conflict)) handled = true;
                }
                if (active && !handled) {
                    const retry = () => {
                        // A toast can outlive both its editor and its draft.
                        if (active && pending.get(id) === entry) flush(id);
                    };
                    callbacks.failed(id, error, conflict ? undefined : retry);
                }
            }
            return;
        } finally {
            entry.writing = false;
            if (draft !== entry.latest) void write(id, entry);
        }
        if (!active || pending.get(id) !== entry || draft !== entry.latest) return;
        pending.delete(id);
        const prompt = { skill_md: draft.markdown, prompt_revision: entry.revision };
        for (const read of reads) read.set(id, prompt);
        for (const listener of listeners) listener.saved(id, prompt);
    }

    function flush(id: string) {
        const entry = pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.timer = undefined;
        void write(id, entry);
    }

    function edit(id: string, markdown: string, revision?: string) {
        if (!active) return;
        const latest = { markdown, failed: false };
        const entry = pending.get(id);
        if (entry?.latest.conflict) {
            entry.latest.markdown = markdown;
            return;
        }
        const next: PendingSave = entry ?? { latest, revision, writing: false };
        clearTimeout(next.timer);
        next.latest = latest;
        next.timer = setTimeout(() => flush(id), 800);
        pending.set(id, next);
    }

    return {
        edit,
        flush,
        draft: (id: string): Readonly<Draft> | undefined => pending.get(id)?.latest,
        discardConflict(id: string) {
            if (pending.get(id)?.latest.conflict) pending.delete(id);
        },
        subscribe(listener: Listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        /** Scope timers, retries and follow-up PATCHes to the original account and workspace. */
        activate() {
            active = true;
            return () => {
                active = false;
                for (const entry of pending.values()) clearTimeout(entry.timer);
                pending.clear();
                reads.clear();
            };
        },
        /** Overlay acknowledgments only for the lifetime of a list or detail GET. */
        beginRead() {
            const updates = new Map<string, SavedPrompt>();
            reads.add(updates);
            return {
                reconcile<T extends { id: string }>(row: T): T {
                    const prompt = updates.get(row.id);
                    return prompt ? { ...row, ...prompt } : row;
                },
                done() { reads.delete(updates); },
            };
        },
    };
}

export type SkillPromptAutosave = ReturnType<typeof createSkillPromptAutosave>;
