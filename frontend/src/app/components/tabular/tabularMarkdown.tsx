import type { Components } from "react-markdown";
import { withoutMarkdownNode } from "../assistant/message/messageStyles";

/** Cell text has the same markup in the table and its expanded side panel. */
export function cellMarkdownComponents(surface: "cell" | "panel", inline?: boolean): Components {
    const panel = surface === "panel";
    return {
        p: (props) => inline
            ? <span {...withoutMarkdownNode(props)} />
            : <p
                className={panel ? "mb-1.5 last:mb-0 leading-relaxed" : "mb-1 last:mb-0 leading-relaxed"}
                {...withoutMarkdownNode(props)}
            />,
        ul: (props) => (
            <ul
                className={panel ? "list-disc pl-4 space-y-0.5 mb-1.5 last:mb-0" : "list-disc pl-4 space-y-0.5"}
                {...withoutMarkdownNode(props)}
            />
        ),
        ol: (props) => (
            <ol
                className={panel ? "list-decimal pl-4 space-y-0.5 mb-1.5 last:mb-0" : "list-decimal pl-4 space-y-0.5"}
                {...withoutMarkdownNode(props)}
            />
        ),
        li: (props) => <li {...withoutMarkdownNode(props)} />,
        strong: (props) => <strong className="font-semibold" {...withoutMarkdownNode(props)} />,
        em: (props) => <em className="italic" {...withoutMarkdownNode(props)} />,
        a: (props) => (
            <a
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:text-blue-700 underline"
                {...withoutMarkdownNode(props)}
            />
        ),
    };
}
