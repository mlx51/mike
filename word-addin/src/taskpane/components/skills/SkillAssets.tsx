import React, { useCallback, useEffect, useRef, useState } from "react";
import { TextButtonUI } from "@mike/ui";
import { collectUploadOutcomes } from "@mike/client";
import type { Document } from "../../types";
import {
  deleteSkillAsset,
  getSkillAssetUrl,
  listSkillAssets,
  uploadSkillAssets,
  uploadSkillAssetVersion,
} from "../../api/mikeApi";
import { reportFault } from "../../lib/notify";
import { openExternalUrl } from "../../lib/openExternalUrl";

export function SkillAssets({
  skillId,
  readOnly,
}: {
  skillId: string;
  readOnly: boolean;
}): React.ReactElement {
  const [files, setFiles] = useState<Document[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const versionUploadRef = useRef<HTMLInputElement>(null);
  const versionUploadTarget = useRef<Document | null>(null);

  const [listError, setListError] = useState<string | null>(null);
  const request = useRef(0);
  const reload = useCallback(async (afterWrite = false): Promise<void> => {
    const current = ++request.current;
    try {
      const rows = await listSkillAssets(skillId);
      if (request.current !== current) return;
      setFiles(rows);
      setListError(null);
    } catch (reason) {
      if (request.current !== current) return;
      const fallback = afterWrite
        ? "Your change was saved, but Mike couldn't reload the files."
        : "Mike couldn't load this skill's files.";
      reportFault(reason, { fallback, operation: "skills.run" });
      setListError(fallback);
    }
  }, [skillId]);

  useEffect(() => {
    void reload();
    return () => {
      request.current++;
    };
  }, [reload]);

  // A failed read must never invite the user to repeat a successful write.
  const refreshAfterWrite = async () => {
    setError(null);
    await reload(true);
  };

  const upload = async (file: File): Promise<void> => {
    setBusy(true);
    try {
      const { failureMessage } = await collectUploadOutcomes(
        uploadSkillAssets(skillId, [file]),
      );
      if (failureMessage) setError(failureMessage);
      else await refreshAfterWrite();
    } catch (reason) {
      setError(
        reportFault(reason, {
          fallback: "Mike couldn't upload that file. Try again.",
          operation: "skills.run",
        }).message,
      );
    } finally {
      setBusy(false);
    }
  };

  const uploadVersion = async (file: File): Promise<void> => {
    if (!versionUploadTarget.current) return;
    setBusy(true);
    try {
      await uploadSkillAssetVersion(versionUploadTarget.current.id, file);
      await refreshAfterWrite();
    } catch (reason) {
      setError(
        reportFault(reason, {
          fallback: "Mike couldn't upload the new version. Try again.",
          operation: "skills.run",
        }).message,
      );
    } finally {
      versionUploadTarget.current = null;
      setBusy(false);
    }
  };

  return (
    <section className="mt-2 shrink-0 rounded-xl border border-white/70 bg-white/55 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="font-medium text-gray-700">Assets</p>
          <p className="mt-0.5 text-[11px] text-gray-400">
            Available when this skill runs.
          </p>
        </div>
        {!readOnly && (
          <button
            type="button"
            disabled={busy}
            onClick={() => uploadRef.current?.click()}
            className="rounded-full border border-gray-200 bg-white px-2.5 py-1 text-[11px] text-gray-600 disabled:opacity-50"
          >
            Add file
          </button>
        )}
      </div>
      <input
        ref={uploadRef}
        type="file"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      {error && <p className="mt-2 text-[11px] text-red-500">{error}</p>}
      <input
        ref={versionUploadRef}
        type="file"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void uploadVersion(file);
        }}
      />
      {listError ? (
        <div role="alert" className="mt-2 text-[11px] text-red-500">
          {listError}{" "}
          <TextButtonUI onClick={() => void reload()}>Retry</TextButtonUI>
        </div>
      ) : files.length === 0 ? (
        <p className="mt-2 text-[11px] text-gray-400">No assets.</p>
      ) : (
        <div className="mt-2 max-h-24 space-y-1 overflow-y-auto">
          {files.map((file) => (
            <div
              key={file.id}
              className="flex items-center gap-2 rounded-md bg-white/55 px-2 py-1.5"
            >
              <span className="min-w-0 flex-1 truncate text-gray-600">
                {file.filename}
              </span>
              <button
                type="button"
                onClick={() =>
                  void getSkillAssetUrl(file.id)
                    .then(({ url }) => openExternalUrl(url))
                    .catch((reason: unknown) =>
                      setError(
                        reportFault(reason, {
                          fallback: "Mike couldn't open that file. Try again.",
                          operation: "skills.run",
                        }).message,
                      ),
                    )
                }
                className="text-[10px] text-gray-500"
              >
                Download
              </button>
              {!readOnly && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      versionUploadTarget.current = file;
                      versionUploadRef.current?.click();
                    }}
                    className="text-[10px] text-gray-500"
                  >
                    Upload new version
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void deleteSkillAsset(skillId, file.id)
                        .then(refreshAfterWrite)
                        .catch((reason: unknown) =>
                          setError(
                            reportFault(reason, {
                              fallback:
                                "Mike couldn't delete that file. Try again.",
                              operation: "skills.run",
                            }).message,
                          ),
                        )
                    }
                    className="text-[10px] text-red-500"
                  >
                    Delete
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
