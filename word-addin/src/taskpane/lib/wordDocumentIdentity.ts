/// <reference types="office-js" />
import { useEffect, useState } from "react";
import { createSecureUuid } from "./secureUuid";
import { clearWordEditAnchorRegistry } from "./wordEditAnchors";
import { reportFault } from "./notify";

const WORD_DOCUMENT_ID_SETTING = "mike.word.documentId.v1";
const WORD_DOCUMENT_URL_SETTING = "mike.word.documentUrl.v1";

function saveSettings(settings: Office.Settings): Promise<void> {
  return new Promise((resolve, reject) => {
    settings.saveAsync((result) => {
      if (result.status === Office.AsyncResultStatus.Succeeded) resolve();
      else reject(new Error(result.error?.message || "Could not save the document ID."));
    });
  });
}

/**
 * Comparison key for document URLs. Trim, drop trailing slashes, and compare
 * case-insensitively so trivial host/path casing differences never produce a
 * false "copy" verdict. Deliberately NOT full SharePoint canonicalization —
 * a missed copy is recoverable, an orphaned chat history is not.
 */
function normalizeDocumentUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "";
  return rawUrl.trim().replace(/\/+$/, "").toLowerCase();
}

function readCurrentDocumentUrl(): string {
  try {
    return normalizeDocumentUrl(Office.context.document.url);
  } catch {
    // Some hosts throw instead of returning "" for unsaved documents; treat
    // that the same as "no URL available" and keep the stored identity.
    return "";
  }
}

export function readCurrentDocumentName(): string {
  try {
    const rawUrl = Office.context.document.url;
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return "Word document";
    const withoutQuery = rawUrl.trim().split(/[?#]/, 1)[0] ?? "";
    const segment = withoutQuery.split(/[\\/]/).filter(Boolean).at(-1);
    return segment ? decodeURIComponent(segment) : "Word document";
  } catch {
    return "Word document";
  }
}

// Settings travel with the file. A changed URL alone cannot distinguish
// moving the original from making a copy, so wait before mutating settings.
type LocationChange = "moved" | "copy";

async function getOrCreateWordDocumentId(change?: LocationChange): Promise<string | null> {
  const settings = Office.context.document.settings;
  const currentUrl = readCurrentDocumentUrl();
  const existing = settings.get(WORD_DOCUMENT_ID_SETTING);
  const storedUrl = normalizeDocumentUrl(settings.get(WORD_DOCUMENT_URL_SETTING));

  if (typeof existing === "string" && existing.trim()) {
    const differentUrl = storedUrl && currentUrl && storedUrl !== currentUrl;
    if (differentUrl && !change) return null;
    if (!differentUrl || change === "moved") {
      if (currentUrl && currentUrl !== storedUrl) {
        settings.set(WORD_DOCUMENT_URL_SETTING, currentUrl);
        await saveSettings(settings);
      }
      return existing;
    }
    clearWordEditAnchorRegistry(settings);
  }

  const documentId = createSecureUuid();
  settings.set(WORD_DOCUMENT_ID_SETTING, documentId);
  if (currentUrl !== "") settings.set(WORD_DOCUMENT_URL_SETTING, currentUrl);
  await saveSettings(settings);
  return documentId;
}

export function useWordDocumentIdentity(): {
  documentId: string | null;
  loading: boolean;
  error: string | null;
  identify: (change: LocationChange) => void;
} {
  const [change, setChange] = useState<LocationChange>();
  const [documentId, setDocumentId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getOrCreateWordDocumentId(change)
      .then((id) => {
        if (!cancelled) setDocumentId(id);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setError(
            reportFault(reason, {
              fallback: "Could not identify this Word document.",
              operation: "word.document_read",
            }).message
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [change]);

  const identify = (choice: LocationChange) => {
    setLoading(true);
    setChange(choice);
  };
  return { documentId, loading, error, identify };
}
