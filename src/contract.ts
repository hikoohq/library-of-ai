import {
  PLUGIN_MANIFEST_VERSION,
  PLUGIN_PROTOCOL_MAJOR,
  type CoreIdentityRef,
  type EffectiveHistorianConfig,
  type GlobalHistorianConfig,
  type HarnessCapabilities,
  type HistorianConfigMode,
  type KnowledgeEntryDetail,
  type KnowledgeEntrySummary,
  type KnowledgeTier,
  type PluginManifest,
  type SessionRecordSummary,
  type WorkspaceActiveSession,
  type SessionsListRecordsResult,
  type WorkspaceCleanupSummary,
  type WorkspaceCreateTargetInput,
  type WorkspaceTargetMode,
} from '@hikoo-core/ai-law-contracts';
export type { WorkspaceCleanupSummary, WorkspaceCreateTargetInput, WorkspaceInspectTargetsResult,
  WorkspaceOwnership, WorkspaceTargetMode } from '@hikoo-core/ai-law-contracts';
import type {
  WorkspaceCowPolicy,
  WorkspaceEntry,
  WorkspaceFile,
  WorkspaceHistorianConfig,
  WorkspaceRepo,
  WorkspaceRepoProvenance,
} from '@hikoo-core/ai-scroll-spec';

export const PLUGIN_ID = 'hikoo.library-of-ai';
export const PLUGIN_NAME = '工作区 · Workspaces';
export const PLUGIN_MANIFEST: PluginManifest = {
  manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR,
  id: PLUGIN_ID, name: PLUGIN_NAME, version: '0.1.8', kind: 'composite',
  description: 'Manage open workspaces, Git worktrees and safe exports.',
  privileges: ['harness', 'avatar'],
  capabilities: [{ name: 'workspaces', version: 1 }],
  entry: { module: './dist/index.js' }, ui: { entry: 'ui/index.html', title: PLUGIN_NAME, modes: ['embedded', 'standalone'] },
};

export type CowStrategy = 'cow' | 'copy';
export type CowMechanism = 'apfs-clonefile' | 'linux-reflink' | 'standard-copy';

export interface CowResult {
  path: string;
  strategy: CowStrategy;
  mechanism: CowMechanism;
  fallbackReason?: string;
}

export interface CloneResult extends CowResult {
  targetPath: string;
}

export interface WorktreeSourceCloneSummary {
  clonedCount: number;
  checkedOutCount?: number;
  strategy: CowStrategy;
  mechanism: CowMechanism;
  fallbackReason?: string;
}

export interface WorktreeCloneSummary {
  copied: string[];
  skipped: string[];
  strategy: CowStrategy;
  mechanism: CowMechanism;
  fallbackReason?: string;
}

export interface WorktreeCreateResult {
  path: string;
  sourceCloned?: WorktreeSourceCloneSummary;
  cloned?: WorktreeCloneSummary;
}

export interface Worktree {
  memberId: string;
  repoId: string;
  path: string;
  branch: string;
  commonDir: string;
  changes: string[];
  origin?: 'subagent';
}

export type WorktreeLaunchTree = Pick<Worktree, 'memberId' | 'repoId' | 'path' | 'branch' | 'origin'> & {
  changes?: string[];
};

export type ActiveSession = WorkspaceActiveSession;

export type ArtifactCategoryId = 'worktrees' | 'sandboxTmp' | 'buildArtifacts';

export interface ArtifactItem {
  id: string;
  label: string;
  path: string;
  bytes: number;
  detail?: string;
  reclaimable: boolean;
  blockedReason?: string;
  worktree?: { memberId: string; repoId: string; branch: string; dirtyCount: number };
}

export interface ArtifactCategory {
  id: ArtifactCategoryId;
  bytes: number;
  fileCount: number;
  dirCount: number;
  lastModified?: string;
  reclaimable: boolean;
  blockedReason?: string;
  items: ArtifactItem[];
}

export type WorkspaceSandboxInspect = NonNullable<WorkspaceFile['sandbox']> & {
  supported: boolean;
  platform: NodeJS.Platform;
  proxyEnforced: boolean;
  enabled: boolean;
  defaultWritePaths: string[];
  extraWritePaths: string[];
  cacheWritePaths: string[];
  reason?: string;
  seatCoverage?: Array<{
    memberId: string;
    memberName: string;
    engineLabel: string;
    targetId?: string;
    kind: 'cli' | 'desktop' | 'unknown';
    readOnly?: boolean;
    writeBoundaryProtected: boolean;
    reasonCode: 'enforced' | 'desktop_app' | 'adapter_unadapted' | 'platform_unsupported' | 'full_machine' | 'unresolved';
  }>;
};

