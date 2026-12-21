import type { FilterState } from "@hikoo-core/ai-weaver-ui/react";
import type { WorkspaceDetailData, WorkspaceListItem } from "./library-types.js";

const SELF_WRITE_TTL_MS = 1500;

export function readWorkspaceRelayCount(ws?: { relayThreadCount?: number } | null): number {
  const n = ws?.relayThreadCount;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function formatWorkspaceRelayBadge(
  ws: { relayThreadCount?: number } | null | undefined,
  formatLabel: (count: number) => string,
): string | null {
  const count = readWorkspaceRelayCount(ws);
  return count > 0 ? formatLabel(count) : null;
}

export function resolveUnregisterConfirmText(
  target: { rootMissing?: boolean; relayThreadCount?: number } | null | undefined,
  copy: {
    missing: string;
    plain: string;
    withRelays: (count: number) => string;
  },
): string {
  if (target?.rootMissing) return copy.missing;
  const count = readWorkspaceRelayCount(target);
  return count > 0 ? copy.withRelays(count) : copy.plain;
}

export function workspaceStatusKey(item: WorkspaceListItem): "missing" | "active" | "idle" {
  if (item.rootMissing) return "missing";
  if ((item.activeSessionCount ?? 0) > 0) return "active";
  return "idle";
}

export function computeWorkspaceFilterCounts(entries: readonly WorkspaceListItem[]): {
  bound: number;
  plain: number;
  active: number;
  idle: number;
  missing: number;
  autoCow: number;
  copyCow: number;
  tagOptions: Array<{ value: string; label: string; count: number }>;
} {
  let bound = 0;
  let plain = 0;
  let active = 0;
  let idle = 0;
  let missing = 0;
  let autoCow = 0;
  let copyCow = 0;
  const tagCounts = new Map<string, number>();
  for (const item of entries) {
    if (item.group) bound += 1;
    else plain += 1;
    const st = workspaceStatusKey(item);
    if (st === "active") active += 1;
    else if (st === "missing") missing += 1;
    else idle += 1;
    if (item.cowPolicy === "copy") copyCow += 1;
    else autoCow += 1;
    const seen = new Set<string>();
    for (const rawTag of item.userTags ?? []) {
      const tag = rawTag.trim();
      if (!tag || seen.has(tag)) continue;
      seen.add(tag);
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const tagOptions = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"))
    .map(([tag, count]) => ({ value: tag, label: tag, count }));
  return { bound, plain, active, idle, missing, autoCow, copyCow, tagOptions };
}

export function filterAndSortWorkspaces(
  entries: readonly WorkspaceListItem[],
  filter: FilterState,
  showArchived: boolean,
): { filtered: WorkspaceListItem[]; archivedHiddenMatches: number } {
  const q = filter.query.trim().toLowerCase();
  const groups = filter.values.group ?? [];
  const selectedTags = filter.values.tags ?? [];
  const statuses = filter.values.status ?? [];
  const cows = filter.values.cow ?? [];
  let archivedHiddenMatches = 0;
  const matchesCriteria = (w: WorkspaceListItem) => {
    if (groups.length > 0 && !groups.includes(w.group ? "bound" : "plain")) return false;
    if (selectedTags.length > 0 && !selectedTags.some((tag) => (w.userTags ?? []).includes(tag))) return false;
    if (statuses.length > 0 && !statuses.includes(workspaceStatusKey(w))) return false;
    if (cows.length > 0 && !cows.includes(w.cowPolicy === "copy" ? "copy" : "auto")) return false;
    if (!q) return true;
    return `${w.name} ${w.id} ${w.rootPath} ${w.description ?? ""} ${w.group?.name ?? ""} ${(w.userTags ?? []).join(" ")}`
      .toLowerCase()
      .includes(q);
  };
  const filtered: WorkspaceListItem[] = [];
  for (const w of entries) {
    if (!matchesCriteria(w)) continue;
    if (w.archived && !showArchived) {
      archivedHiddenMatches += 1;
      continue;
    }
    filtered.push(w);
  }
  const sort = filter.sort ?? "name";
  filtered.sort((a, b) => {
    const archDiff = Number(Boolean(a.archived)) - Number(Boolean(b.archived));
    if (archDiff !== 0) return archDiff;
    if (sort === "repos") return (b.repoCount ?? 0) - (a.repoCount ?? 0) || a.name.localeCompare(b.name);
    if (sort === "worktrees") return (b.worktreeCount ?? 0) - (a.worktreeCount ?? 0) || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name);
  });
  return { filtered, archivedHiddenMatches };
}

export function markSelfWriteToken(map: Map<string, number[]>, key: string): void {
  const now = Date.now();
  const list = (map.get(key) ?? []).filter((exp) => exp > now);
  list.push(now + SELF_WRITE_TTL_MS);
  map.set(key, list);
}

export function consumeSelfWriteToken(map: Map<string, number[]>, key: string): boolean {
  const now = Date.now();
  const list = (map.get(key) ?? []).filter((exp) => exp > now);
  if (list.length === 0) {
    map.delete(key);
    return false;
  }
  list.shift();
  if (list.length === 0) map.delete(key);
  else map.set(key, list);
  return true;
}

export function patchWorkspaceListEntries(
  prev: WorkspaceListItem[],
  nextDetail: WorkspaceDetailData,
): WorkspaceListItem[] {
  return prev.map((item) =>
    item.id === nextDetail.id
      ? {
          ...item,
          name: nextDetail.name,
          rootPath: nextDetail.rootPath,
          relayThreadCount: readWorkspaceRelayCount(nextDetail),
          description: nextDetail.workspace.description,
          archived: nextDetail.archived,
          userTags: nextDetail.userTags,
          cowPolicy: nextDetail.workspace.cowPolicy ?? "auto",
          repoCount: nextDetail.workspace.repos.length,
          worktreeCount: nextDetail.worktrees.length,
          activeSessionCount: nextDetail.activeSessions.length,
          group: nextDetail.group,
          rootMissing: Boolean(nextDetail.rootMissing),
          historianMode: nextDetail.historianEffective?.mode,
          historianEnabled: Boolean(
            nextDetail.historianEffective?.config.enabled ?? nextDetail.workspace.historian?.enabled,
          ),
          historianIdentityId:
            nextDetail.historianEffective?.config.identityId ?? nextDetail.workspace.historian?.identityId,
          historianHarnessId:
            nextDetail.historianEffective?.config.harnessId ?? nextDetail.workspace.historian?.harnessId,
        }
      : item,
  );
}

export function filterNamedCleanupAffectedRepos<T extends { relativePath?: string }>(
  affectedRepos: readonly T[] | undefined,
  itemRelativePath: string | undefined,
): T[] {
  return (affectedRepos ?? []).filter(
    (repo) => Boolean(repo.relativePath?.trim()) && repo.relativePath !== itemRelativePath,
  );
}

export function isAbsoluteFilesystemPath(value: string): boolean {
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(value.trim());
}

export function pathBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
}

export interface WorkspaceDetailValidationInput {
  idPrefix: string;
  pageConfigDirty: boolean;
  basicDirty: boolean;
  tagsDirty: boolean;
  reposDirty: boolean;
  portRangeDirty: boolean;
  nameIssue: "empty" | "too_long" | null;
  rootPathIssueMessage?: string;
  userTags: readonly string[];
  repos: readonly { uid: number; persistedId?: string; id: string; path: string }[];
  livePortRangeError?: string | null;
  reservedRepoIds: readonly string[];
  validateId: (
    value: string,
    opts: { required: boolean; existingIds: Set<string>; reservedIds?: readonly string[] },
  ) => { valid: boolean; message?: string };
  labels: {
    name: string;
    rootRebind: string;
    tags: string;
    repoId: string;
    repoPath: string;
    portRange: string;
  };
  messages: {
    nameRequired: string;
    nameTooLong: string;
    tagsOverLimit: string;
    tagsTooLong: string;
    repoPathRequired: string;
  };
}

export function shouldRefreshOverviewOnTabChange(
  prev: { id: string; subTab: string },
  next: { id: string; subTab: string; rootMissing?: boolean },
): boolean {
  return !next.rootMissing && next.subTab === "overview" && prev.id === next.id && prev.subTab !== "overview";
}

export function buildWorkspaceDetailValidationIssues(
  input: WorkspaceDetailValidationInput,
): Array<{ fieldId: string; tabId: "overview" | "branches" | "services"; label: string; message: string }> {
  if (!input.pageConfigDirty) return [];
  const cleanMsg = (msg: string) => msg.replace(/[。.]$/, "");
  const issues: Array<{ fieldId: string; tabId: "overview" | "branches" | "services"; label: string; message: string }> = [];
  if (input.basicDirty) {
    if (input.nameIssue === "empty") {
      issues.push({
        fieldId: `${input.idPrefix}-name`,
        tabId: "overview",
        label: input.labels.name,
        message: cleanMsg(input.messages.nameRequired),
      });
    } else if (input.nameIssue === "too_long") {
      issues.push({
        fieldId: `${input.idPrefix}-name`,
        tabId: "overview",
        label: input.labels.name,
        message: cleanMsg(input.messages.nameTooLong),
      });
    }
  }
  if (input.rootPathIssueMessage) {
    issues.push({
      fieldId: `${input.idPrefix}-root-path`,
      tabId: "overview",
      label: input.labels.rootRebind,
      message: cleanMsg(input.rootPathIssueMessage),
    });
  }
  if (input.tagsDirty) {
    if (input.userTags.length > 32) {
      issues.push({
        fieldId: `${input.idPrefix}-tags`,
        tabId: "overview",
        label: input.labels.tags,
        message: cleanMsg(input.messages.tagsOverLimit),
      });
    } else if (input.userTags.some((tag) => tag.length > 40)) {
      issues.push({
        fieldId: `${input.idPrefix}-tags`,
        tabId: "overview",
        label: input.labels.tags,
        message: cleanMsg(input.messages.tagsTooLong),
      });
    }
  }
  if (input.reposDirty) {
    const seenIds = new Set<string>();
    for (const row of input.repos) {
      const isLegacySelf = row.persistedId !== undefined && row.id.trim() === row.persistedId;
      const idCheck = input.validateId(row.id, {
        required: true,
        existingIds: seenIds,
        reservedIds: isLegacySelf ? undefined : input.reservedRepoIds,
      });
      if (!idCheck.valid && idCheck.message) {
        issues.push({
          fieldId: `${input.idPrefix}-repo-id-${row.uid}`,
          tabId: "branches",
          label: input.labels.repoId,
          message: cleanMsg(idCheck.message.replace(/资源 ID/g, input.labels.repoId)),
        });
      } else {
        seenIds.add(row.id.trim());
      }
      if (!row.path.trim()) {
        issues.push({
          fieldId: `${input.idPrefix}-repo-path-${row.uid}`,
          tabId: "branches",
          label: input.labels.repoPath,
          message: cleanMsg(input.messages.repoPathRequired),
        });
      }
    }
  }
  if (input.portRangeDirty && input.livePortRangeError) {
    issues.push({
      fieldId: 'input[name="portRangeStart"]',
      tabId: "services",
      label: input.labels.portRange,
      message: cleanMsg(input.livePortRangeError),
    });
  }
  return issues;
}

