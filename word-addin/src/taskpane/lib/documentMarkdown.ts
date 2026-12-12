// Structure-annotated markdown rendering of the active Word document.
//
// The add-in sends the document to Mike as `document_context`. A flat
// `body.text` loses everything Word knows about structure — headings, list
// nesting, tables — so the model reads a contract's clause hierarchy as an
// undifferentiated wall of text and a table as run-together cells.
//
// This renderer adds structure WITHOUT changing the text itself, because two
// downstream contracts depend on the model quoting document text verbatim:
// edit blocks (deleted_text is located with Word's search API) and citations
// (clicked quotes are located the same way). Every rule here is therefore
// additive-only:
//   - heading paragraphs gain a leading "# " marker (never inline emphasis —
//     `**bold**` would teach the model to quote characters that exist
//     nowhere in the document);
//   - list items gain their list marker and indentation;
//   - tables are rendered as pipe tables from their cell values.
// The paragraph/cell text between the markers stays byte-identical to what
// Word.search can find, and stripStructuralMarkers() undoes exactly these
// markers when a model quotes one anyway.

export type DocumentBlock =
  | {
      kind: "paragraph";
      text: string;
      /** Word.Style built-in name, e.g. "Heading1", "Title", "Normal". */
      styleBuiltIn?: string;
      /** The list label Word renders, e.g. "1." or "•". */
      listString?: string;
      /** 0-based list nesting level. */
      listLevel?: number;
    }
  | { kind: "table"; values: string[][] };

const HEADING_LEVEL_BY_STYLE: Record<string, number> = {
  Title: 1,
  Heading1: 1,
  Heading2: 2,
  Heading3: 3,
  Heading4: 4,
  Heading5: 5,
  Heading6: 6,
};

/** Word reports paragraph/cell text with host-dependent trailing breaks. */
function stripTrailingBreaks(text: string): string {
  return text.replace(/[\r\n\v]+$/g, "");
}

/** Preserve Word's numbering, including nested and named legal clauses. */
export function listMarker(listString: string): string {
  const label = listString.trim();
  return /[\p{L}\p{N}]/u.test(label) ? label : "-";
}

function renderTable(values: string[][]): string[] {
  const rows = values.map(
    (cells) =>
      `| ${cells
        .map((cell) =>
          // Newlines inside a cell would break the row line. Multi-line cell
          // passages are unsearchable for edits anyway (Word.search rejects
          // paragraph breaks), so flattening loses nothing locatable.
          stripTrailingBreaks(cell).replace(/[\r\n\v]+/g, " "),
        )
        .join(" | ")} |`,
  );
  const [headerRow, ...bodyRows] = rows;
  if (headerRow === undefined) return [];
  const columns = values[0]?.length ?? 1;
  const separator = `|${Array.from({ length: columns }, () => " --- ").join("|")}|`;
  return [headerRow, separator, ...bodyRows];
}

export function renderDocumentMarkdown(blocks: DocumentBlock[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    if (block.kind === "table") {
      // Pipe tables need blank-line separation to parse as tables.
      if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
      lines.push(...renderTable(block.values));
      lines.push("");
      continue;
    }
    const text = stripTrailingBreaks(block.text);
    const headingLevel = block.styleBuiltIn
      ? HEADING_LEVEL_BY_STYLE[block.styleBuiltIn]
      : undefined;
    if (headingLevel !== undefined && block.listString === undefined && text.trim()) {
      lines.push(`${"#".repeat(headingLevel)} ${text}`);
      continue;
    }
    if (block.listString !== undefined) {
      const indent = "  ".repeat(Math.max(0, block.listLevel ?? 0));
      lines.push(`${indent}${listMarker(block.listString)} ${text}`);
      continue;
    }
    lines.push(text);
  }
  return lines.join("\n");
}

// Only retry recognisable structural labels. In particular, "Mr." and
// other abbreviations are document text, not alphabetic list numbers.
const STRUCTURAL_MARKER = /^\s*(?:#{1,6}|[-*•]|(?:Article|Section)\s+\d+(?:\.\d+)*\.?|\d+(?:\.\d+)+(?:\.|\([a-z0-9]+\))?|(?:\d+|[a-z]|[ivxlcdm]+)[.)]|\((?:\d+|[a-z]|[ivxlcdm]+)\)) /i;

/** A quoted list label must agree with Word's automatic numbering. */
export function quotedListMarker(quoted: string): string | null {
  const marker = STRUCTURAL_MARKER.exec(quoted)?.[0].trim();
  return marker && !marker.startsWith("#") ? listMarker(marker) : null;
}

export function stripStructuralMarkers(quoted: string): string | null {
  const cell = /^\s*\|([^|]*)\|\s*$/.exec(quoted)?.[1];
  if (cell !== undefined) return cell.trim();
  const marker = STRUCTURAL_MARKER.exec(quoted)?.[0];
  return marker ? quoted.slice(marker.length) : null;
}

/** Only remove the same marker the failed search proved to be synthetic. */
export function stripMatchingMarker(original: string, replacement: string): string {
  const marker = STRUCTURAL_MARKER.exec(original)?.[0]?.trimStart();
  if (!marker || !replacement.trimStart().startsWith(marker)) return replacement;
  return replacement.trimStart().slice(marker.length) || replacement;
}
