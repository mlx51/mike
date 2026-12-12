import { createElement } from "react";
import { render } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { expect, it } from "vitest";
import { rehypeCitations } from "./citationPreprocessor";

it.each([
    "Use `row[2]` in the formula.",
    "```ts\nx = arr[1]\n```",
    "~~~\n[3]\n~~~",
    "[1](https://example.com)",
    "Lord Reed held at [3] that the duty applies",
])("leaves code, links and pinpoints intact in %s", (text) => {
    const citations = [{ref: 1}, {ref: 2}, {ref: 3}];
    const { container } = render(createElement(
        ReactMarkdown,
        { rehypePlugins: [rehypeCitations(citations)] },
        text + "\n\nClaim [1].",
    ));
    const matches = container.querySelectorAll("[data-citation-ref]");
    expect(matches).toHaveLength(1);
    expect(matches[0].parentElement?.textContent).toBe("Claim [1].");
});
