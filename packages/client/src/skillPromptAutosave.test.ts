import { afterEach, expect, it, vi } from "vitest";
import { createSkillPromptAutosave } from "./skillPromptAutosave";

afterEach(() => { vi.useRealTimers(); });

it("chains revisions across an editor remount and applies the last acknowledgment to late reads", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const write = vi.fn().mockResolvedValue({ prompt_revision: "new" }).mockImplementationOnce(
        () => new Promise((release) => { resolve = () => release({ prompt_revision: "middle" }); }),
    );
    const queue = createSkillPromptAutosave({ write, failed: vi.fn() });
    const detach = queue.subscribe({ saved: vi.fn(), failed: vi.fn() });
    queue.edit("one", "A", "old");
    detach();
    queue.flush("one");
    const read = queue.beginRead();
    const saved = vi.fn();
    queue.subscribe({ saved, failed: vi.fn() });
    queue.edit("one", "B", "old");
    queue.edit("two", "other");
    await vi.advanceTimersByTimeAsync(800);
    expect(write.mock.calls).toEqual([
        ["one", { skill_md: "A", expected_prompt_revision: "old" }],
        ["two", { skill_md: "other" }],
    ]);
    queue.edit("one", "C", "old");
    queue.flush("one");
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenLastCalledWith("one", { skill_md: "C", expected_prompt_revision: "middle" });
    expect(saved.mock.calls.map(([id]) => id)).toEqual(["two", "one"]);
    expect(queue.draft("one")).toBeUndefined();
    const row = { id: "one", skill_md: "A", prompt_revision: "middle" };
    expect(read.reconcile(row)).toEqual({ id: "one", skill_md: "C", prompt_revision: "new" });
    read.done();
    const external = { ...row, skill_md: "other editor", prompt_revision: "newer" };
    expect(queue.beginRead().reconcile(external)).toEqual(external);
});

it("keeps failed drafts until Retry saves the current edit and never replays an old toast", async () => {
    vi.useFakeTimers();
    const write = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const failed = vi.fn();
    const queue = createSkillPromptAutosave({ write, failed });
    queue.edit("one", "first");
    await vi.advanceTimersByTimeAsync(800);
    expect(queue.draft("one")).toEqual({ markdown: "first", failed: true });
    const retry = failed.mock.calls[0][2];
    queue.edit("one", "revised");
    retry();
    await vi.advanceTimersByTimeAsync(800);
    queue.edit("one", "unrelated");
    retry();
    expect(write.mock.calls).toEqual([["one", { skill_md: "first" }], ["one", { skill_md: "revised" }]]);
    expect(queue.draft("one")?.markdown).toBe("unrelated");
});

it("blocks the newest queued edit after a conflict even when the editor has unmounted", async () => {
    vi.useFakeTimers();
    const conflict = { status: 409, code: "skill_prompt_conflict" };
    const write = vi.fn().mockRejectedValueOnce(conflict).mockResolvedValue({ prompt_revision: "r3" });
    const failed = vi.fn();
    const queue = createSkillPromptAutosave({ write, failed });
    queue.edit("one", "A", "r1");
    queue.flush("one");
    queue.edit("one", "B", "r1");
    await vi.advanceTimersByTimeAsync(800);
    expect(failed).toHaveBeenCalledWith("one", conflict, undefined);
    expect(queue.draft("one")).toEqual({ markdown: "B", failed: true, conflict: true });
    queue.edit("one", "C", "r2");
    queue.flush("one");
    await vi.advanceTimersByTimeAsync(800);
    expect(write).toHaveBeenCalledOnce();
    expect(queue.draft("one")?.markdown).toBe("C");
    queue.discardConflict("one");
    queue.edit("one", "merged", "r2");
    await vi.advanceTimersByTimeAsync(800);
    expect(write).toHaveBeenLastCalledWith("one", { skill_md: "merged", expected_prompt_revision: "r2" });
});

it("ignores a stale retry notification after leaving its account or workspace", async () => {
    vi.useFakeTimers();
    const write = vi.fn().mockRejectedValueOnce(new Error("offline"));
    const failed = vi.fn();
    const queue = createSkillPromptAutosave({ write, failed });
    const leave = queue.activate();
    queue.edit("one", "A", "r1");
    await vi.advanceTimersByTimeAsync(800);
    leave();
    failed.mock.calls[0][2]();
    expect(write).toHaveBeenCalledOnce();
});

it("drops pending timers and follow-up writes when the workspace owner changes", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const write = vi.fn(() => new Promise<{ prompt_revision: string }>((resolve) => {
        finish = () => resolve({ prompt_revision: "r2" });
    }));
    const queue = createSkillPromptAutosave({ write, failed: vi.fn() });
    const leave = queue.activate();
    queue.edit("one", "A", "r1");
    queue.flush("one");
    queue.edit("one", "B", "r1");
    queue.flush("one");
    queue.edit("two", "C", "r1");
    leave();
    queue.flush("two");
    finish();
    await vi.advanceTimersByTimeAsync(800);
    expect(write).toHaveBeenCalledOnce();
    expect(queue.draft("one")).toBeUndefined();
    expect(queue.draft("two")).toBeUndefined();
});
