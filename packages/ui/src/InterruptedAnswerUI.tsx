"use client";

import { TextButtonUI } from "./TextButtonUI";

/** A partial answer stays readable. Only the original author can retry it. */
export function InterruptedAnswerUI({ onRetry }: { onRetry?: () => void }) {
    return (
        <div className="flex items-center gap-1 text-sm text-gray-500" role="status">
            Interrupted
            {onRetry && (
                <>
                    <span aria-hidden="true">—</span>
                    <TextButtonUI onClick={onRetry} title="Send this question again as a new turn">
                        Retry
                    </TextButtonUI>
                </>
            )}
        </div>
    );
}
