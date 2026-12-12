import type { Element, RootContent, Root } from "hast";
import { citationMarkers } from "./citationUtils";

/** Project citations in parsed prose only. Code, math and links keep their own syntax. */
export function rehypeCitations(citations: readonly { ref: number }[]) {
    const refs = new Set(citations.map((citation) => citation.ref));
    function visit(parent: Root | Element) {
        parent.children = parent.children.flatMap((child): RootContent[] => {
            if (child.type === "text") return citationMarkers(child.value, refs);
            if (child.type === "element" && !["pre", "code", "a", "math"].includes(child.tagName)) {
                visit(child);
            }
            return [child];
        });
    }
    return () => (tree: Root) => {
        if (refs.size) visit(tree);
    };
}
