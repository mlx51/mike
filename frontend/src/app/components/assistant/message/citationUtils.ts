import type { ElementContent } from "hast";

// Legal paragraph numbers share the citation syntax. Keep explicit pinpoints,
// including lists such as "at [2] and [3]", in the writer's prose.
const PINPOINT = /\b(?:at|paras?\.?|paragraphs?)\s+(?:\[\d+\]\s*(?:,|and|or|to|[-–—])\s*)*$/i;

export function citationMarkers(text: string, cited: ReadonlySet<number>): ElementContent[] {
    const parts: ElementContent[] = [];
    let start = 0;
    for (const match of text.matchAll(/\[(\d+(?:,\s*\d+)*)\]/g)) {
        const refs = match[1].split(",").map(Number);
        if (!refs.some((ref) => cited.has(ref)) || PINPOINT.test(text.slice(0, match.index))) continue;
        if (match.index > start) parts.push({ type: "text", value: text.slice(start, match.index) });
        for (const ref of refs) {
            if (cited.has(ref)) {
                parts.push({
                    type: "element",
                    tagName: "code",
                    properties: { dataCitationRef: ref },
                    children: [{ type: "text", value: `[${ref}]` }],
                });
            } else {
                parts.push({ type: "text", value: `[${ref}]` });
            }
        }
        start = match.index + match[0].length;
    }
    if (start < text.length) parts.push({ type: "text", value: text.slice(start) });
    return parts;
}

export function internalCaseHref(
    value: string | number | null | undefined,
): string | null {
    if (typeof value === "number") return `us-case-${value}`;
    if (!value) return null;
    const match = value.match(/^us-case-(\d+)$/);
    return match ? `us-case-${match[1]}` : null;
}

