import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { listPlaybookRunHistory, type PlaybookRunHistoryItem } from "@/app/lib/mikeApi";
import { usePlaybookRunHistory } from "./usePlaybookRunHistory";

vi.mock("@/app/contexts/WorkspaceContext", () => ({ useWorkspaceParam: () => "personal" }));
vi.mock("@/app/lib/mikeApi", () => ({ listPlaybookRunHistory: vi.fn() }));

it("refreshes every loaded page using both parts of the cursor", async () => {
    const runs = Array.from({ length: 150 }, (_, i) => ({
        id: String(i), startedAt: String(i),
    } as PlaybookRunHistoryItem));
    vi.mocked(listPlaybookRunHistory).mockImplementation(async (options) => {
        const start = options?.before ? Number(options.before) + 1 : 0;
        return runs.slice(start, start + (options?.limit ?? 25));
    });
    const { result } = renderHook(() => usePlaybookRunHistory());
    await waitFor(() => expect(result.current.runs).toHaveLength(25));
    for (let i = 0; i < 5; i++) await act(() => result.current.loadMore());
    expect(result.current.runs).toHaveLength(150);
    await act(() => result.current.refresh());
    expect(result.current.runs).toEqual(runs);
    expect(listPlaybookRunHistory).toHaveBeenLastCalledWith(expect.objectContaining({
        before: "99", beforeId: "99", limit: 50,
    }));
});
