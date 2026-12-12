import type { Db } from "./tabular.shared";

export type CellPosition = { row_id: string; column_index: number };

/** All writers, including generation repairing a missing cell, use one DB lock. */
export async function syncCellsForReviewRows(db: Db, reviewId: string): Promise<void> {
    const { error } = await db.rpc("sync_tabular_cells", { p_review_id: reviewId });
    if (error) throw new Error(error.message);
}

/** A stale claim fails before a model call can overwrite another run's answer. */
export async function claimMissingCells(
    db: Db,
    reviewId: string,
    generationId: string | null,
    cells: CellPosition[],
    status: "pending" | "generating",
): Promise<(CellPosition & { id: string })[]> {
    const { data, error } = await db.rpc("claim_missing_tabular_cells", {
        p_review_id: reviewId,
        p_generation_id: generationId,
        p_cells: cells,
        p_generating: status === "generating",
    });
    if (error) throw new Error(error.message);
    if (!Array.isArray(data) || data.length !== cells.length)
        throw new Error("Incomplete generation claim");
    return data;
}
