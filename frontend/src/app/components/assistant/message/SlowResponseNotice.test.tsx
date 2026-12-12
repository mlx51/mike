import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    SLOW_RESPONSE_AFTER_MS,
    SlowResponseNotice,
} from "./SlowResponseNotice";

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe("SlowResponseNotice", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("stays hidden until the response has been silent long enough", () => {
        render(<SlowResponseNotice waiting modelLabel="Gemini 3.8 Flash" />);
        advance(SLOW_RESPONSE_AFTER_MS - 1);
        expect(screen.queryByRole("status")).toBeNull();
        advance(1);
        expect(screen.getByRole("status")).toHaveTextContent(
            "Your message was sent to Gemini 3.8 Flash, which is taking longer than usual to answer.",
        );
    });

    it("names no model when it is not known", () => {
        render(<SlowResponseNotice waiting />);
        advance(SLOW_RESPONSE_AFTER_MS);
        expect(screen.getByRole("status")).toHaveTextContent(
            "Your message was sent to the model,",
        );
    });

    it("goes away as soon as something arrives, and starts over next time", () => {
        const view = render(<SlowResponseNotice waiting />);
        advance(SLOW_RESPONSE_AFTER_MS);
        expect(screen.getByRole("status")).toBeInTheDocument();

        view.rerender(<SlowResponseNotice waiting={false} />);
        expect(screen.queryByRole("status")).toBeNull();

        view.rerender(<SlowResponseNotice waiting />);
        expect(screen.queryByRole("status")).toBeNull();
        advance(SLOW_RESPONSE_AFTER_MS);
        expect(screen.getByRole("status")).toBeInTheDocument();
    });

    it("never shows for a response that answers in time", () => {
        const view = render(<SlowResponseNotice waiting />);
        advance(SLOW_RESPONSE_AFTER_MS - 1000);
        view.rerender(<SlowResponseNotice waiting={false} />);
        advance(SLOW_RESPONSE_AFTER_MS);
        expect(screen.queryByRole("status")).toBeNull();
    });

    it("offers to stop and choose another model only when it can", () => {
        const onSwitchModel = vi.fn();
        const view = render(<SlowResponseNotice waiting />);
        advance(SLOW_RESPONSE_AFTER_MS);
        expect(screen.queryByRole("button")).toBeNull();

        view.rerender(
            <SlowResponseNotice waiting onSwitchModel={onSwitchModel} />,
        );
        fireEvent.click(
            screen.getByRole("button", {
                name: "Stop and choose another model",
            }),
        );
        expect(onSwitchModel).toHaveBeenCalledTimes(1);
    });
});
