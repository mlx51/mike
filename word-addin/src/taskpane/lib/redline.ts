/** Parse the current JSON edit protocol from a streamed Word response. */

export type WordEditFormat =
  | "bold"
  | "italic"
  | "underline"
  | "heading1"
  | "heading2"
  | "heading3";

const WORD_EDIT_FORMATS: readonly WordEditFormat[] = [
  "bold",
  "italic",
  "underline",
  "heading1",
  "heading2",
  "heading3",
];

/** True for formats that apply a paragraph style rather than a font change. */
export function isParagraphStyleFormat(format: WordEditFormat): boolean {
  return format.startsWith("heading");
}

export interface RedlineEdit {
  original: string;
  replacement: string;
  format?: WordEditFormat[];
  occurrence?: "all";
  reason?: string;
}

export interface StreamingRedlineEdit {
  blockIndex: number;
  original: string;
  replacement?: string;
  format?: WordEditFormat[];
  occurrence?: "all";
  reason?: string;
  sealed: boolean;
}

export type RedlineStreamSegment =
  | { kind: "prose"; text: string }
  | { kind: "edit"; edit: StreamingRedlineEdit };

export interface RedlineStreamProjection {
  visibleProse: string;
  edits: StreamingRedlineEdit[];
  safeEdits: RedlineEdit[];
  blockCount: number;
  segments: RedlineStreamSegment[];
  protocolStarted: boolean;
}

export const WORD_EDIT_SEARCH_CHARS = 200;
export const MAX_WORD_PARAGRAPH_CHARS = 10_000;

const JSON_EDITS_OPEN = "<edits>";
const JSON_EDITS_CLOSE = "</edits>";

