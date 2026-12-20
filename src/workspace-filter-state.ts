/**
 * Pure state resolver for WorkspacesTab right-hand detail panel under active list filters.
 * Ensures clean 0-match filters clear stale unrelated detail while dirty edits stay mounted
 * (preserved behind an empty-filter overlay) so drafts are never silently lost.
 */
export interface WorkspacesFilterDetailInput<TDetail extends { id: string }> {
  createOpen: boolean;
  createToken: number;
  hasActiveFilter: boolean;
  filteredCount: number;
  editDirty: boolean;
  selected: string;
  detail: TDetail | undefined;
}

export interface WorkspacesFilterDetailState<TDetail extends { id: string }> {
  emptyFilteredResults: boolean;
  preserveDirtyDetail: boolean;
  effectiveSelected: string;
  effectiveDetail: TDetail | undefined;
  detailSwapKey: string;
}

export function resolveWorkspacesFilterDetailState<TDetail extends { id: string }>({
  createOpen,
  createToken,
  hasActiveFilter,
  filteredCount,
  editDirty,
  selected,
  detail,
}: WorkspacesFilterDetailInput<TDetail>): WorkspacesFilterDetailState<TDetail> {
  const emptyFilteredResults = !createOpen && hasActiveFilter && filteredCount === 0;
  const preserveDirtyDetail = Boolean(emptyFilteredResults && editDirty && detail);
  const effectiveSelected = emptyFilteredResults && !preserveDirtyDetail ? "" : selected;
  const effectiveDetail = emptyFilteredResults && !preserveDirtyDetail ? undefined : detail;
  const detailSwapKey = createOpen
    ? `create:${createToken}`
    : (effectiveDetail?.id ?? (emptyFilteredResults ? "empty-filter" : "empty"));
  return {
    emptyFilteredResults,
    preserveDirtyDetail,
    effectiveSelected,
    effectiveDetail,
    detailSwapKey,
  };
}
