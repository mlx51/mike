import { useCallback, useEffect, useRef, useState } from "react";
import { usePaginatedSelection } from "./usePaginatedSelection";
import type { Skill } from "@/app/components/shared/types";
import {
    listSystemSkills,
    listSkillIds,
    listSkillsPage,
} from "@/app/lib/mikeApi";
import { appendUniqueRows, paginationError, splitOverfetchedPage } from "@/app/lib/paginatedRows";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";
import { reportFault } from "@/app/lib/userFacingError";

export type SkillSortKey = "name" | "type" | "created";
export type SkillSortDirection = "asc" | "desc";
// "public" and "nonpublic" back the Access column's filter: open to the
// whole organization, or not (private to its creator, or shared with
// individuals).
export type SkillScope =
    | "all"
    | "owned"
    | "shared"
    | "private"
    | "collaborative"
    | "public"
    | "nonpublic";
type SkillTypeFilter = "assistant" | "tabular" | undefined;

const PAGE_SIZE = 30;

/** System skills are filtered locally, while the database list is paginated. */
export function usePaginatedSkills(options: {
    dbEnabled?: boolean;
    systemEnabled?: boolean;
    type?: SkillTypeFilter;
    search?: string;
    selectionKey?: string;
    scope?: SkillScope;
    practiceFilter?: string | null;
    languageFilter?: string | null;
    jurisdictionFilter?: string | null;
    sort?: {
        key: SkillSortKey;
        direction: SkillSortDirection;
    } | null;
}) {
    const [systemSkills, setSystemSkills] = useState<Skill[]>([]);
    const [systemError, setSystemError] = useState<Error | null>(null);
    const [systemLoading, setSystemLoading] = useState(true);

    const [dbSkills, setDbSkills] = useState<Skill[]>([]);
    const [dbLoading, setDbLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(true);
    const [error, setError] = useState<Error | null>(null);
    const [loadMoreError, setLoadMoreError] = useState<Error | null>(null);
    const [retryVersion, setRetryVersion] = useState(0);
    const requestVersionRef = useRef(0);
    const loadingMoreRef = useRef(false);
    const loadMoreControllerRef = useRef<AbortController | null>(null);

    // The active workspace narrows the list like any other filter: a change
    // resets the pages and the selection through the query key below.
    const workspace = useWorkspaceParam();
    const {
        type,
        search,
        selectionKey,
        scope = "all",
        practiceFilter = null,
        languageFilter = null,
        jurisdictionFilter = null,
        sort,
        dbEnabled = true,
        systemEnabled = true,
    } = options;
    const sortKey = sort?.key;
    const sortDirection = sort?.direction;
    const selectionQueryPending =
        selectionKey !== undefined && selectionKey !== search;
    const queryKey = JSON.stringify([
        type ?? null,
        selectionKey ?? null,
        search ?? null,
        workspace ?? null,
        scope,
        practiceFilter,
        languageFilter,
        jurisdictionFilter,
        sortKey ?? null,
        sortDirection ?? null,
    ]);
    const {
        selectedIds: selectedSkillIds,
        setSelectedIds: setSelectedSkillIds,
        getOwnerId: getSkillOwnerId,
        selectAll,
        selectingAll,
        cancelSelectAll,
    } = usePaginatedSelection({
        rows: dbSkills,
        hasMore,
        queryKey,
        selectionQueryPending,
        errorMessage: "Unable to select all skills",
        onError: setLoadMoreError,
    });

    // System skills: fetched once, never re-fetched on filter change —
    // there are only 37 of them and they never grow from user data.
    useEffect(() => {
        setSystemError(null);
        if (!systemEnabled) {
            setSystemSkills([]);
            setSystemLoading(false);
            return;
        }
        let cancelled = false;
        setSystemLoading(true);
        void listSystemSkills()
            .then((rows) => {
                if (!cancelled) setSystemSkills(rows);
            })
            .catch((error) => {
                if (cancelled) return;
                reportFault(error, { operation: "skills.list" });
                setSystemError(paginationError(error, "Unable to load built-in skills"));
            })
            .finally(() => {
                if (!cancelled) setSystemLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, [systemEnabled, retryVersion]);

    useEffect(() => {
        const requestVersion = ++requestVersionRef.current;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = null;
        loadingMoreRef.current = false;
        setDbSkills([]);
        setHasMore(true);
        setLoadingMore(false);
        setError(null);
        setLoadMoreError(null);
        if (!dbEnabled) {
            setDbLoading(false);
            setHasMore(false);
            return;
        }
        setDbLoading(true);

        void listSkillsPage({
            limit: PAGE_SIZE + 1,
            type,
            search: search || undefined,
            workspace,
            scope,
            practice: practiceFilter || undefined,
            language: languageFilter || undefined,
            jurisdiction: jurisdictionFilter || undefined,
            sortKey,
            sortDirection,
            signal: controller.signal,
        })
            .then((rows) => {
                if (requestVersion !== requestVersionRef.current) return;
                const firstPage = splitOverfetchedPage(rows, PAGE_SIZE);
                setDbSkills(firstPage.rows);
                setHasMore(firstPage.hasMore);
            })
            .catch((error) => {
                if (
                    controller.signal.aborted ||
                    requestVersion !== requestVersionRef.current
                )
                    return;
                reportFault(error, { operation: "skills.list" });
                setError(paginationError(error, "Unable to load skills"));
                setHasMore(false);
            })
            .finally(() => {
                if (
                    !controller.signal.aborted &&
                    requestVersion === requestVersionRef.current
                )
                    setDbLoading(false);
            });
        return () => {
            controller.abort();
            loadMoreControllerRef.current?.abort();
            cancelSelectAll();
        };
    }, [
        cancelSelectAll,
        type,
        retryVersion,
        scope,
        practiceFilter,
        languageFilter,
        jurisdictionFilter,
        search,
        workspace,
        sortDirection,
        sortKey,
        dbEnabled,
    ]);

    const loadMore = useCallback(async () => {
        if (!dbEnabled || dbLoading || loadingMoreRef.current || !hasMore) return;

        const requestVersion = requestVersionRef.current;
        const offset = dbSkills.length;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = controller;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setLoadMoreError(null);

        try {
            const rows = await listSkillsPage({
                limit: PAGE_SIZE + 1,
                offset,
                type,
                search: search || undefined,
                workspace,
                scope,
                practice: practiceFilter || undefined,
                language: languageFilter || undefined,
                jurisdiction: jurisdictionFilter || undefined,
                sortKey,
                sortDirection,
                signal: controller.signal,
            });
            if (requestVersion !== requestVersionRef.current) return;

            const nextPage = splitOverfetchedPage(rows, PAGE_SIZE);
            setDbSkills((current) => appendUniqueRows(current, nextPage.rows));
            setHasMore(nextPage.hasMore);
        } catch (error) {
            if (
                !controller.signal.aborted &&
                requestVersion === requestVersionRef.current
            ) {
                reportFault(error, { operation: "skills.list" });
                setLoadMoreError(paginationError(error, "Unable to load skills"));
            }
        } finally {
            if (
                requestVersion === requestVersionRef.current &&
                loadMoreControllerRef.current === controller
            ) {
                loadMoreControllerRef.current = null;
                loadingMoreRef.current = false;
                setLoadingMore(false);
            }
        }
    }, [
        dbLoading,
        dbEnabled,
        hasMore,
        type,
        dbSkills.length,
        scope,
        practiceFilter,
        languageFilter,
        jurisdictionFilter,
        search,
        workspace,
        sortDirection,
        sortKey,
    ]);
    const retry = useCallback(() => {
        setRetryVersion((current) => current + 1);
    }, []);

    // System rows come from the caller. The database scope can be narrowed
    // to just owned or shared rows for bulk actions.
    const selectAllMatching = useCallback((
        additionalIds: string[] = [],
        selectionScope: SkillScope = scope,
    ) => {
        const loaded = hasMore ? dbSkills
            : selectionScope === "owned" ? dbSkills.filter((row) => row.is_owner !== false)
            : selectionScope === "shared" ? dbSkills.filter((row) => row.is_owner === false)
            : dbSkills;
        return selectAll((signal) => listSkillIds({
            type,
            search: search || undefined,
            workspace,
            scope: selectionScope,
            practice: practiceFilter || undefined,
            language: languageFilter || undefined,
            jurisdiction: jurisdictionFilter || undefined,
            signal,
        }), additionalIds, loaded);
    }, [
        dbSkills, hasMore, jurisdictionFilter, languageFilter, practiceFilter,
        scope, search, selectAll, type, workspace,
    ]);

    return {
        systemSkills,
        dbSkills,
        setDbSkills,
        loading: systemLoading || dbLoading,
        loadingMore,
        hasMore,
        error: error ?? systemError,
        loadMoreError,
        loadMore,
        retry,
        selectedSkillIds,
        setSelectedSkillIds,
        selectAllMatching,
        selectingAll,
        getSkillOwnerId,
    };
}
