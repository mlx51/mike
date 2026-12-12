// Review-lifecycle services for the tabular module: the review record itself
// (list, create, detail, people, patch, delete) plus the row/cell scaffolding
// behind it — building a review's rows from its selected documents (grouped
// per document or per folder), rebuilding them when the selection changes, and
// reconciling the cell grid to the active column set.

import { isDeepStrictEqual } from "node:util";
import { reviewCellSnapshot } from "./tabular.cellSnapshots";
import { recordAudit } from "../../lib/audit";
import { chunkArray } from "../../lib/arrays";
import { queryFailureCause, selectAllByKey, selectInBatches } from "../../lib/batchedQuery";
import { walkFolderGraph } from "../../lib/folderTree";
import type { TabularReviewHistoryStatus } from "@mike/contracts";
import {
    checkProjectAccess,
    creatorScopedAllowed,
    ensureReviewAccess,
    filterAccessibleDocumentIds,
    normalizeEmail,
    resolveContentOrgId,
    resolveStandaloneOrgId,
} from "../../lib/access";
import { teamOrgIdOf } from "../../lib/personalOrgs";
import {
    DOCUMENT_WORKSPACE_MISMATCH_CODE,
    DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
    findDocumentsOutsideWorkspace,
} from "../../lib/documentWorkspace";
import { can, type ProjectRole } from "../../lib/permissions";
import { loadCreatorProfiles, loadProfileUsersByEmail } from "../../lib/userLookup";
import { type WorkspaceFilter } from "../../lib/workspace";
import {
    deleteContentGrant,
    listContentGrants,
    upsertContentGrant,
    type ContentAccessGrant,
} from "../../lib/contentAccess";
import {
    listContentPeople,
    type ResourcePeopleResult,
} from "../../lib/resourcePeople";
import { attachActiveVersionPaths } from "../../lib/documentVersions";
import { TABULAR_MODEL_REQUIRED_DETAIL } from "../../lib/modelSelection";
import { failure, internalFailure } from "../../lib/serviceResult";
import {
    buildTabularReviewIdsOverviewRpcArgs,
    buildTabularReviewsOverviewRpcArgs,
    type TabularReviewScope,
} from "./tabular.overview";
import {
    fetchSourceDocuments,
    filterReadableReviewRows,
    loadReviewRows,
    type ReviewRow,
    type SourceDocument,
} from "./tabular.rows";
import {
    isReviewGenerationRunning,
    modelFailure,
    parseCellContent,
    statusFailure,
    validateSelectedModel,
    type Db,
    type TabularFailure,
    type TabularResult,
} from "./tabular.shared";

export type DocumentGrouping = "document" | "folder";

export function normalizeGrouping(value: unknown): DocumentGrouping {
    return value === "folder" ? "folder" : "document";
}

function buildFolderPathMap(
    folders: {
        id: string;
        name: string;
        parent_folder_id: string | null;
    }[],
): Map<string, string> {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const paths = new Map<string, string>();
    const resolve = (id: string): string => {
        const existing = paths.get(id);
        if (existing) return existing;
        const folder = byId.get(id);
        if (!folder) return "Unknown folder";
        const path = folder.parent_folder_id
            ? `${resolve(folder.parent_folder_id)} / ${folder.name}`
            : folder.name;
        paths.set(id, path);
        return path;
    };
    for (const folder of folders) resolve(folder.id);
    return paths;
}

type FolderRow = {
    id: string;
    name: string;
    parent_folder_id: string | null;
    project_id?: string | null;
};

/**
 * Path labels for the folders `docs` sit in. Only those folders and their
 * ancestors are read (one batched round trip per tree level), not every
 * folder of every source project and the caller's whole library. The scope
 * is unchanged: project folders must belong to a source document's project,
 * library folders to the caller.
 */
async function getFolderPathMaps(
    db: Db,
    userId: string,
    docs: SourceDocument[],
): Promise<{
    project: Map<string, string>;
    library: Map<string, string>;
}> {
    const projectIds = new Set(
        docs.map((doc) => doc.project_id).filter((id): id is string => !!id),
    );
    const [projectFolders, libraryFolders] = await Promise.all([
        walkFolderGraph<FolderRow>(
            docs.filter((doc) => doc.project_id).map((doc) => doc.folder_id),
            async (ids) =>
                (
                    await selectInBatches<FolderRow>("project folder paths", ids, (batch) =>
                        db
                            .from("project_subfolders")
                            .select("id, name, parent_folder_id, project_id")
                            .in("id", batch),
                    )
                ).filter((folder) => projectIds.has(folder.project_id ?? "")),
            (folder) => [folder.parent_folder_id],
        ),
        walkFolderGraph<FolderRow>(
            docs.map((doc) => doc.library_folder_id),
            (ids) =>
                selectInBatches<FolderRow>("library folder paths", ids, (batch) =>
                    db
                        .from("library_folders")
                        .select("id, name, parent_folder_id")
                        .eq("user_id", userId)
                        .in("id", batch),
                ),
            (folder) => [folder.parent_folder_id],
        ),
    ]);
    return {
        project: buildFolderPathMap(projectFolders),
        library: buildFolderPathMap(libraryFolders),
    };
}

