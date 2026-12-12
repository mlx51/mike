import { useEffect, useState } from "react";
import { TextButtonUI } from "@mike/ui";

/** How long a response may send nothing before the wait is explained. */
export const SLOW_RESPONSE_AFTER_MS = 15_000;

/**
 * Says that the request reached the model and the model has not answered yet.
 * Shown once a response has produced nothing for a while, so a slow provider
 * does not look like a stuck page.
 */
export function SlowResponseNotice({
    waiting,
    modelLabel,
    onSwitchModel,
}: {
    /** The response is in flight and nothing of it has arrived. */
    waiting: boolean;
    modelLabel?: string | null;
    /** Stops the response so another model can be chosen. */
    onSwitchModel?: () => void;
}) {
    const [slow, setSlow] = useState(false);

    useEffect(() => {
        if (!waiting) return;
        const timer = window.setTimeout(
            () => setSlow(true),
            SLOW_RESPONSE_AFTER_MS,
        );
        return () => {
            window.clearTimeout(timer);
            setSlow(false);
        };
    }, [waiting]);

    if (!waiting || !slow) return null;

    return (
        <div
            role="status"
            className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-500"
        >
            <span>
                Your message was sent to {modelLabel || "the model"}, which is
                taking longer than usual to answer.
            </span>
            {onSwitchModel && (
                <TextButtonUI onClick={onSwitchModel}>
                    Stop and choose another model
                </TextButtonUI>
            )}
        </div>
    );
}
