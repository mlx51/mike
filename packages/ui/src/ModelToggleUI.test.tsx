import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModelToggleUI, type ModelToggleOption } from "./ModelToggleUI";

const models: ModelToggleOption[] = [
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", group: "Anthropic" },
];

describe("ModelToggleUI as a form field", () => {
    it("can be a grey flat field, like a flat select", () => {
        render(
            <ModelToggleUI
                value="claude-opus-5-5"
                onChange={vi.fn()}
                models={models}
                selectedLabel="Claude Opus 5.5"
                selectedAvailable
                modalInput="flat"
            />,
        );
        const trigger = screen.getByRole("button", { name: "Choose model" });
        expect(trigger).toHaveTextContent("Claude Opus 5.5");
        expect(trigger).toHaveClass("w-full", "bg-app-surface-active", "rounded-xl");
    });

    it("keeps the glass field by default", () => {
        render(
            <ModelToggleUI
                value="claude-opus-5-5"
                onChange={vi.fn()}
                models={models}
                selectedLabel="Claude Opus 5.5"
                selectedAvailable
                modalInput
            />,
        );
        expect(screen.getByRole("button", { name: "Choose model" })).not.toHaveClass(
            "bg-app-surface-active",
        );
    });

    it("shows the empty state flat too", () => {
        render(<ModelToggleUI value="" onChange={vi.fn()} models={[]} modalInput="flat" onEmptyClick={vi.fn()} />);
        expect(screen.getByRole("button", { name: "No models available" })).toHaveClass(
            "bg-app-surface-active",
        );
    });
});

describe("ModelToggleUI opened by its host", () => {
    const picker = (openRequest?: number) => (
        <ModelToggleUI
            value="claude-opus-5-5"
            onChange={vi.fn()}
            models={models}
            openRequest={openRequest}
        />
    );

    it("opens when the host asks, and not before", () => {
        const view = render(picker());
        expect(screen.queryByRole("menu")).toBeNull();
        view.rerender(picker(1));
        expect(screen.getByRole("menu")).toBeInTheDocument();
    });

    it("does not reopen for a request it was mounted with", () => {
        render(picker(3));
        expect(screen.queryByRole("menu")).toBeNull();
    });
});