type RowInput = {
    label: string;
    row_type: "document" | "folder";
    folder_id: string | null;
    library_folder_id: string | null;
    document_id: string | null;
    sourceIds: string[];
};

/** The row a document belongs to under `grouping`: its folder's, or its own. */
function rowKeyOf(
    grouping: DocumentGrouping,
    item: { id?: string; folder_id?: string | null; library_folder_id?: string | null },
    documentId: string | null,
): string {
    if (grouping === "folder" && item.folder_id) return `project:${item.folder_id}`;
    if (grouping === "folder" && item.library_folder_id)
        return `library:${item.library_folder_id}`;
    return `document:${documentId}`;
}

/** Group fetched documents into row inputs (one per document or folder). */
async function buildRowInputs(
    db: Db,
    userId: string,
    docs: SourceDocument[],
    grouping: DocumentGrouping,
): Promise<RowInput[]> {
    const groups = new Map<string, SourceDocument[]>();
    for (const doc of docs) {
        const key = rowKeyOf(grouping, doc, doc.id);
        const group = groups.get(key);
        if (group) group.push(doc);
        else groups.set(key, [doc]);
    }
    const needsPaths = [...groups.keys()].some((key) => !key.startsWith("document:"));
    const folderPaths = needsPaths
        ? await getFolderPathMaps(db, userId, docs)
        : { project: new Map<string, string>(), library: new Map<string, string>() };
    const inputs: RowInput[] = [];
    for (const [key, group] of groups) {
        const [first] = group;
        if (key.startsWith("document:")) {
            inputs.push({
                label: first.filename,
                row_type: "document",
                folder_id: null,
                library_folder_id: null,
                document_id: first.id,
                sourceIds: [first.id],
            });
            continue;
        }
        const folder_id = key.startsWith("project:") ? first.folder_id ?? null : null;
        const library_folder_id = folder_id ? null : first.library_folder_id ?? null;
        const label = folder_id
            ? folderPaths.project.get(folder_id)
            : library_folder_id
              ? folderPaths.library.get(library_folder_id)
              : null;
        inputs.push({
            label: label ?? "Unknown folder",
            row_type: "folder",
            folder_id,
            library_folder_id,
            document_id: null,
            sourceIds: group.map((doc) => doc.id),
        });
    }
    return inputs;
}

/** Prepare a complete plan before entering the write transaction. Keep identity
 * only when both the grouping key and the exact set of sources still match.
 * Deleting a row also deletes every paid-for cell attached to it. */
async function planReviewRows(
    db: Db,
    userId: string,
    selected: string[],
    grouping: DocumentGrouping,
    previous: ReviewRow[],
) {
    const documents = await fetchSourceDocuments(db, selected);
    const inputs = await buildRowInputs(db, userId, documents, grouping);
    const candidates = new Map(previous.map((row) => [
        rowKeyOf(grouping, row, row.document_id), row,
    ]));
    return inputs.sort((a, b) => a.label.localeCompare(b.label)).map(({ sourceIds, ...row }, position) => {
        const existing = candidates.get(rowKeyOf(grouping, row, row.document_id));
        const sources = new Set(existing?.source_document_ids);
        const retain = existing && existing.row_type === row.row_type &&
            sources.size === sourceIds.length && sourceIds.every(id => sources.has(id));
        return retain ? { keep: existing.id, position } : { ...row, sources: sourceIds, position };
    });
}

function selectedDocuments(rows: ReviewRow[]) {
    return [...new Set(rows.flatMap(row => row.source_document_ids ?? []))];
}

function validColumnIndexes(columns: unknown): boolean {
    if (!Array.isArray(columns)) return false;
    const indexes = columns.map((column) => column?.index);
    return indexes.every((i) => Number.isInteger(i) && i >= -2147483648 && i <= 2147483647)
        && new Set(indexes).size === indexes.length;
}

// ---------------------------------------------------------------------------
// Review CRUD
// ---------------------------------------------------------------------------
//
// The endpoints below own the review record itself: the two overview listings,
// create, detail, the people roster, patch and delete. Each takes an explicit
// `db` and returns a typed result; the route only maps that result onto a
// status code.

export async function getTabularReviewHistoryStatuses(
    db: Db,
    userId: string,
    userEmail: string | undefined,
    reviewIds: string[],
): Promise<TabularResult<TabularReviewHistoryStatus[]>> {
    const { data, error } = await db.rpc("get_tabular_review_history_status", {
        p_user_id: userId,
        p_user_email: userEmail?.trim().toLowerCase() ?? null,
        p_review_ids: reviewIds,
    });
    if (error) return internalFailure(error);
    return { ok: true, data: data ?? [] };
}

