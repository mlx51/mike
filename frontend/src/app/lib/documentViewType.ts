export type DocumentViewType = "pdf" | "docx" | "spreadsheet";

type LegacyDocViewType = Extract<DocumentViewType, "pdf" | "docx">;

export interface ResolveDocumentViewTypeOptions {
  filename?: string | null;
  fileType?: string | null;
  /** Legacy .doc files require a PDF rendition because DocxView cannot parse them. */
  legacyDocViewType?: LegacyDocViewType;
  /** Some stored Word documents have a generated PDF preview. */
  preferPdfForWord?: boolean;
}

type DocumentTypeToken =
  "pdf" | "doc" | "docx" | "spreadsheet" | "presentation" | "other";

function documentTypeToken(
  value: string | null | undefined,
): DocumentTypeToken {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized) return "other";

  if (normalized.startsWith("application/")) {
    if (normalized.includes("spreadsheet") || normalized.includes("ms-excel")) return "spreadsheet";
    if (normalized.includes("wordprocessing")) return "docx";
    if (normalized.includes("msword")) return "doc";
    if (normalized.includes("presentation") || normalized.includes("powerpoint")) return "presentation";
    if (normalized.split(";", 1)[0] === "application/pdf") return "pdf";
  }

  const token = normalized;
  if (token === "spreadsheet" || token === "presentation") return token;
  if (token === "xlsx" || token === "xlsm" || token === "xls") {
    return "spreadsheet";
  }
  if (token === "docx" || token === "word") return "docx";
  if (token === "doc") return "doc";
  if (token === "pptx" || token === "ppt") return "presentation";
  if (token === "pdf") return "pdf";
  return "other";
}

/**
 * Resolve the shared viewer used for a document-like asset. Unsupported and
 * presentation formats fall back to PdfView because the backend supplies a
 * PDF rendition for those formats where required.
 */
export function resolveDocumentViewType({
  filename,
  fileType,
  legacyDocViewType = "pdf",
  preferPdfForWord = false,
}: ResolveDocumentViewTypeOptions): DocumentViewType {
  const stored = documentTypeToken(fileType);
  const extension = filename?.split(/[?#]/, 1)[0].match(/\.([^./]+)$/)?.[1];
  const token = stored === "other" ? documentTypeToken(extension) : stored;
  if (token === "spreadsheet") return "spreadsheet";
  if (preferPdfForWord) return "pdf";
  if (token === "doc") return legacyDocViewType;
  return token === "docx" ? "docx" : "pdf";
}