export interface WorkspaceArtifactsInspect {
  workspaceId: string;
  categories: ArtifactCategory[];
  totalBytes: number;
  activeSessionCount: number;
  groupCompleted: boolean;
  tmpLink: { path: string; exists: boolean; valid: boolean; target?: string };
  externWorktrees: { repoId: string; branch?: string; path: string }[];
  sandbox: WorkspaceSandboxInspect;
}

export type ArtifactSkipKind = 'protected' | 'in_use' | 'permission' | 'failed';

export interface WorkspaceArtifactsCleanResult {
  freedBytes: number;
  removed: string[];
  skipped: { id: string; reason: string; kind?: ArtifactSkipKind }[];
  warnings: string[];
  tmpLinkRemoved: boolean;
}

export type WorkspaceRepoDetail = WorkspaceRepo & Partial<WorkspaceRepoProvenance>;

export interface WorkspaceFilesListInput {
  workspaceId: string;
  relativePath?: string;
  showHidden?: boolean;
  onlyChanged?: boolean;
  shallow?: boolean;
}

export interface WorkspaceFileReadInput {
  workspaceId: string;
  relativePath: string;
}

export interface WorkspaceFileRevealInput {
  workspaceId: string;
  relativePath?: string;
}

export interface WorkspaceFileRevealResponse {
  revealed: true;
}

export interface WorkspaceCleanupInspectInput {
  workspaceId: string;
}

export type WorkspaceFileGitStatus = 'M' | 'A' | 'D' | 'R' | 'U' | 'dirty';
export type WorkspaceFileReadonlyReason = 'HIKOO_INTERNAL' | 'GIT_INTERNAL' | 'TOO_LARGE' | 'SYMLINK' | 'BINARY';

export interface WorkspaceFileEntry {
  name: string;
  relativePath: string;
  kind: 'file' | 'dir' | 'symlink';
  size: number;
  sizePartial?: boolean;
  mtime: string;
  hidden?: boolean;
  protected?: boolean;
  isCloned?: boolean;
  isGitRepo?: boolean;
  gitStatus?: WorkspaceFileGitStatus;
  dirtyCount?: number;
  changeReason?: 'git' | 'recent';
}

export interface WorkspaceRepoGitSummary {
  relativePath: string;
  repoId?: string;
  branch?: string;
  dirtyCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  gitStatusUnknown?: boolean;
  isCloned: boolean;
  clonedFrom?: string;
  clonedAt?: string;
}

export interface WorkspaceFilesListResponse {
  workspaceId: string;
  rootPath: string;
  relativePath: string;
  hasDocsDir: boolean;
  hiddenCount: number;
  totalBytes?: number;
  totalBytesPartial?: boolean;
  statsPending?: boolean;
  entries: WorkspaceFileEntry[];
  repos: WorkspaceRepoGitSummary[];
  truncated?: boolean;
}

export interface WorkspaceFileReadResponse {
  relativePath: string;
  name: string;
  kind: 'text' | 'image' | 'binary';
  size: number;
  mtime: string;
  editable: boolean;
  readonlyReason?: WorkspaceFileReadonlyReason;
  content?: string;
  isMarkdown?: boolean;
  tooLarge?: boolean;
  truncated?: boolean;
  etag?: string;
  imageDataUrl?: string;
  imageTooLarge?: boolean;
}

export interface WorkspaceFileWriteInput {
  workspaceId: string;
  relativePath: string;
  content: string;
  expectedEtag: string;
}
export interface WorkspaceFileWriteResponse {
  relativePath: string;
  size: number;
  mtime: string;
  etag: string;
}

export interface WorkspaceFileCreateInput {
  workspaceId: string;
  relativePath: string;
  content?: string;
}
export interface WorkspaceFileCreateResponse extends WorkspaceFileWriteResponse {
  name: string;
}

export interface WorkspaceDirtyRepoDetail {
  relativePath: string;
  name: string;
  branch?: string;
  dirtyCount: number;
  unpushedCount: number;
  hasUpstream: boolean;
  gitStatusUnknown?: boolean;
  sampleFiles?: string[];
}

export const WORKSPACE_FILE_ERROR_CODES = {
  FILE_CONFLICT: 'FILE_CONFLICT',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  READONLY_PATH: 'READONLY_PATH',
  GIT_DIRTY_CONFIRM_REQUIRED: 'GIT_DIRTY_CONFIRM_REQUIRED',
  CLEANUP_PLAN_CHANGED: 'CLEANUP_PLAN_CHANGED',
} as const;