export type ListReviewsFilters = {
    userId: string;
    userEmail: string | undefined;
    projectIdFilter: string | null;
    scope: TabularReviewScope;
    pagination: { limit: number; offset: number };
    searchTerm: string | null;
    sort: { key: string; direction: string };
    workspace?: WorkspaceFilter;
    includeStatus?: boolean;
    ownerUserIdFilter?: string | null;
};

export async function listTabularReviews(
    db: Db,
    filters: ListReviewsFilters,
): Promise<TabularResult<unknown[]>> {
    const rpcArgs = buildTabularReviewsOverviewRpcArgs(filters);
    const { data, error } = await db.rpc(
        "get_tabular_reviews_overview",
        rpcArgs,
    );
    if (error) return internalFailure(error);
    const reviews = (data ?? []) as {
        id: string;
        project_id?: string | null;
        project_name?: string | null;
        user_id?: string | null;
        owner_display_name?: string | null;
        owner_profile_photo?: string | null;
    }[];
    // Both review lists show a Creator column with each creator's name and photo.
    const profileByUserId = await loadCreatorProfiles(db, reviews);
    for (const review of reviews) {
        if (!review.user_id) continue;
        const profile = profileByUserId.get(review.user_id);
        review.owner_display_name = profile?.display_name ?? null;
        review.owner_profile_photo = profile?.profile_photo ?? null;
    }
    if (filters.includeStatus && reviews.length) {
        // Only resolve projects from this authorized page, including those
        // outside the sidebar's independently paginated Recent Projects list.
        const projectIds = [...new Set(reviews.flatMap(review => review.project_id ? [review.project_id] : []))];
        if (projectIds.length) {
            const { data: projects, error: projectError } = await db
                .from("projects")
                .select("id, name")
                .in("id", projectIds);
            if (projectError) return internalFailure(projectError);
            const names = new Map((projects ?? []).map(project => [project.id, project.name]));
            for (const review of reviews) {
                review.project_name = review.project_id ? names.get(review.project_id) ?? null : null;
            }
        }
        const result = await getTabularReviewHistoryStatuses(
            db, filters.userId, filters.userEmail, reviews.map(review => review.id),
        );
        if (!result.ok) return result;
        const byId = new Map(result.data.map(status => [status.id, status]));
        return { ok: true, data: reviews.map(review => ({ ...review, ...byId.get(review.id) })) };
    }
    return { ok: true, data: reviews };
}

export type ReviewCreator = {
    user_id: string;
    display_name: string | null;
    email: null;
    profile_photo: string | null;
};

/**
 * Everyone who created a review in a project, for its Creator filter. Every
 * project review inherits the project's access, so a caller who can open the
 * project can see each of these rows and therefore who made them.
 */
