import { NoticeCardUI } from "./NoticeCardUI";
import { TextButtonUI } from "./TextButtonUI";

export function SkillPromptConflictUI({ onDiscard }: { onDiscard: () => void }) {
    return (
        <NoticeCardUI
            role="alert"
            tone="error"
            title="These instructions changed in another editor"
            message="Your draft is still here. Copy your edits before discarding this draft, then reapply them to the saved version."
            actions={
                <TextButtonUI onClick={onDiscard}>Discard my draft and reload</TextButtonUI>
            }
        />
    );
}
