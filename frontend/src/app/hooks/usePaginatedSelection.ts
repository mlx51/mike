import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from "react";
import { paginationError } from "@/app/lib/paginatedRows";

/**
 * Only the latest selection gesture may change the list. Abort superseded
 * requests and check the signal again after a response already in transit.
 */
export function useSelectAllRequest(queryKey: string) {
    const current = useRef<AbortController | null>(null);
    const [pending, setPending] = useState(false);
    const cancel = useCallback(() => {
        if (!current.current) return;
        current.current.abort();
        current.current = null;
        setPending(false);
    }, []);
    useEffect(() => cancel, [cancel, queryKey]);

    const run = useCallback(async <T>(
        load: (signal: AbortSignal) => Promise<T>,
        apply: (result: T) => void,
        onError: (error: unknown) => void,
    ) => {
        current.current?.abort();
        const controller = new AbortController();
        current.current = controller;
        setPending(true);
        try {
            const result = await load(controller.signal);
            if (!controller.signal.aborted) apply(result);
        } catch (error) {
            if (!controller.signal.aborted) onError(error);
        } finally {
            if (current.current === controller) {
                current.current = null;
                setPending(false);
            }
        }
    }, []);

    return { run, cancel, pending };
}

type Row = { id: string; user_id: string | null };

/** Keep selection scoped to the query, including owners of rows beyond the loaded pages. */
export function usePaginatedSelection({
    rows, hasMore, queryKey, selectionQueryPending, errorMessage, onError,
}: {
    rows: Row[];
    hasMore: boolean;
    queryKey: string;
    selectionQueryPending: boolean;
    errorMessage: string;
    onError: (error: Error) => void;
}) {
    const { run, cancel, pending } = useSelectAllRequest(queryKey);
    const [selection, setSelection] = useState<{
        queryKey: string;
        ids: string[];
        owners: Map<string, string>;
    }>({ queryKey, ids: [], owners: new Map() });

    const setSelectedIds = useCallback((value: SetStateAction<string[]>) => {
        cancel();
        setSelection((current) => {
            const sameQuery = current.queryKey === queryKey;
            const previous = sameQuery ? current.ids : [];
            const ids = typeof value === "function" ? value(previous) : value;
            return { queryKey, ids, owners: sameQuery ? current.owners : new Map() };
        });
    }, [cancel, queryKey]);

    // Prefer loaded rows, which can have fresher ownership than the ids response.
    const loadedOwners = useMemo(() => new Map(rows.map((row) => [row.id, row.user_id])), [rows]);
    const getOwnerId = useCallback((id: string) => {
        if (loadedOwners.has(id)) return loadedOwners.get(id) ?? undefined;
        return selection.queryKey === queryKey ? selection.owners.get(id) : undefined;
    }, [loadedOwners, queryKey, selection.owners, selection.queryKey]);

    const selectAll = useCallback(async (
        load: (signal: AbortSignal) => Promise<{ id: string; user_id: string }[]>,
        additionalIds: string[] = [],
        loadedRows = rows,
    ) => {
        if (selectionQueryPending) return;
        const idsOf = (matches: Row[]) => [...new Set([...additionalIds, ...matches.map((row) => row.id)])];
        if (!hasMore) {
            setSelectedIds(idsOf(loadedRows));
            return;
        }
        await run(load, (matches) => {
            setSelection({
                queryKey,
                ids: idsOf(matches),
                owners: new Map(matches.map((row) => [row.id, row.user_id])),
            });
        }, (error) => onError(paginationError(error, errorMessage)));
    }, [errorMessage, hasMore, onError, queryKey, rows, run, selectionQueryPending, setSelectedIds]);

    return {
        selectedIds: selection.queryKey === queryKey ? selection.ids : [],
        setSelectedIds,
        getOwnerId,
        selectAll,
        cancelSelectAll: cancel,
        selectingAll: pending || selectionQueryPending,
    };
}
