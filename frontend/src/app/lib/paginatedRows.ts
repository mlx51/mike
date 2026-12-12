export function splitOverfetchedPage<T>(rows: T[], pageSize: number) {
    return {
        hasMore: rows.length > pageSize,
        rows: rows.slice(0, pageSize),
    };
}

/** Keep the first row for each id, even if an id repeats within this page. */
export function takeUnseenRows<T extends { id: string }>(seen: Set<string>, page: T[]) {
    return page.filter(({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

export function appendUniqueRows<T extends { id: string }>(
    current: T[],
    next: T[],
) {
    const existingIds = new Set(current.map((row) => row.id));
    return [...current, ...takeUnseenRows(existingIds, next)];
}

export function paginationError(value: unknown, fallback: string) {
    return value instanceof Error ? value : new Error(fallback);
}