export type WorkspaceReasonCode =
  | 'EXTERNAL_MOUNT' | 'HAS_OTHER_WORKTREES' | 'GROUP_ACTIVE' | 'ACTIVE_SESSION'
  | 'RELAY_ACTIVE' | 'HISTORIAN_BUSY' | 'WORKTREE_LOCKED' | 'PROTECTED_PATH'
  | 'SCAN_INCOMPLETE' | 'TMP_LINK_UNSAFE' | 'RISK_UNCONFIRMED' | 'NOT_FOUND'
  | 'TRASH_UNAVAILABLE' | 'FAILED';

export interface WorkspaceFilesTrashInput {
  workspaceId: string;
  paths: string[];
  confirmDirtyGit?: boolean;
  confirmToken?: string;
}
export interface WorkspaceFilesTrashResponse {
  trashed: string[];
  skipped: Array<{
    path: string;
    reason: string;
    reasonCode?: WorkspaceReasonCode;
    code: 'PROTECTED' | 'IN_USE' | 'NOT_FOUND' | 'TRASH_UNAVAILABLE' | 'FAILED';
    kind: 'protected' | 'in_use' | 'failed';
  }>;
  freedBytes: number;
  prunedRepoIds: string[];
}

export type CleanupCategoryId =
  | 'clonedRepos' | 'clonedMaterials' | 'tempAndBuild' | 'docs'
  | 'mountedRepos' | 'otherFiles' | 'chatArchive';

export interface CleanupRiskDetail {
  kind: 'dirty_git' | 'mounted_repo' | 'chat_archive';
  branch?: string;
  dirtyCount?: number;
  unpushedCount?: number;
  hasUpstream?: boolean;
  gitStatusUnknown?: boolean;
  sampleFiles?: string[];
  warningText?: string;
}

export interface CleanupItem {
  id: string;
  categoryId: CleanupCategoryId;
  label: string;
  relativePath?: string;
  externalPath?: string;
  bytes: number;
  bytesPartial?: boolean;
  mtime?: string;
  defaultChecked: boolean;
  selectable: boolean;
  blockedReason?: string;
  reasonCode?: WorkspaceReasonCode;
  parentItemId?: string;
  requiresConfirm?: boolean;
  gitTracked?: boolean;
  risk?: CleanupRiskDetail;
  affectedRepos?: WorkspaceDirtyRepoDetail[];
}

export interface CleanupCategorySummary {
  id: CleanupCategoryId;
  bytes: number;
  bytesPartial?: boolean;
  itemCount: number;
  items: CleanupItem[];
}

export interface WorkspaceCleanupInspectResponse extends WorkspaceCleanupSummary {
  rootPath: string;
  planRevision: string;
  hasBoundGroup: boolean;
  activeSessionCount: number;
  activeSessions: ActiveSession[];
  relayActive: boolean;
  historianRunning: boolean;
  categories: CleanupCategorySummary[];
  tmpLink: WorkspaceArtifactsInspect['tmpLink'];
  externWorktrees: WorkspaceArtifactsInspect['externWorktrees'];
  sandbox: WorkspaceArtifactsInspect['sandbox'];
}

export interface WorkspaceCleanupExecuteInput {
  workspaceId: string;
  planRevision: string;
  itemIds: string[];
  confirmRiskyIds?: string[];
  confirmChatArchive?: boolean;
}

export interface WorkspaceCleanupExecuteResponse {
  trashed: Array<{ id: string; label: string; relativePath?: string; bytes: number }>;
  skipped: Array<{
    id: string;
    label: string;
    reason: string;
    reasonCode?: WorkspaceReasonCode;
    code: 'PROTECTED' | 'IN_USE' | 'RISK_UNCONFIRMED' | 'NOT_FOUND' | 'TRASH_UNAVAILABLE' | 'FAILED';
    kind: 'protected' | 'in_use' | 'risk_unconfirmed' | 'failed';
  }>;
  warnings: string[];
  freedBytes: number;
  prunedRepoIds: string[];
  unregistered: boolean;
  tmpLinkRemoved: boolean;
}

export interface WorkspaceCreateInput {
  id?: string;
  name: string;
  rootPath?: string;
  repos?: WorkspaceRepo[];
  tags?: string[];
  sandbox?: WorkspaceFile['sandbox'];
  targets?: WorkspaceCreateTargetInput[];
  targetMode?: WorkspaceTargetMode;
  storageParentDir?: string;
}

export type WorkspaceFileWriteErrorCode = 'FILE_CONFLICT' | 'FILE_TOO_LARGE' | 'READONLY_PATH';

export interface WorkspaceDirtyGitConfirmation {
  code: 'GIT_DIRTY_CONFIRM_REQUIRED';
  dirtyRepos: WorkspaceDirtyRepoDetail[];
  confirmToken: string;
}

export interface DirtyWorktreeBlocker {
  memberId: string;
  repoId: string;
  files: string[];
}