export async function listProjectReviewCreators(
    db: Db,
    args: { projectId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<ReviewCreator[]>> {
    const access = await checkProjectAccess(
        args.projectId,
        args.userId,
        args.userEmail,
        db,
    );
    if (!access.ok) return failure("not_found", "Project not found");
    let rows: { user_id: string }[];
    try {
        rows = await selectAllByKey<{ id: string; user_id: string }>("review creators", () =>
            db.from("tabular_reviews")
                .select("id, user_id")
                .eq("project_id", args.projectId)
                .not("user_id", "is", null),
        );
    } catch (error) {
        return internalFailure(queryFailureCause(error));
    }
    const profileByUserId = await loadCreatorProfiles(db, rows);
    const creators = [...new Set(rows.map((row) => row.user_id))].map(
        (userId) => ({
            user_id: userId,
            display_name: profileByUserId.get(userId)?.display_name ?? null,
            email: null,
            profile_photo: profileByUserId.get(userId)?.profile_photo ?? null,
        }),
    );
    return { ok: true, data: creators };
}

// PostgREST enforces its own row cap on every RPC response (db-max-rows),
// independent of anything the caller asks for, and truncates silently
// (206 + a shorter array, no error) rather than failing. So this pages through
// the RPC itself — server-side, same-datacenter round trips — until a page
// comes back empty, rather than trusting one call to return everything.
const TABULAR_REVIEW_IDS_PAGE_SIZE = 1000;
const TABULAR_REVIEW_IDS_MAX_PAGES = 200; // guards a runaway loop, not a product limit

export type ReviewIdRow = { id: string; user_id: string };

export async function listTabularReviewIds(
    db: Db,
    filters: {
        userId: string;
        userEmail: string | undefined;
        projectIdFilter: string | null;
        scope: TabularReviewScope;
        searchTerm: string | null;
        workspace?: WorkspaceFilter;
        ownerUserIdFilter?: string | null;
    },
): Promise<TabularResult<ReviewIdRow[]>> {
    const ids: ReviewIdRow[] = [];
    let afterId: string | null = null;
    for (let page = 0; page < TABULAR_REVIEW_IDS_MAX_PAGES; page++) {
        const rpcArgs = buildTabularReviewIdsOverviewRpcArgs({
            ...filters,
            pagination: { limit: TABULAR_REVIEW_IDS_PAGE_SIZE, afterId },
        });
        const { data, error } = await db.rpc(
            "get_tabular_review_ids_overview_after",
            rpcArgs,
        );
        if (error) return internalFailure(error);

        const rows = (data ?? []) as ReviewIdRow[];
        if (rows.length === 0) return { ok: true, data: ids };
        ids.push(...rows);
        afterId = rows[rows.length - 1].id;
    }
    return internalFailure(new Error("Review ID scan exceeded its page limit"));
}

export type CreateReviewInput = {
    userId: string;
    userEmail: string | undefined;
    title?: string;
    document_ids: string[];
    columns_config: { index: number; name: string; prompt: string }[];
    skill_id?: string;
    project_id?: string;
    org_id?: unknown;
    document_grouping?: DocumentGrouping;
    model?: unknown;
};

/** Create an authorized review, returning lookup failures before any review is saved. */
export async function createTabularReview(
    db: Db,
    input: CreateReviewInput,
): Promise<TabularResult<Record<string, unknown>>> {
    const {
        userId,
        userEmail,
        title,
        document_ids,
        columns_config,
        skill_id,
        project_id,
        org_id,
        document_grouping,
        model,
    } = input;

    if (typeof model !== "string" || !model.trim()) {
        return statusFailure(400, {
            code: "model_required",
            detail: TABULAR_MODEL_REQUIRED_DETAIL,
        });
    }

    if (!validColumnIndexes(columns_config))
        return failure("validation", "Column indexes must be unique integers.");

    // The project is checked before the model: it decides whose keys the
    // review runs on (its organization's, when it has one).
    let projectOrgId: string | null = null;
    if (project_id) {
        // Creating a review inside a project contributes content to it.
        const access = await checkProjectAccess(
            project_id,
            userId,
            userEmail,
            db,
        );
        // A Viewer can open the project, so "not found" would be a lie; the
        // read-only tier gets a refusal that names itself.
        if (!access.ok) return failure("not_found", "Project not found");
        if (!can(access.projectRole, "content.edit"))
            return failure(
                "forbidden",
                "You do not have permission to write in this project.",
            );
        projectOrgId = access.project.org_id ?? null;
    }

    // A review started on its own belongs to the workspace it was started
    // in: the organization the client names, or Personal when it names none.
    // Inside a project the project decides, and `org_id` is not consulted.
    let standaloneOrgId: string | null = null;
    if (!project_id) {
        const standalone = await resolveStandaloneOrgId(db, {
            userId,
            orgId: org_id,
        });
        if (!standalone.ok) return failure("validation", standalone.detail);
        standaloneOrgId = standalone.orgId;
    }

    const selectedModel = await validateSelectedModel(
        model,
        userId,
        db,
        project_id ? projectOrgId : standaloneOrgId,
    );
    if (!selectedModel.ok) return modelFailure(selectedModel);
    let allowedDocumentIds: string[];
    try {
        allowedDocumentIds = Array.isArray(document_ids)
            ? await filterAccessibleDocumentIds(document_ids, userId, userEmail, db)
            : [];
    } catch (error) {
        return internalFailure(error);
    }
    const grouping = normalizeGrouping(document_grouping);
    // Project reviews inherit their project's organization as tenant
    // provenance.
    const resolvedOrg = project_id
        ? await resolveContentOrgId(db, { projectId: project_id })
        : ({ ok: true, orgId: standaloneOrgId } as const);
    if (!resolvedOrg.ok) return internalFailure(resolvedOrg.detail);
    // A review is built from documents in its own workspace. Refused rather
    // than dropped: a review that quietly came out with fewer rows than were
    // chosen would look like a fault.
    try {
        const outside = await findDocumentsOutsideWorkspace(
            db,
            allowedDocumentIds,
            resolvedOrg.orgId,
        );
        if (outside.length > 0)
            return failure(
                "validation",
                DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
                DOCUMENT_WORKSPACE_MISMATCH_CODE,
            );
    } catch (error) {
        return internalFailure(error);
    }
    const patch = {
        user_id: userId,
        title: title ?? null,
        model: selectedModel.model,
        columns_config,
        document_ids: [...new Set(allowedDocumentIds)],
        project_id: project_id ?? null,
        skill_id: skill_id ?? null,
        document_grouping: grouping,
        org_id: resolvedOrg.orgId,
    };
    let review;
    try {
        // An empty selection has no dependent writes.
        const { data, error } = patch.document_ids.length
            ? await db.rpc("save_tabular_selection", {
                p_review_id: null, p_expected_updated_at: null, p_patch: patch,
                p_rows: await planReviewRows(db, userId, patch.document_ids, grouping, []),
            })
            : await db.from("tabular_reviews").insert(patch).select("*").single();
        if (error?.code === "PT409")
            return statusFailure(409, { detail: "The selected documents changed. Reload before creating the review." });
        if (error || !data) return internalFailure(error ?? new Error("Review create returned no data"));
        review = data;
    } catch (error) {
        return internalFailure(error);
    }

    void recordAudit(db, {
        userId,
        userEmail,
        action: "tabular.created",
        orgId: resolvedOrg.orgId,
        title: (review as { title?: string | null }).title ?? null,
        surface: "tabular",
        projectId: project_id ?? null,
        reviewId: (review as { id: string }).id,
        model: selectedModel.model,
    });
    return {
        ok: true,
        data: {
            ...(review as Record<string, unknown>),
            is_owner: true,
            access_role: "owner",
        },
    };
}

export type ReviewDetail = {
    review: Record<string, unknown>;
    cells: Record<string, unknown>[];
    cell_revision?: string;
    removed_cell_ids?: string[];
    rows: ReviewRow[];
    documents: Record<string, unknown>[];
};

/** Load an accessible review with rows, cells and metadata limited to readable sources. */
export async function getTabularReviewDetail(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined; cellRevision?: string },
): Promise<TabularResult<ReviewDetail>> {
    const { reviewId, userId, userEmail } = args;

    const { data: review, error } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (error || !review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok) return failure("not_found", "Review not found");

    let allRows: ReviewRow[];
    try {
        allRows = await loadReviewRows(db, reviewId);
    } catch (loadError) {
        return internalFailure(loadError);
    }
    const allDocIds = selectedDocuments(allRows);
    // Review access says who may open the grid, not whose documents they may
    // read. Rows, cells, and document metadata are narrowed to the caller's
    // own document access (see filterReadableReviewRows).
    let rows: ReviewRow[];
    let readableDocumentIds: Set<string>;
    try {
        ({ rows, readableDocumentIds } = await filterReadableReviewRows(
            db,
            allRows,
            allDocIds,
            userId,
            userEmail,
        ));
    } catch (lookupError) {
        return internalFailure(lookupError);
    }
    const visibleRowIds = new Set(rows.map((row) => row.id));
    let snapshot: Awaited<ReturnType<typeof reviewCellSnapshot>>;
    try {
        snapshot = await reviewCellSnapshot(db, reviewId, userId, visibleRowIds, args.cellRevision);
    } catch (error) {
        return internalFailure(error);
    }
    const docIds = allDocIds.filter((id) => readableDocumentIds.has(id));
    const docs: {
        id: string;
        current_version_id?: string | null;
    }[] = [];
    for (const batch of chunkArray([...new Set(docIds)], 50)) {
        const { data, error: documentError } = await db
            .from("documents")
            .select("*")
            .in("id", batch);
        if (documentError) return internalFailure(documentError);
        const batchDocs = data ?? [];
        await attachActiveVersionPaths(db, batchDocs);
        docs.push(...batchDocs);
    }
    const clientReview = { ...review };
    delete clientReview.active_generation_id;
    delete clientReview.generation_lease_expires_at;

    return {
        ok: true,
        data: {
            review: {
                ...clientReview,
                document_ids: docIds,
                is_owner: access.isCreator,
                access_role: access.projectRole,
                is_running: isReviewGenerationRunning(review),
            },
            ...snapshot,
            cells: snapshot.cells
                .map((cell) => ({
                    ...cell,
                    content: parseCellContent(cell.content),
                })),
            rows,
            documents: docs as unknown as Record<string, unknown>[],
        },
    };
}

/** A review row as the access/people endpoints need it. */
type ReviewAccessRow = {
    id: string;
    user_id: string | null;
    project_id: string | null;
    org_id?: string | null;
};

export type ReviewPeople = Extract<ResourcePeopleResult, { ok: true }>;

export async function getTabularReviewPeople(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<ReviewPeople>> {
    const { reviewId, userId, userEmail } = args;

    const { data: review } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, org_id")
        .eq("id", reviewId)
        .single();
    if (!review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok) return failure("not_found", "Review not found");

    const people = await listContentPeople(
        db,
        "tabular_review",
        review as ReviewAccessRow,
    );
    if (!people.ok) return internalFailure(people.detail);
    return { ok: true, data: people };
}

// ---------------------------------------------------------------------------
// Direct access grants
// ---------------------------------------------------------------------------
//
// The trio behind GET/POST /:reviewId/access and DELETE
// /:reviewId/access/:email. All three share one preamble — load the review,
// derive the caller's role, and refuse anyone below `access.manage` — so it
// lives in a helper rather than being restated (and drifting) three times.

export type ReviewAccessSummary = {
    scope: "project" | "direct";
    inherited_from_project_id?: string;
    org_id: string | null;
    access_role: ProjectRole;
    grants: ContentAccessGrant[];
};

async function ensureReviewAccessManager(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<
    | { ok: true; review: ReviewAccessRow; projectRole: ProjectRole }
    | TabularFailure
> {
    const { data: review } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, org_id")
        .eq("id", args.reviewId)
        .maybeSingle();
    if (!review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(
        review,
        args.userId,
        args.userEmail,
        db,
    );
    if (!access.ok) return failure("not_found", "Review not found");
    if (!can(access.projectRole, "access.manage"))
        return failure(
            "forbidden",
            "Only a review owner can change who has access.",
        );
    return {
        ok: true,
        review: review as ReviewAccessRow,
        projectRole: access.projectRole,
    };
}

/** Role-aware direct grants, admin-only. */
export async function getTabularReviewAccess(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<ReviewAccessSummary>> {
    const gate = await ensureReviewAccessManager(db, args);
    if (!gate.ok) return gate;
    const { review, projectRole } = gate;
    if (review.project_id)
        return {
            ok: true,
            data: {
                scope: "project",
                inherited_from_project_id: review.project_id,
                org_id: review.org_id ?? null,
                access_role: projectRole,
                grants: [],
            },
        };
    const listed = await listContentGrants(db, "tabular_review", args.reviewId);
    if (!listed.ok) return internalFailure(listed.detail);
    return {
        ok: true,
        data: {
            scope: "direct",
            // The organization whose members it can be shared with, or null
            // for a personal review, which can be shared with anyone.
            org_id: await teamOrgIdOf(db, review.org_id),
            access_role: projectRole,
            grants: listed.grants,
        },
    };
}

/** Grant or re-role one recipient on a standalone review. */
export async function grantTabularReviewAccess(
    db: Db,
    args: {
        reviewId: string;
        userId: string;
        userEmail: string | undefined;
        email: unknown;
        role: unknown;
    },
): Promise<TabularResult<ContentAccessGrant>> {
    const gate = await ensureReviewAccessManager(db, args);
    if (!gate.ok) return gate;
    if (gate.review.project_id)
        return failure(
            "conflict",
            "Project-owned reviews inherit access from their project.",
            "access_inherited",
        );
    const email = normalizeEmail(
        typeof args.email === "string" ? args.email : null,
    );
    if (email && normalizeEmail(args.userEmail) === email)
        return failure(
            "validation",
            "You cannot share a tabular review with yourself.",
        );
    if (args.role === "deny")
        return failure(
            "validation",
            "Deny is only available for organization members",
        );
    const { userById } = await loadProfileUsersByEmail(db, {
        userIds: gate.review.user_id ? [gate.review.user_id] : [],
        emails: [],
    });
    const result = await upsertContentGrant(db, {
        kind: "tabular_review",
        resourceId: args.reviewId,
        email: args.email,
        role: args.role,
        createdBy: args.userId,
        orgId: await teamOrgIdOf(db, gate.review.org_id),
        creatorEmail: gate.review.user_id
            ? userById.get(gate.review.user_id)?.email
            : null,
    });
    if (!result.ok) {
        if (result.kind === "validation")
            return failure("validation", result.detail);
        return internalFailure(result.detail);
    }
    await recordAudit(db, {
        userId: args.userId, userEmail: args.userEmail, reviewId: args.reviewId,
        action: "share.granted", detail: { role: result.grant.role },
    });
    return { ok: true, data: result.grant };
}

/** Revoke one recipient's direct grant. */
export async function revokeTabularReviewAccess(
    db: Db,
    args: {
        reviewId: string;
        userId: string;
        userEmail: string | undefined;
        email: string;
    },
): Promise<TabularResult<null>> {
    const gate = await ensureReviewAccessManager(db, args);
    if (!gate.ok) return gate;
    if (gate.review.project_id)
        return failure(
            "conflict",
            "Project-owned reviews inherit access from their project.",
            "access_inherited",
        );
    const result = await deleteContentGrant(db, {
        kind: "tabular_review",
        resourceId: args.reviewId,
        email: args.email,
    });
    if (!result.ok) return internalFailure(result.detail);
    if (!result.removed) return failure("not_found", "Access grant not found");
    await recordAudit(db, {
        userId: args.userId, userEmail: args.userEmail, reviewId: args.reviewId, action: "share.revoked",
    });
    return { ok: true, data: null };
}

/**
 * Apply authorized review settings while preserving sources hidden from editors.
 * Rebuild rows only for effective document-set or grouping changes, retaining
 * saved results for project moves and legacy duplicate-ID normalization.
 */
export async function updateTabularReview(
    db: Db,
    args: {
        reviewId: string;
        userId: string;
        userEmail: string | undefined;
        body: Record<string, unknown>;
    },
): Promise<TabularResult<Record<string, unknown>>> {
    const { reviewId, userId, userEmail, body } = args;

    if ("shared_with" in body)
        return failure(
            "validation",
            "shared_with is no longer supported; use the tabular review access endpoints.",
        );
    const updates: Record<string, unknown> = {};
    if (body.title != null) updates.title = body.title;
    const modelUpdateProvided = body.model !== undefined;
    const projectIdUpdateProvided = body.project_id !== undefined;
    const projectIdUpdate =
        body.project_id === null
            ? null
            : typeof body.project_id === "string" && body.project_id.trim()
              ? body.project_id.trim()
              : undefined;
    if (projectIdUpdateProvided && projectIdUpdate === undefined) {
        return failure(
            "validation",
            "project_id must be a non-empty string or null",
        );
    }

    const { data: existingReview, error: reviewError } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (reviewError || !existingReview)
        return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(
        existingReview,
        userId,
        userEmail,
        db,
    );
    if (!access.ok) return failure("not_found", "Review not found");
    // Every review write needs edit access, including moves and future fields.
    if (!can(access.projectRole, "content.edit")) {
        return failure(
            "forbidden",
            projectIdUpdateProvided
                ? "You do not have permission to move this review."
                : body.columns_config != null
                  ? "Only a review editor can change columns"
                  : "Only a review editor can change review settings",
        );
    }
    if (modelUpdateProvided) {
        const selectedModel = await validateSelectedModel(
            body.model,
            userId,
            db,
            existingReview.org_id ?? null,
        );
        if (!selectedModel.ok) return modelFailure(selectedModel);
        updates.model = selectedModel.model;
    }
    if (body.columns_config != null) {
        if (!validColumnIndexes(body.columns_config))
            return failure("validation", "Column indexes must be unique integers.");
        updates.columns_config = body.columns_config;
    }
    if (body.document_grouping != null) {
        if (
            body.document_grouping !== "document" &&
            body.document_grouping !== "folder"
        ) {
            return failure(
                "validation",
                "document_grouping must be document or folder",
            );
        }
        updates.document_grouping = body.document_grouping;
    }
    const selectionWrite = Array.isArray(body.document_ids) || body.document_grouping != null ||
        body.columns_config != null || projectIdUpdateProvided;
    let existingRows: ReviewRow[];
    try {
        existingRows = await loadReviewRows(db, reviewId);
    } catch (error) {
        return internalFailure(error);
    }
    const existingIds = selectedDocuments(existingRows);
    if (Array.isArray(body.document_ids)) {
        const requestedIds = body.document_ids;
        if (requestedIds.some((id) => typeof id !== "string"))
            return failure("validation", "document_ids must contain only strings");
        let readableIds: Set<string>;
        try {
            readableIds = new Set(await filterAccessibleDocumentIds(
                [...new Set([...existingIds, ...requestedIds as string[]])],
                userId,
                userEmail,
                db,
            ));
        } catch (error) {
            return internalFailure(error);
        }
        // Preserve sources hidden from a collaborating editor, even when the
        // picker only submits the documents that editor can see.
        // Sets, not nested includes(): document_ids has no cap, and the old
        // existing x requested scans were quadratic in the selection size.
        const requested = new Set(requestedIds as string[]);
        const existing = new Set(existingIds);
        updates.document_ids = [...new Set([
            ...existingIds.filter((id) => !readableIds.has(id) || requested.has(id)),
            ...(requestedIds as string[]).filter((id) => !existing.has(id) && readableIds.has(id)),
        ])];
    }
    if (projectIdUpdateProvided) {
        if (!creatorScopedAllowed(access, existingReview.user_id)) {
            return failure(
                "forbidden",
                "Only the review's creator can move a review",
            );
        }
        if (projectIdUpdate) {
            const projectAccess = await checkProjectAccess(
                projectIdUpdate,
                userId,
                userEmail,
                db,
            );
            if (!projectAccess.ok) {
                return failure("not_found", "Target project not found");
            }
            // A move also needs edit access at its destination.
            if (!can(projectAccess.projectRole, "content.edit")) {
                return failure(
                    "forbidden",
                    "You do not have permission to write in this project.",
                );
            }
        }
        updates.project_id = projectIdUpdate;
        // `tabular_reviews.org_id` is the organization the review belongs
        // to, read directly by the SQL access rule (review_access_role). In a
        // project it is a copy of the project's, so a move restamps it from
        // the destination.
        //
        // What belongs to a team organization stays in it. Taken out of its
        // project, such a review becomes a standalone review of the same
        // organization rather than its mover's personal property; and it
        // cannot be moved into a project somewhere else.
        const currentOrgId = await teamOrgIdOf(
            db,
            (existingReview.org_id as string | null | undefined) ?? null,
        );
        if (projectIdUpdate) {
            const movedOrg = await resolveContentOrgId(db, {
                projectId: projectIdUpdate,
            });
            if (!movedOrg.ok) return internalFailure(movedOrg.detail);
            if (currentOrgId && movedOrg.orgId !== currentOrgId)
                return failure(
                    "validation",
                    "This review belongs to an organization and can only be moved to a project in the same organization.",
                );
            updates.org_id = movedOrg.orgId;
        } else {
            updates.org_id = currentOrgId;
        }
    }

    // A review is built from documents in its own workspace. Documents it
    // already has are let through while it stays where it is — a review from
    // before this rule keeps working — but a move into another workspace
    // takes every document with it, so there all of them are looked at.
    if (Array.isArray(body.document_ids) || projectIdUpdateProvided) {
        try {
            const existingDocumentIds = existingIds;
            const nextDocumentIds =
                (updates.document_ids as string[] | undefined) ??
                existingDocumentIds;
            const currentOrgId = await teamOrgIdOf(
                db,
                (existingReview.org_id as string | null | undefined) ?? null,
            );
            const nextOrgId = projectIdUpdateProvided
                ? await teamOrgIdOf(db, updates.org_id as string | null)
                : currentOrgId;
            const moved = nextOrgId !== currentOrgId;
            const existingDocumentIdSet = new Set(existingDocumentIds);
            const toCheck = moved
                ? nextDocumentIds
                : nextDocumentIds.filter(
                      (id) => !existingDocumentIdSet.has(id),
                  );
            const outside = await findDocumentsOutsideWorkspace(
                db,
                toCheck,
                nextOrgId,
            );
            if (outside.length > 0)
                return failure(
                    "validation",
                    moved
                        ? "This review uses documents from the workspace it is in, so it cannot be moved to a project in another one."
                        : DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
                    DOCUMENT_WORKSPACE_MISMATCH_CODE,
                );
        } catch (error) {
            return internalFailure(error);
        }
    }

    // Leave a generation's timestamp alone for equivalent edits. A selection
    // also has to match the row sources: an outdated rollback copy may need
    // repair, but it must never determine which documents the review owns.
    if (Object.entries(updates).every(([key, value]) =>
        isDeepStrictEqual(value, existingReview[key]) &&
        (key !== "document_ids" || isDeepStrictEqual(value, existingIds)),
    )) return { ok: true, data: { ...existingReview, document_ids: existingIds } };

    try {
        if (selectionWrite) {
            const ids = (updates.document_ids as string[] | undefined) ?? existingIds;
            const next = new Set(ids);
            const regroup = body.document_grouping != null &&
                body.document_grouping !== existingReview.document_grouping;
            const replan = regroup || existingIds.length !== next.size || existingIds.some(id => !next.has(id));
            const { data, error } = await db.rpc("save_tabular_selection", {
                p_review_id: reviewId,
                p_expected_updated_at: existingReview.updated_at,
                p_patch: { ...updates, document_ids: ids },
                p_rows: replan ? await planReviewRows(
                    db, userId, ids,
                    normalizeGrouping(updates.document_grouping ?? existingReview.document_grouping),
                    regroup ? [] : existingRows,
                ) : null,
            });
            if (error?.code === "PT409")
                return statusFailure(409, { detail: "The review changed. Reload before saving again." });
            if (error || !data) return internalFailure(error ?? new Error("Review update returned no data"));
            return { ok: true, data };
        }
        updates.updated_at = new Date().toISOString();
        const { data, error } = await db.from("tabular_reviews").update(updates)
            .eq("id", reviewId).select("*").single();
        if (error || !data) return internalFailure(error ?? new Error("Review update returned no data"));
        return { ok: true, data: { ...data, document_ids: existingIds } };
    } catch (error) {
        return internalFailure(error);
    }
}

export async function deleteTabularReview(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<null>> {
    const { reviewId, userId, userEmail } = args;
    // container.delete keeps review deletion at the top of the ladder: the
    // review's own creator, or an admin of the project it lives in (who could
    // already delete the whole project, review included). The old
    // `.eq("user_id", userId)` filter made that project admin's DELETE a
    // silent 204 no-op — the row survived and the UI showed it again on the
    // next load. Resolving the role first also lets members and viewers learn
    // they were refused (403) instead of guessing at a 404.
    const { data: review, error: reviewError } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, org_id")
        .eq("id", reviewId)
        .single();
    if (reviewError || !review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok) return failure("not_found", "Review not found");
    if (!can(access.projectRole, "container.delete"))
        return failure(
            "forbidden",
            "You do not have permission to delete this review",
        );

    const { error } = await db
        .from("tabular_reviews")
        .delete()
        .eq("id", reviewId);
    if (error) return internalFailure(error);
    return { ok: true, data: null };
}
