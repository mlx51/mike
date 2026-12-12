import { useCallback, useEffect, useRef, useState } from "react";
import { usePaginatedSelection } from "./usePaginatedSelection";
import type { Project } from "@/app/components/shared/types";
import { listProjectIds, listProjectsPage } from "@/app/lib/mikeApi";
import { appendUniqueRows, paginationError, splitOverfetchedPage } from "@/app/lib/paginatedRows";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";

export type ProjectSortKey =
  | "name"
  | "cm"
  | "files"
  | "chats"
  | "reviews"
  | "created";
export type ProjectSortDirection = "asc" | "desc";
// "public" and "nonpublic" back the Public and Private tabs: open to the
// whole organization, or not (private to its creator, or shared with
// individuals).
export type ProjectScope =
    | "all"
    | "mine"
    | "shared"
    | "collaborative"
    | "private"
    | "public"
    | "nonpublic";

const PAGE_SIZE = 30;

export function usePaginatedProjects(options: {
    search?: string;
    selectionKey?: string;
    scope?: ProjectScope;
    practiceFilter?: string | null;
    ownerUserIdFilter?: string | null;
    sort?: {
        key: ProjectSortKey;
        direction: ProjectSortDirection;
    } | null;
}) {
    const [projects, setProjects] = useState<Project[]>([]);
    const [loading, setLoading] = useState(true);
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
        search,
        selectionKey,
        scope = "all",
        practiceFilter = null,
        ownerUserIdFilter = null,
        sort,
    } = options;
    const sortKey = sort?.key;
    const sortDirection = sort?.direction;
    const selectionQueryPending =
        selectionKey !== undefined && selectionKey !== search;
    const queryKey = JSON.stringify([
        selectionKey ?? null,
        search ?? null,
        workspace ?? null,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        sortKey ?? null,
        sortDirection ?? null,
    ]);
    const {
        selectedIds: selectedProjectIds,
        setSelectedIds: setSelectedProjectIds,
        getOwnerId: getProjectOwnerId,
        selectAll,
        selectingAll,
        cancelSelectAll,
    } = usePaginatedSelection({
        rows: projects,
        hasMore,
        queryKey,
        selectionQueryPending,
        errorMessage: "Unable to select all projects",
        onError: setLoadMoreError,
    });

    useEffect(() => {
        const requestVersion = ++requestVersionRef.current;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = null;
        loadingMoreRef.current = false;
        setProjects([]);
        setHasMore(true);
        setLoadingMore(false);
        setError(null);
        setLoadMoreError(null);
        setLoading(true);

        void listProjectsPage({
            limit: PAGE_SIZE + 1,
            search: search || undefined,
            workspace,
            scope,
            practice: practiceFilter || undefined,
            ownerUserId: ownerUserIdFilter || undefined,
            sortKey,
            sortDirection,
            signal: controller.signal,
        })
            .then((rows) => {
                if (requestVersion !== requestVersionRef.current) return;
                const firstPage = splitOverfetchedPage(rows, PAGE_SIZE);
                setProjects(firstPage.rows);
                setHasMore(firstPage.hasMore);
            })
            .catch((error) => {
                if (
                    controller.signal.aborted ||
                    requestVersion !== requestVersionRef.current
                )
                    return;
                console.error("[projects] failed to load", error);
                setError(paginationError(error, "Unable to load projects"));
                setHasMore(false);
            })
            .finally(() => {
                if (
                    !controller.signal.aborted &&
                    requestVersion === requestVersionRef.current
                )
                    setLoading(false);
            });
        return () => {
            controller.abort();
            loadMoreControllerRef.current?.abort();
            cancelSelectAll();
        };
    }, [
        cancelSelectAll,
        retryVersion,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        search,
        workspace,
        sortDirection,
        sortKey,
    ]);

    const loadMore = useCallback(async () => {
        if (loading || loadingMoreRef.current || !hasMore) return;

        const requestVersion = requestVersionRef.current;
        const offset = projects.length;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = controller;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setLoadMoreError(null);

        try {
            const rows = await listProjectsPage({
                limit: PAGE_SIZE + 1,
                offset,
                search: search || undefined,
                workspace,
                scope,
                practice: practiceFilter || undefined,
                ownerUserId: ownerUserIdFilter || undefined,
                sortKey,
                sortDirection,
                signal: controller.signal,
            });
            if (requestVersion !== requestVersionRef.current) return;

            const nextPage = splitOverfetchedPage(rows, PAGE_SIZE);
            setProjects((current) => appendUniqueRows(current, nextPage.rows));
            setHasMore(nextPage.hasMore);
        } catch (error) {
            if (
                !controller.signal.aborted &&
                requestVersion === requestVersionRef.current
            ) {
                console.error("[projects] failed to load more", error);
                setLoadMoreError(paginationError(error, "Unable to load projects"));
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
        hasMore,
        loading,
        projects.length,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        search,
        workspace,
        sortDirection,
        sortKey,
    ]);
    const retry = useCallback(() => {
        setRetryVersion((current) => current + 1);
    }, []);

    const selectAllMatching = useCallback(() => selectAll((signal) => listProjectIds({
        search: search || undefined,
        workspace,
        scope,
        practice: practiceFilter || undefined,
        ownerUserId: ownerUserIdFilter || undefined,
        signal,
    })), [ownerUserIdFilter, practiceFilter, scope, search, selectAll, workspace]);

    return {
        projects,
        setProjects,
        loading,
        loadingMore,
        hasMore,
        error,
        loadMoreError,
        loadMore,
        retry,
        selectedProjectIds,
        setSelectedProjectIds,
        selectAllMatching,
        selectingAll,
        getProjectOwnerId,
    };
}
