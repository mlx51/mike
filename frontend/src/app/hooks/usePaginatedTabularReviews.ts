import { useCallback, useEffect, useRef, useState } from "react";
import { usePaginatedSelection } from "./usePaginatedSelection";
import type { TabularReview } from "@/app/components/shared/types";
import { listTabularReviewIds, listTabularReviews } from "@/app/lib/mikeApi";
import { appendUniqueRows, paginationError, splitOverfetchedPage } from "@/app/lib/paginatedRows";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";

export type TabularReviewSortKey = "name" | "columns" | "documents" | "created" | "updated";
export type TabularReviewSortDirection = "asc" | "desc";
export type TabularReviewScope = "all" | "in-project" | "standalone";

const PAGE_SIZE = 30;

export function usePaginatedTabularReviews(options: {
    projectId?: string;
    /** Overview project filters must still stay within the active workspace. */
    scopeToWorkspace?: boolean;
    search?: string;
    selectionKey?: string;
    scope?: TabularReviewScope;
    includeStatus?: boolean;
    /** Keep loaded pages visible when refreshing the same query. */
    retainOnRefresh?: boolean;
    /** Only reviews this user created. */
    ownerUserId?: string | null;
    sort?: {
        key: TabularReviewSortKey;
        direction: TabularReviewSortDirection;
    } | null;
}) {
    const [reviews, setReviews] = useState<TabularReview[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(true);
    const [error, setError] = useState<Error | null>(null);
    const [loadMoreError, setLoadMoreError] = useState<Error | null>(null);
    const [retryVersion, setRetryVersion] = useState(0);
    const requestVersionRef = useRef(0);
    const loadingMoreRef = useRef(false);
    const loadMoreControllerRef = useRef<AbortController | null>(null);
    const loadedQueryRef = useRef<string | null>(null);
    const loadedPagesRef = useRef(1);
    const refreshingRef = useRef(false);

    const { projectId, search, selectionKey, scope = "all", sort, includeStatus, retainOnRefresh = false } = options;
    const ownerUserId = options.ownerUserId ?? undefined;
    // A project's own review list is already scoped by the project, which may
    // sit in a different workspace from the active one when it is opened by
    // link. Only the cross-project list follows the active workspace.
    const activeWorkspace = useWorkspaceParam();
    const workspace = (options.scopeToWorkspace ?? !projectId) ? activeWorkspace : undefined;
    const sortKey = sort?.key;
    const sortDirection = sort?.direction;
    const selectionQueryPending =
        selectionKey !== undefined && selectionKey !== search;
    const queryKey = JSON.stringify([
        projectId ?? null,
        selectionKey ?? null,
        search ?? null,
        workspace ?? null,
        scope,
        sortKey ?? null,
        sortDirection ?? null,
        ownerUserId ?? null,
    ]);
    const {
        selectedIds: selectedReviewIds,
        setSelectedIds: setSelectedReviewIds,
        getOwnerId: getReviewOwnerId,
        selectAll,
        selectingAll,
        cancelSelectAll,
    } = usePaginatedSelection({
        rows: reviews,
        hasMore,
        queryKey,
        selectionQueryPending,
        errorMessage: "Unable to select all tabular reviews",
        onError: setLoadMoreError,
    });

    useEffect(() => {
        const requestKey = JSON.stringify([
            projectId, search, workspace, scope, ownerUserId, sortKey, sortDirection, includeStatus,
        ]);
        const retainRows = retainOnRefresh && loadedQueryRef.current === requestKey;
        const pageCount = retainRows ? loadedPagesRef.current : 1;
        const requestVersion = ++requestVersionRef.current;
        refreshingRef.current = true;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = null;
        loadingMoreRef.current = false;
        if (!retainRows) {
            loadedQueryRef.current = null;
            loadedPagesRef.current = 1;
            setReviews([]);
            setHasMore(true);
        }
        setLoadingMore(false);
        setError(null);
        setLoadMoreError(null);
        setLoading(!retainRows);

        // Status/activity refreshes replace the loaded range atomically. Keep
        // every loaded page so a completion cannot reset History's scroll range.
        void (async () => {
            let refreshed: TabularReview[] = [];
            let more = false;
            let pages = 0;
            for (; pages < pageCount;) {
                const rows = await listTabularReviews(projectId, {
                    includeStatus,
                    limit: PAGE_SIZE + 1,
                    offset: pages ? pages * PAGE_SIZE : undefined,
                    search: search || undefined,
                    workspace,
                    scope,
                    ownerUserId,
                    sortKey,
                    sortDirection,
                    signal: controller.signal,
                });
                if (controller.signal.aborted || requestVersion !== requestVersionRef.current) return;
                const page = splitOverfetchedPage(rows, PAGE_SIZE);
                refreshed = appendUniqueRows(refreshed, page.rows);
                more = page.hasMore;
                pages += 1;
                if (!more) break;
            }
            loadedQueryRef.current = requestKey;
            loadedPagesRef.current = pages;
            setReviews(refreshed);
            setHasMore(more);
        })()
            .catch((error) => {
                if (
                    controller.signal.aborted ||
                    requestVersion !== requestVersionRef.current
                )
                    return;
                console.error("[tabular reviews] failed to load", error);
                setError(paginationError(error, "Unable to load tabular reviews"));
                if (!retainRows) setHasMore(false);
            })
            .finally(() => {
                if (
                    !controller.signal.aborted &&
                    requestVersion === requestVersionRef.current
                ) {
                    refreshingRef.current = false;
                    setLoading(false);
                }
            });
        return () => {
            controller.abort();
            loadMoreControllerRef.current?.abort();
            cancelSelectAll();
        };
    }, [
        cancelSelectAll,
        projectId,
        retryVersion,
        retainOnRefresh,
        includeStatus,
        ownerUserId,
        scope,
        search,
        sortDirection,
        sortKey,
        workspace,
    ]);

    const loadMore = useCallback(async () => {
        if (loading || refreshingRef.current || loadingMoreRef.current || !hasMore) return;

        const requestVersion = requestVersionRef.current;
        const offset = reviews.length;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = controller;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setLoadMoreError(null);

        try {
            const rows = await listTabularReviews(projectId, {
                includeStatus,
                limit: PAGE_SIZE + 1,
                offset,
                search: search || undefined,
                workspace,
                scope,
                ownerUserId,
                sortKey,
                sortDirection,
                signal: controller.signal,
            });
            if (requestVersion !== requestVersionRef.current) return;

            const nextPage = splitOverfetchedPage(rows, PAGE_SIZE);
            loadedPagesRef.current += 1;
            setReviews((current) => appendUniqueRows(current, nextPage.rows));
            setHasMore(nextPage.hasMore);
        } catch (error) {
            if (
                !controller.signal.aborted &&
                requestVersion === requestVersionRef.current
            ) {
                console.error("[tabular reviews] failed to load more", error);
                setLoadMoreError(paginationError(error, "Unable to load tabular reviews"));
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
        includeStatus,
        loading,
        ownerUserId,
        projectId,
        reviews.length,
        scope,
        search,
        workspace,
        sortDirection,
        sortKey,
    ]);
    const retry = useCallback(() => {
        // Supersede pending responses immediately, including before React runs
        // the refresh effect after several activity notifications in one tick.
        requestVersionRef.current += 1;
        cancelSelectAll();
        refreshingRef.current = true;
        setRetryVersion((current) => current + 1);
    }, [cancelSelectAll]);
    const retryIfPending = useCallback(() => {
        if (refreshingRef.current || loadingMoreRef.current) retry();
    }, [retry]);

    const selectAllMatching = useCallback(() => selectAll((signal) => listTabularReviewIds(projectId, {
        search: search || undefined,
        workspace,
        scope,
        ownerUserId,
        signal,
    })), [ownerUserId, projectId, scope, search, selectAll, workspace]);

    return {
        reviews,
        setReviews,
        loading,
        loadingMore,
        hasMore,
        error,
        loadMoreError,
        loadMore,
        retry,
        retryIfPending,
        selectedReviewIds,
        setSelectedReviewIds,
        selectAllMatching,
        selectingAll,
        getReviewOwnerId,
    };
}
