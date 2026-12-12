"use client";

import type { TRCitationAnnotation } from "@/app/lib/mikeApi";
import type { ColumnConfig, TabularReviewRow } from "../shared/types";

// Prompt positions belong to the old grid. For pre-ID annotations only a
// unique label can identify a row or column after a deletion.
export function resolveCitedCell(
    citation: TRCitationAnnotation,
    rows: Pick<TabularReviewRow, "id" | "label">[],
    columns: Pick<ColumnConfig, "index" | "name">[],
) {
    const matchingRows = rows.filter((row) => citation.row_id != null
        ? row.id === citation.row_id : row.label === citation.doc_name);
    const matchingColumns = columns.filter((column) => citation.column_index != null
        ? column.index === citation.column_index : column.name === citation.col_name);
    if (matchingRows.length !== 1 || matchingColumns.length !== 1) return null;
    return { rowIdx: rows.indexOf(matchingRows[0]), colIdx: columns.indexOf(matchingColumns[0]) };
}

const INLINE_METADATA_RE = /\[\[((?:[^\[\]]|\[[^\]]*\])+)\]\]/g;

export interface ParsedCitation {
    documentId?: string;
    page?: number;
    sheet?: string;
    cell?: string;
    quote: string;
}

/**
 * Replaces [[page:n||quote:...]] markers with `§idx§` placeholders.
 * Returns the processed string and an ordered array of extracted citation data.
 */
export function preprocessCitations(text: string): {
    processed: string;
    citations: ParsedCitation[];
} {
    const citations: ParsedCitation[] = [];
    INLINE_METADATA_RE.lastIndex = 0;
    const processed = text.replace(
        INLINE_METADATA_RE,
        (fullMarker, rawMetadata: string) => {
            const pageCitation = parsePageCitation(rawMetadata);
            const spreadsheetCitation = parseSpreadsheetCitation(rawMetadata);
            const citation = pageCitation ?? spreadsheetCitation;
            if (!citation) return fullMarker;

            const idx = citations.length;
            citations.push(citation);
            return `§${idx}§`;
        },
    );
    return { processed, citations };
}

function parsePageCitation(metadata: string): ParsedCitation | null {
    const match = metadata.match(
        /^(?:document:([^|]+)\|\|)?page:(\d+)\|\|(?:quote:)?([\s\S]+)$/i,
    );
    if (!match) return null;
    return {
        documentId: match[1]?.trim() || undefined,
        page: parseInt(match[2], 10),
        quote: match[3].trim(),
    };
}

function parseSpreadsheetCitation(metadata: string): ParsedCitation | null {
    const quoteSeparator = metadata.search(/\|\|quote:/i);
    if (quoteSeparator < 0) return null;

    const locatorMetadata = metadata.slice(0, quoteSeparator);
    const quote = metadata
        .slice(quoteSeparator)
        .replace(/^\|\|quote:/i, "")
        .trim();
    if (!quote) return null;

    const fields = new Map<string, string>();
    for (const part of locatorMetadata.split("||")) {
        const separator = part.indexOf(":");
        if (separator < 0) continue;
        const key = part.slice(0, separator).trim().toLowerCase();
        const value = part.slice(separator + 1).trim();
        if (value) fields.set(key, value);
    }

    const sheet = fields.get("sheet");
    const row = fields.get("row");
    const column = fields.get("col") ?? fields.get("column");
    const cell = fields.get("cell") ?? (column && row ? `${column}${row}` : undefined);
    if (!sheet || !cell) return null;

    return {
        documentId: fields.get("document"),
        sheet,
        cell,
        quote,
    };
}