function normalizeVisibleProse(value: string): string {
  return value.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * normalizeVisibleProse over a growing text, maintained in O(appended).
 *
 * Normalization only collapses newline runs and trims the ends, so text up to
 * the last non-whitespace character can never change once seen: a newline
 * run cannot cross a non-whitespace character, and trailing whitespace is
 * always trimmed away. Each character is examined once.
 */
function createProseNormalizer(start: number) {
  let committed = start;
  let scanned = start;
  let value = "";
  let examined = 0;
  return {
    get examined() { return examined; },
    /** normalizeVisibleProse(text.slice(start, end)); text and end only grow. */
    feed(text: string, end: number): string {
      // Callers only ever extend `end` (a held-back partial tag start never
      // moves left); recompute rather than corrupt the cache if one did.
      if (end < scanned) return normalizeVisibleProse(text.slice(start, end));
      let lastVisible = -1;
      for (; scanned < end; scanned++) {
        examined++;
        if (!/\s/.test(text[scanned]!)) lastVisible = scanned;
      }
      if (lastVisible >= committed) {
        const piece = text.slice(committed, lastVisible + 1).replace(/\n{3,}/g, "\n\n");
        value = value ? value + piece : piece.trimStart();
        committed = lastVisible + 1;
      }
      return value;
    },
  };
}

function partialTagStartAtEnd(text: string, tag: string): number {
  const lower = text.slice(-(tag.length - 1)).toLowerCase();
  for (let length = tag.length - 1; length >= 1; length -= 1) {
    if (lower.endsWith(tag.slice(0, length))) return text.length - length;
  }
  return -1;
}

function parseJsonStreamingEdit(
  value: string,
  blockIndex: number,
): StreamingRedlineEdit | null {
  let candidate: unknown;
  try {
    candidate = JSON.parse(value);
    // Some legacy responses encode individual rows as JSON strings.
    if (typeof candidate === "string") candidate = JSON.parse(candidate);
  } catch {
    // Leave an incomplete card for a malformed row. Never repair legal text.
    return null;
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const row = candidate as Record<string, unknown>;
  if (row.type !== "edit_data" || row.kind !== "edit") return null;
  const original = typeof row.deleted_text === "string" ? row.deleted_text : "";
  const limit = row.inserted_text === "" && row.occurrence !== "all"
    ? MAX_WORD_PARAGRAPH_CHARS
    : WORD_EDIT_SEARCH_CHARS;
  if (!original.trim() || original.length > limit) return null;

  const hasReplacement = Object.prototype.hasOwnProperty.call(
    row,
    "inserted_text",
  );
  const hasFormats = Object.prototype.hasOwnProperty.call(row, "formats");
  if (hasReplacement === hasFormats) return null;

  let replacement: string | undefined;
  let format: WordEditFormat[] | undefined;
  if (hasReplacement) {
    if (typeof row.inserted_text !== "string") return null;
    replacement = row.inserted_text;
  } else {
    if (!Array.isArray(row.formats) || row.formats.length === 0) return null;
    if (
      row.formats.some(
        (entry) =>
          typeof entry !== "string" ||
          !WORD_EDIT_FORMATS.includes(entry as WordEditFormat),
      )
    ) {
      return null;
    }
    format = [...new Set(row.formats as WordEditFormat[])];
  }
  if (
    row.occurrence !== undefined &&
    row.occurrence !== null &&
    row.occurrence !== "all"
  ) {
    return null;
  }
  return {
    blockIndex,
    original,
    ...(replacement !== undefined ? { replacement } : {}),
    ...(format ? { format } : {}),
    ...(row.occurrence === "all" ? { occurrence: "all" as const } : {}),
    ...(typeof row.reason === "string" && row.reason.trim()
      ? { reason: row.reason.trim() }
      : {}),
    sealed: true,
  };
}

let lastProjectionText: string | null = null;
let lastProjection: RedlineStreamProjection | null = null;

export function projectRedlineStream(text: string): RedlineStreamProjection {
  if (lastProjection && lastProjectionText === text) return lastProjection;
  lastProjection = createRedlineStreamProjector().append(text);
  lastProjectionText = text;
  return lastProjection;
}

/**
 * One parser for both streamed and saved messages. Each array row owns an
 * ordinal across all blocks, including invalid rows and repeated passages.
 * Seal only at a top-level delimiter, never while receiving a JSON string.
 */
export function createRedlineStreamProjector() {
  let text = "";
  let cursor = 0;
  let prose = createProseNormalizer(0);
  let committedProse = "";
  let examined = 0;
  let inBlock = false;
  let rowStart = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let arrayClosed = false;
  let projection: RedlineStreamProjection = {
    visibleProse: "", edits: [], safeEdits: [], segments: [],
    blockCount: 0, protocolStarted: false,
  };
  const edits: StreamingRedlineEdit[] = [];
  const safeEdits: RedlineEdit[] = [];
  const segments: RedlineStreamSegment[] = [];

  function sealRow(source: string) {
    const blockIndex = edits.length;
    const edit = parseJsonStreamingEdit(source, blockIndex);
    const row = edit ?? { blockIndex, original: "", sealed: false };
    edits.push(row);
    segments.push({ kind: "edit", edit: row });
    if (edit) {
      safeEdits.push({
        original: edit.original,
        replacement: edit.replacement ?? "",
        ...(edit.format ? { format: edit.format } : {}),
        ...(edit.occurrence ? { occurrence: edit.occurrence } : {}),
        ...(edit.reason ? { reason: edit.reason } : {}),
      });
    }
  }

  function scanRows(end: number) {
    for (; cursor < end; cursor++) {
      examined++;
      const char = text[cursor]!;
      if (arrayClosed) continue;
      if (rowStart < 0) {
        if (char === "[") rowStart = cursor + 1;
        else if (!/\s/.test(char)) {
          // Reject the entire wrapper before any nested array can apply.
          sealRow("");
          arrayClosed = true;
        }
        continue;
      }
      if (escaped) { escaped = false; continue; }
      if (inString && char === "\\") { escaped = true; continue; }
      if (char === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (depth === 0 && (char === "," || char === "]")) {
        const source = text.slice(rowStart, cursor).trim();
        if (source || char === ",") sealRow(source);
        rowStart = cursor + 1;
        arrayClosed = char === "]";
      } else if (char === "{" || char === "[") depth++;
      else if (char === "}" || char === "]") depth--;
    }
  }

  const joinProse = (suffix: string) =>
    committedProse && suffix ? committedProse + "\n\n" + suffix : committedProse || suffix;

  return {
    get projection() { return projection; },
    get scannedCharacters() { return examined + prose.examined; },
    append(delta: string): RedlineStreamProjection {
      if (!delta) return projection;
      text += delta;
      let suffix = "";
      let partial = false;
      while (cursor < text.length) {
        if (!inBlock) {
          const start = text.slice(cursor).search(/<edits>/i);
          if (start < 0) {
            const held = partialTagStartAtEnd(text, JSON_EDITS_OPEN);
            partial = held >= cursor;
            cursor = partial ? held : text.length;
            suffix = prose.feed(text, cursor);
            break;
          }
          const prefix = prose.feed(text, cursor + start);
          if (prefix) segments.push({ kind: "prose", text: prefix });
          committedProse = joinProse(prefix);
          examined += prose.examined;
          prose = createProseNormalizer(0);
          cursor += start + JSON_EDITS_OPEN.length;
          inBlock = true;
          depth = 0;
          rowStart = -1;
          inString = escaped = arrayClosed = false;
        }
        const close = text.slice(cursor).search(/<\/edits>/i);
        if (close < 0) {
          const held = partialTagStartAtEnd(text, JSON_EDITS_CLOSE);
          scanRows(held >= cursor ? held : text.length);
          break;
        }
        scanRows(cursor + close);
        // A closed but malformed block needs a visible incomplete card
        // even when no object reached a delimiter.
        if (!arrayClosed) sealRow("");
        cursor += JSON_EDITS_CLOSE.length;
        inBlock = false;
        prose = createProseNormalizer(cursor);
      }

      const incomplete = inBlock && depth > 0;
      const visibleProse = joinProse(suffix);
      const protocolStarted = partial || inBlock || segments.length > 0;
      const blockCount = edits.length + Number(incomplete);
      if (projection.visibleProse === visibleProse &&
          projection.protocolStarted === protocolStarted &&
          projection.blockCount === blockCount &&
          projection.edits[edits.length - 1] === edits.at(-1)) return projection;

      const visibleEdits = [...edits];
      const visibleSegments = [...segments];
      if (incomplete) {
        const pending = { blockIndex: edits.length, original: "", sealed: false };
        visibleEdits.push(pending);
        visibleSegments.push({ kind: "edit", edit: pending });
      }
      if (suffix) visibleSegments.push({ kind: "prose", text: suffix });
      return projection = {
        visibleProse, protocolStarted, blockCount,
        edits: visibleEdits, safeEdits: [...safeEdits], segments: visibleSegments,
      };
    },
  };
}
