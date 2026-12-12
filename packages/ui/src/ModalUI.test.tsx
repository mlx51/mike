import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ModalUI } from "./ModalUI";

describe("ModalUI", () => {
    it.each([
        { autoFocus: false, keepMounted: false },
        { autoFocus: true, keepMounted: false },
        { autoFocus: true, keepMounted: true },
    ])("traps and restores focus with autoFocus=$autoFocus, keepMounted=$keepMounted", async ({ autoFocus, keepMounted }) => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        const dialog = (open: boolean) => (
            <>
                <button>Open</button>
                <ModalUI open={open} keepMounted={keepMounted} onClose={onClose}>
                    <button>First</button>
                    <input autoFocus={autoFocus} />
                </ModalUI>
            </>
        );
        const { rerender } = render(<button>Open</button>);
        const opener = screen.getByText("Open");
        opener.focus();
        rerender(dialog(true));
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        if (!autoFocus) {
            expect(screen.getByText("First")).toHaveFocus();
            await user.tab();
        }
        expect(screen.getByRole("textbox")).toHaveFocus();
        await user.tab();
        expect(screen.getByText("First")).toHaveFocus();
        await user.tab({ shift: true });
        expect(screen.getByRole("textbox")).toHaveFocus();
        await user.keyboard("{Escape}");
        expect(onClose).toHaveBeenCalledOnce();
        rerender(dialog(false));
        expect(opener).toHaveFocus();
    });

    it("renders shared modal chrome, content, and action slots", async () => {
        const onClose = vi.fn();
        const user = userEvent.setup();

        render(
            <ModalUI
                open
                onClose={onClose}
                breadcrumbs={["Documents", "Add documents"]}
                ariaLabel="Add documents"
                primaryAction={<button type="button">Confirm</button>}
            >
                <p>Select documents</p>
            </ModalUI>,
        );

        expect(
            screen.getByRole("dialog", { name: "Add documents" }),
        ).toHaveClass("liquid-glass-modal");
        expect(screen.getByText("Select documents")).toBeVisible();
        expect(screen.getByRole("button", { name: "Confirm" })).toBeVisible();

        await user.click(screen.getByRole("button", { name: "Close" }));
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("closes on Escape", () => {
        const onClose = vi.fn();

        render(
            <ModalUI open onClose={onClose} ariaLabel="Example">
                Content
            </ModalUI>,
        );

        fireEvent.keyDown(window, { key: "Escape" });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("leaves Escape to a control inside the dialog that handled it", () => {
        const onClose = vi.fn();

        render(
            <ModalUI open onClose={onClose} ariaLabel="Example">
                <input
                    aria-label="Search"
                    onKeyDown={(event) => {
                        if (event.key === "Escape") event.preventDefault();
                    }}
                />
            </ModalUI>,
        );

        fireEvent.keyDown(screen.getByRole("textbox", { name: "Search" }), {
            key: "Escape",
        });
        expect(onClose).not.toHaveBeenCalled();
    });
});