export interface WorkspaceGroupSummary {
  readonly name: string;
  readonly leadMemberId: string;
  readonly memberCount: number;
  readonly lifecycle?: 'active' | 'paused' | 'completed';
}

export interface WorkspaceIdentitySummary {
  id: string;
  name: string;
  ref: CoreIdentityRef;
}

export interface WorkspaceDocumentSummary {
  path: string;
  name: string;
  size: number;
  mtime: string;
}

export type WorkspaceSessionItem = SessionRecordSummary & { predecessorRecordId?: string };
export type { SessionsListRecordsResult as WorkspaceSessionsResult,
  SessionsHistoryResult as WorkspaceSessionHistory } from '@hikoo-core/ai-law-contracts';

export type WorkspaceAdapterCapabilities = Pick<HarnessCapabilities, 'openTui' | 'tuiResume' | 'openDesktop' | 'openDesktopDirectory'>;

export interface WorkspaceSessionsListResponse extends Omit<SessionsListRecordsResult, 'items'> {
  items: WorkspaceSessionItem[];
  adapterCapabilities?: Record<string, WorkspaceAdapterCapabilities>;
  identityNames?: Record<string, string>;
  harnessNames?: Record<string, string>;
  targetNames?: Record<string, string>;
}

export type { EffectiveHistorianConfig, GlobalHistorianConfig, HistorianConfigMode, WorkspaceHistorianConfig };

export type IdentityChoiceRef = CoreIdentityRef;

export interface HistorianIdentityChoice {
  id: string;
  ref: CoreIdentityRef;
  default: boolean;
  name: string;
  avatar?: string;
  description?: string;
  tags?: string[];
  userTags: string[];
  harness: string;
  targetId?: string;
  model?: string;
}

export interface HistorianStateResponse {
  workspaceId?: string;
  scope: 'global' | 'workspace';
  global: GlobalHistorianConfig;
  effective?: EffectiveHistorianConfig;
  enabled: boolean;
  promptOnClose: boolean;
  historian: WorkspaceHistorianConfig;
  tierCounts: Record<KnowledgeTier, number>;
  lastRunAt?: string;
  running: boolean;
  identities: HistorianIdentityChoice[];
}

export interface HistorianRunResponse {
  workspaceId: string;
  started?: boolean;
  jobId?: string;
  ranAt?: string;
  entries?: KnowledgeEntrySummary[];
  closed?: boolean;
  closeError?: string;
}

export type LaunchIdentityRouteMode = 'harness' | 'identity' | 'gateway';

export interface LaunchIdentityCapabilities {
  canOpenTerminal: boolean;
  canOpenDesktop: boolean;
  terminalReason?: string;
  desktopReason?: string;
}

export interface LaunchIdentityItem {
  id: string;
  ref: CoreIdentityRef;
  name: string;
  default: boolean;
  harnessId: string;
  targetId?: string;
  model?: string;
  avatar?: string;
  description?: string;
  routeMode: LaunchIdentityRouteMode;
  capabilities: LaunchIdentityCapabilities;
  userTags?: string[];
}

export interface LaunchIdentitiesResponse {
  identities: LaunchIdentityItem[];
  issues?: Array<{ message?: string; severity?: string }>;
  adapterCapabilities?: Record<string, WorkspaceAdapterCapabilities>;
}

export interface WorktreeLaunchResult {
  opened?: boolean;
  warnings?: Array<{ code: string; message?: string }>;
}

export interface WorkspaceListItem extends WorkspaceEntry {
  relayThreadCount: number;
  description?: string;
  archived: boolean;
  userTags: string[];
  cowPolicy?: WorkspaceCowPolicy;
  repoCount?: number;
  worktreeCount?: number;
  activeSessionCount?: number;
  group?: WorkspaceGroupSummary;
  rootMissing?: boolean;
  historianMode?: HistorianConfigMode;
  historianEnabled?: boolean;
  historianIdentityId?: string;
  historianHarnessId?: string;
}

export interface WorkspaceDetailData extends WorkspaceEntry {
  relayThreadCount: number;
  workspace: WorkspaceFile & { repos: WorkspaceRepoDetail[] };
  archived: boolean;
  userTags: string[];
  entries: string[];
  worktrees: Worktree[];
  activeSessions: ActiveSession[];
  identityIds: string[];
  associatedIdentities: WorkspaceIdentitySummary[];
  group?: WorkspaceGroupSummary;
  rootMissing?: boolean;
  rootError?: string;
  historianEffective?: EffectiveHistorianConfig;
}

export interface BranchesListResult {
  branches: string[];
  defaultBranch?: string;
  currentBranch?: string;
  checkedOutBranches?: string[];
}

export type { KnowledgeEntryDetail as HistorianEntryDetail, KnowledgeEntrySummary as HistorianEntrySummary, KnowledgeTier as HistorianTier };
