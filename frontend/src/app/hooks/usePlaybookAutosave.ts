"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  updatePlaybook,
  type Playbook,
  type PlaybookContent,
} from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";

type Change = {
  id: string;
  content: PlaybookContent;
  access: Pick<Playbook, "visibility"> & { expectedUpdatedAt: string };
};

/** Serialize writes so a slow response cannot overwrite more recent typing. */
export function usePlaybookAutosave(onSaved: (playbook: Playbook) => void) {
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">(
    "idle",
  );
  // The workspace survives navigation between playbooks. Coalesce typing
  // within one playbook without discarding another playbook's trailing edit.
  const pending = useRef(new Map<string, Change>());
  const running = useRef<Promise<boolean> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedCallback = useRef(onSaved);
  useEffect(() => {
    savedCallback.current = onSaved;
  }, [onSaved]);

  // Match the skill editor: acknowledge a completed save briefly. Cleanup
  // prevents that acknowledgement from hiding a later save or failure.
  useEffect(() => {
    if (status !== "saved") return;
    const timeout = setTimeout(() => setStatus("idle"), 2000);
    return () => clearTimeout(timeout);
  }, [status]);

  const flush = useCallback(function flush(): Promise<boolean> {
    if (timer.current) clearTimeout(timer.current);
    if (running.current) return running.current;
    if (!pending.current.size) return Promise.resolve(true);
    setStatus("saving");
    running.current = (async () => {
      try {
        while (pending.current.size) {
          const change = pending.current.values().next().value!;
          const saved = await updatePlaybook(
            change.id,
            change.content,
            change.access,
          );
          const next = pending.current.get(change.id);
          if (next === change) {
            pending.current.delete(change.id);
            savedCallback.current(saved);
          } else if (next && next.access.expectedUpdatedAt === change.access.expectedUpdatedAt) {
            // Typing during this save is based on our own successful write.
            pending.current.set(change.id, {
              ...next,
              access: { ...next.access, expectedUpdatedAt: saved.updatedAt },
            });
          }
        }
        setStatus("saved");
        return true;
      } catch (error) {
        setStatus("error");
        notifyError(error, {
          action: "save your playbook",
          dedupeKey: `playbook-autosave:${pending.current.keys().next().value}`,
          onRetry: error instanceof Error && "status" in error && error.status === 409
            ? undefined : () => { void flush(); },
        });
        return false;
      } finally {
        running.current = null;
      }
    })();
    return running.current;
  }, []);

  const schedule = useCallback(
    (change: Change) => {
      // The editor sees a new version only after the final pending save.
      // Keep intervening writes on the latest version we acknowledged.
      const prior = pending.current.get(change.id);
      pending.current.set(change.id, prior ? {
        ...change,
        access: { ...change.access, expectedUpdatedAt: prior.access.expectedUpdatedAt },
      } : change);
      setStatus("saving");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void flush();
      }, 800);
    },
    [flush],
  );

  /**
   * Drop a playbook's unsaved change, for when its content is replaced from
   * elsewhere (a finished import). Ignore an in-flight save's response,
   * since the editor now shows the imported version.
   */
  const cancel = useCallback((id: string) => {
    if (!pending.current.delete(id) || pending.current.size) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!running.current) setStatus("idle");
  }, []);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!pending.current.size) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      // Internal navigation must not discard the trailing debounce.
      void flush();
    };
  }, [flush]);

  return {
    status,
    schedule,
    flush,
    cancel,
    resetStatus: () => setStatus("idle"),
  };
}
