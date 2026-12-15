import type { ErrorRegistryEntry } from '@hikoo-core/ai-law-contracts';

export const PLUGIN_ERROR_REGISTRY: readonly ErrorRegistryEntry[] = [
  { code: 'CLEANUP_PLAN_CHANGED', ref: 'LB-1002', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'DOCUMENT_TOO_LARGE', ref: 'LB-1015', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'FILE_CONFLICT', ref: 'LB-1020', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'FILE_TOO_LARGE', ref: 'LB-1034', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'GIT_DIRTY_CONFIRM_REQUIRED', ref: 'LB-1041', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HISTORIAN_BUSY', ref: 'LB-1054', categories: ['FAILED_PRECONDITION'], retryable: true },
  { code: 'HISTORIAN_IDENTITY_NOT_FOUND', ref: 'LB-1069', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HISTORIAN_IDENTITY_REQUIRED', ref: 'LB-1076', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HISTORIAN_NO_DOCS_SOURCES', ref: 'LB-1085', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HISTORIAN_NO_GROUP_SOURCES', ref: 'LB-1099', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HISTORIAN_NO_REPOS', ref: 'LB-1102', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'HISTORIAN_UNAVAILABLE', ref: 'LB-1118', categories: ['FAILED_PRECONDITION'], retryable: true },
  { code: 'READONLY_PATH', ref: 'LB-1120', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'RELAY_ACTIVE', ref: 'LB-1135', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'WORKSPACE_ACTIVE_SESSIONS', ref: 'LB-1144', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'WORKSPACE_CHANGED', ref: 'LB-1154', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'WORKSPACE_GROUP_BOUND', ref: 'LB-1160', categories: ['FAILED_PRECONDITION'], retryable: false },
  { code: 'WORKTREE_NOT_FOUND', ref: 'LB-1171', categories: ['NOT_FOUND'], retryable: false },
  { code: 'HISTORIAN_COMING_SOON', ref: 'AW-1243', categories: ['FAILED_PRECONDITION'], retryable: false },
];
