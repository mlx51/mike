import { TextButtonUI, SkillPromptConflictUI } from "@mike/ui";
import { createSkillPromptAutosave, type SkillPromptAutosave } from "@mike/client";
import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { Skill } from "../../types";
import { Spinner } from "../../../shared/ui/spinner";
import {
  listSkills,
  updateSkill,
} from "../../api/mikeApi";
import { SkillList } from "./SkillList";
import { PageTitle } from "../primitives/PageTitle";
import { SkillAssets } from "./SkillAssets";
import { reportFault, notifyError } from "../../lib/notify";
import { useAddinWorkspace } from "../../lib/addinWorkspace";

const SkillPromptEditor = lazy(() =>
  import("./SkillPromptEditor").then((module) => ({
    default: module.SkillPromptEditor,
  }))
);

/** Hide a redundant title in the pane, preserving its exact Markdown on save. */
function editorContent(skill: Skill, markdown = skill.skill_md ?? "") {
  const heading = /^\s*(?:#[ \t]+([^\r\n]+)|([^\r\n]+)\r?\n={3,}[ \t]*)(?:\r?\n|$)(?:[ \t]*\r?\n)*/.exec(markdown);
  const title = heading?.[1] ?? heading?.[2];
  const prefix = heading && title?.trim() === skill.metadata.title.trim()
    ? heading[0]
    : "";
  return { prefix, body: markdown.slice(prefix.length) };
}

export function createAddinPromptSession() {
  return createSkillPromptAutosave({
    write: (id, update) => updateSkill(id, update),
    failed: (id, error, retry) => {
      notifyError(error, {
        action: "save skill instructions",
        operation: "skills.run",
        dedupeKey: `skill-autosave:${id}`,
        onRetry: retry,
      });
    },
  });
}

interface SkillPickerProps {
  session?: SkillPromptAutosave;
  selectedSkill: Skill | null;
  onSelectedSkillChange: (skill: Skill | null) => void;
}

export function SkillPicker({
  session,
  selectedSkill,
  onSelectedSkillChange,
}: SkillPickerProps): React.ReactElement {
  const { workspaceId } = useAddinWorkspace();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [fetchLoading, setFetchLoading] = useState(true);
  // The failure itself is reported by the toast below, which carries Retry.
  const [fetchFailed, setFetchFailed] = useState(false);
  // Bumped by the "Retry" on the failure toast; the list has no button of
  // its own to hang a retry on.
  const [fetchAttempt, setFetchAttempt] = useState(0);
  const [search, setSearch] = useState("");
  const [promptMd, setPromptMd] = useState("");
  const [saveStatus, setSaveStatus] = useState<
    "idle" | "saving" | "saved"
  >("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const statusResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const prefixRef = useRef("");
  const promptRevision = useRef<string | undefined>(undefined);
  const [promptConflict, setPromptConflict] = useState(false);
  const [autosave] = useState(() => session ?? createAddinPromptSession());

  useEffect(() => autosave.subscribe({
    saved: (id, prompt) => {
      // Preserve any edits to metadata which landed during the PATCH.
      setSkills((rows) => rows.map((row) =>
        row.id === id ? { ...row, ...prompt } : row,
      ));
      if (selectedIdRef.current !== id) return;
      promptRevision.current = prompt.prompt_revision;
      setSaveError(null);
      setSaveStatus("saved");
      statusResetTimerRef.current = setTimeout(() => {
        statusResetTimerRef.current = null;
        setSaveStatus("idle");
      }, 2000);
    },
    failed: (id, reason, conflict) => {
      if (selectedIdRef.current !== id) return false;
      setSaveStatus("idle");
      if (conflict) {
        setPromptConflict(true);
      } else {
        setSaveError(reportFault(reason, {
          fallback: "Mike couldn't save these instructions. Try again.",
          operation: "skills.run",
        }).message);
      }
      return true;
    },
  }), [autosave]);

  useEffect(() => {
    let cancelled = false;
    const read = autosave.beginRead();
    listSkills("assistant", workspaceId)
      .then((all) => {
        const data = (all ?? []).map(read.reconcile).filter(
          (skill) =>
            skill.metadata.type === "assistant" &&
            (skill.skill_md ?? "").trim()
        );
        if (!cancelled) setSkills(data);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setFetchFailed(true);
        notifyError(reason, {
          action: "load your skills",
          dedupeKey: "skill-list",
          page: "Skills",
          operation: "skills.run",
          onRetry: () => {
            setFetchLoading(true);
            setFetchFailed(false);
            setFetchAttempt((count) => count + 1);
          },
        });
      })
      .finally(() => {
        read.done();
        if (!cancelled) setFetchLoading(false);
      });
    return () => {
      cancelled = true;
      read.done();
    };
  }, [fetchAttempt, workspaceId]);

  useEffect(() => {
    if (!selectedSkill) return;
    setSkills((current) => {
      const exists = current.some(
        (skill) => skill.id === selectedSkill.id
      );
      if (!exists) return [selectedSkill, ...current];
      return current.map((skill) =>
        skill.id === selectedSkill.id
          ? {
              ...selectedSkill,
              skill_md: skill.skill_md,
              prompt_revision: skill.prompt_revision,
            }
          : skill
      );
    });
  }, [selectedSkill]);

  useEffect(() => {
    const id = selectedSkill?.id;
    selectedIdRef.current = id ?? null;
    const draft = id ? autosave.draft(id) : undefined;
    const content = selectedSkill ? editorContent(selectedSkill, draft?.markdown) : null;
    prefixRef.current = content?.prefix ?? "";
    promptRevision.current = selectedSkill?.prompt_revision;
    setPromptConflict(!!draft?.conflict);
    setPromptMd(content?.body ?? "");
    setSaveStatus(draft && !draft.failed ? "saving" : "idle");
    setSaveError(draft?.failed && !draft.conflict ? "Mike couldn't save these instructions. Try again." : null);
    return () => {
      selectedIdRef.current = null;
      if (id && !autosave.draft(id)?.failed) autosave.flush(id);
      if (statusResetTimerRef.current) {
        clearTimeout(statusResetTimerRef.current);
        statusResetTimerRef.current = null;
      }
    };
  }, [selectedSkill?.id, autosave]);

  const readOnly =
    !!selectedSkill &&
    (selectedSkill.is_system || selectedSkill.allow_edit === false);

  const handlePromptChange = (next: string): void => {
    if (!selectedSkill || readOnly) return;
    setPromptMd(next);
    if (!promptConflict) setSaveStatus("saving");
    setSaveError(null);
    if (statusResetTimerRef.current) {
      clearTimeout(statusResetTimerRef.current);
      statusResetTimerRef.current = null;
    }
    const prefix = prefixRef.current;
    const separator = prefix && !prefix.endsWith("\n") && next ? "\n\n" : "";
    autosave.edit(selectedSkill.id, prefix + separator + next, promptRevision.current);
  };

  const openSkill = (skill: Skill): void => {
    // Populate the prompt before mounting the already-loaded editor. Waiting
    // for the selected-skill effect leaves one render where a revisited
    // skill can initialize Tiptap with an empty document.
    setPromptMd(editorContent(skill, autosave.draft(skill.id)?.markdown).body);
    onSelectedSkillChange(skill);
  };

  if (!selectedSkill) {
    return (
      <div
        data-testid="skills-full-screen"
        className="flex h-full min-h-0 flex-col overflow-hidden p-3 @sm:p-4"
      >
        <PageTitle
          data-testid="skills-page-title"
          className="mb-3 px-1"
        >
          Skills
        </PageTitle>
        <SkillList
          skills={skills}
          search={search}
          onSearchChange={setSearch}
          onSelect={openSkill}
          loading={fetchLoading}
          loadFailed={fetchFailed}
          emptyMessage="No skills found."
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden p-3 @sm:p-4">
      <div className="flex min-w-0 shrink-0 items-center gap-3 px-1">
        <PageTitle
          data-testid="skill-detail-title"
          className="min-w-0 flex-1 truncate"
        >
          {selectedSkill.metadata.title}
        </PageTitle>
        <span
          aria-live="polite"
          className={`shrink-0 text-[11px] ${
            saveError ? "text-red-500" : "text-gray-400"
          }`}
        >
          {saveError ??
            (saveStatus === "saving"
              ? "Saving…"
              : saveStatus === "saved"
                ? "Saved"
                : "")}
        </span>
        {saveError && (
          <TextButtonUI
            className="text-xs underline"
            onClick={() => {
              setSaveError(null);
              setSaveStatus("saving");
              autosave.flush(selectedSkill.id);
            }}
          >
            Retry
          </TextButtonUI>
        )}
      </div>

      {promptConflict && (
        <SkillPromptConflictUI
          onDiscard={() => {
            autosave.discardConflict(selectedSkill.id);
            onSelectedSkillChange(null);
            setFetchLoading(true);
            setSkills([]);
            setFetchAttempt((count) => count + 1);
          }}
        />
      )}

      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <section
          data-testid="skill-md-content"
          className="min-h-0 flex-1"
        >
          <div
            data-testid="skill-md-body"
            className="h-full min-h-0 break-words font-sans text-sm leading-relaxed text-gray-700"
          >
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center">
                  <Spinner label="Loading editor…" />
                </div>
              }
            >
              <SkillPromptEditor
                value={promptMd}
                onChange={readOnly ? undefined : handlePromptChange}
                readOnly={readOnly}
              />
            </Suspense>
          </div>
        </section>
        <SkillAssets
          key={selectedSkill.id}
          skillId={selectedSkill.id}
          readOnly={readOnly}
        />
      </div>
    </div>
  );
}
