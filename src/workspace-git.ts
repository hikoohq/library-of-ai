import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join, posix, win32 } from 'node:path';
import { performance } from 'node:perf_hooks';
import { failedPrecondition, timeoutError } from '@hikoo-core/ai-law-contracts';
import type { WorkspaceDirtyRepoDetail, WorkspaceFileGitStatus, WorkspaceRepoGitSummary } from './contract.js';
import { git } from './git.js';
import { inside, isId } from './paths.js';
import { cloneProvenance, includesPath, ioMissing, pathsOverlap, relativeTo, type TreeNode, type WorkspaceFileScope } from './workspace-tree.js';

type WorkspaceGitRepo = {
  path: string;
  summary: WorkspaceRepoGitSummary;
  changes: Map<string, WorkspaceFileGitStatus>;
  revision?: string;
  commonDir?: string;
  gitDir?: string;
  linked?: boolean;
  worktrees?: Array<{ path: string; locked: boolean; prunable: boolean }>;
};
export type { WorkspaceGitRepo };

function normalizeGitWorktreePath(rawPath: string, platform: NodeJS.Platform): string {
  // Git for Windows outputs forward slashes. Match the native paths returned by realpath.
  if (platform !== 'win32') return rawPath;
  const resolved = win32.resolve(rawPath);
  return /^[a-z]:\\/u.test(resolved) ? resolved[0].toUpperCase() + resolved.slice(1) : resolved;
}

export function parseWorktreeRegistrations(output: string, platform: NodeJS.Platform = process.platform) {
  return output.split('\0\0').filter(Boolean).flatMap(record => {
    const [line, ...fields] = record.split('\0');
    return line.startsWith('worktree ') ? [{ path: normalizeGitWorktreePath(line.slice(9), platform),
      locked: fields.some(field => field.startsWith('locked')), prunable: fields.some(field => field.startsWith('prunable')) }] : [];
  });
}

export function isWorkspaceWorktree({ root, document }: Pick<WorkspaceFileScope, 'root' | 'document'>,
  path: string, worktrees: WorkspaceGitRepo['worktrees'], sources: ReadonlyMap<string, { canonical: string }>) {
  if (document.ownership !== 'managed' || !worktrees?.some(tree => tree.path === path && !tree.prunable) ||
      [...sources.values()].some(source => source.canonical === path)) return false;
  const match = /^(?:\.hikoo\/)?worktrees\/([^/]+)\/([^/]+)$/.exec(relativeTo(root, path));
  if (!match || !isId(match[1]) || !isId(match[2])) return false;
  const source = sources.get(match[2]);
  return source !== undefined && worktrees.some(tree => tree.path === source.canonical && !tree.prunable);
}

export async function readWorktreeRegistrations(path: string) {
  return parseWorktreeRegistrations(await git(path, ['worktree', 'list', '--porcelain', '-z'], { requireCompleteOutput: true }));
}

export const gitIsSafe = ({ summary }: WorkspaceGitRepo) =>
  summary.dirtyCount === 0 && summary.unpushedCount === 0 && summary.hasUpstream && !summary.gitStatusUnknown;

async function gitRead(path: string, args: string[], deadline: number, allowMissing = false) {
  const timeoutMs = Math.min(3_000, Math.ceil(deadline - performance.now()));
  if (timeoutMs <= 0) throw timeoutError('Workspace Git scan is over budget.');
  return git(path, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    { timeoutMs, requireCompleteOutput: true, allowMissing });
}

export function workspaceRevision(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function gitStatus(output: string): Map<string, WorkspaceFileGitStatus> {
  const changed = new Map<string, WorkspaceFileGitStatus>(), fields = output.split('\0');
  for (let index = 0; index < fields.length; index++) {
    const row = fields[index];
    if (!row) continue;
    const xy = row.slice(0, 2), path = row.slice(3);
    const code = xy === '??' ? 'U' : xy.includes('U') || xy === 'AA' || xy === 'DD' ? 'M'
      : xy.includes('R') ? 'R' : xy.includes('D') ? 'D' : /[AC]/.test(xy) ? 'A' : 'M';
    changed.set(path, code);
    if (/[RC]/.test(xy) && fields[index + 1]) changed.set(fields[++index], code === 'R' ? 'D' : 'M');
  }
  return changed;
}

async function inspectGit(path: string, summary: WorkspaceRepoGitSummary, deadline: number): Promise<WorkspaceGitRepo> {
  const result: WorkspaceGitRepo = { path, summary, changes: new Map() };
  if (performance.now() >= deadline) {
    summary.gitStatusUnknown = true;
    return result;
  }
  const read = (args: string[], allowMissing = false) => gitRead(path, args, deadline, allowMissing);
  const readRef = (ref: string) => read(['rev-parse', '--quiet', '--verify', ref], true);
  try {
    const marker = await lstat(join(path, '.git'));
    if (!(marker.isDirectory() || marker.isFile())) throw failedPrecondition('Unrecognized Git directory.');
    const [root, common, own] = (await read(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'])).trimEnd().split('\n');
    if (!root || !common || !own || await realpath(root) !== path) throw failedPrecondition('Git root differs from the workspace path.');
    result.commonDir = await realpath(common);
    result.gitDir = await realpath(own);
    result.linked = marker.isFile() && result.commonDir !== result.gitDir;
    const configured = await read(['config', '--null', '--name-only', '--get-regexp', '^filter\..*\.(clean|process|required)$'], true);
    // Index refreshes can invoke filters declared by a discovered repository.
    const filters = configured.split('\0').filter(Boolean);
    const disabledFilters = filters.flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
    const hasWorktrees = result.linked || await lstat(join(result.commonDir, 'worktrees')).then(() => true, error => {
      if (!ioMissing(error)) throw error;
      return false;
    });
    const [status, branch, head, worktrees] = await Promise.all([
      read([...disabledFilters, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty', '--', '.',
        ':(exclude,top,literal).hikoo/.workspace-artifacts.lock']),
      read(['symbolic-ref', '--quiet', '--short', 'HEAD'], true),
      readRef('HEAD'),
      hasWorktrees ? read(['worktree', 'list', '--porcelain', '-z']) : '',
    ]);
    result.changes = gitStatus(status);
    result.summary.dirtyCount = result.changes.size;
    result.worktrees = parseWorktreeRegistrations(worktrees);
    result.summary.branch = branch.trim() || undefined;
    const ref = result.summary.branch && 'refs/heads/' + result.summary.branch;
    const tracking = ref ? (await read(['for-each-ref', '--format=%(refname)%00%(upstream)', ref]))
      .trimEnd().split('\n').map(row => row.split('\0')).find(([name]) => name === ref)?.[1] : undefined;
    const upstream = tracking ? (await readRef(tracking)).trim() : '';
    result.summary.hasUpstream = Boolean(upstream);
    // A worktree may be clean while another local branch or a stash is absent from the remotes.
    const unpushed = head ? await read(['rev-list', 'HEAD', '--branches', '--tags', '--glob=refs/stash', '--not', '--remotes']) : '';
    const commits = unpushed.trim().split('\n').filter(Boolean);
    result.summary.unpushedCount = commits.length;
    result.revision = workspaceRevision([status, branch.trim(), head.trim(), upstream, commits.sort(), worktrees]);
    result.summary.gitStatusUnknown = false;
  } catch {
    result.summary.gitStatusUnknown = true;
  }
  return result;
}

export async function scanWorkspaceGit(scope: WorkspaceFileScope, nodes: ReadonlyMap<string, TreeNode>,
  deadline = performance.now() + 5_000, start: string | readonly string[] = '') {
  const paths = new Map<string, string | undefined>();
  const starts = typeof start === 'string' ? [start] : start;
  const targets = starts.map(path => join(scope.root, path));
  for (const { id, path } of scope.document.repos) {
    const actual = await realpath(path).catch(error => { if (!ioMissing(error)) throw error; });
    if (actual && inside(scope.root, actual) && targets.some(target => pathsOverlap(target, actual)) &&
        !scope.protectedPaths.some(parent => inside(parent, actual))) paths.set(actual, id);
  }
  for (const node of nodes.values()) {
    const relativePath = node.relativePath.toLowerCase();
    if (node.protected || (relativePath !== '.git' && !relativePath.endsWith('/.git'))) continue;
    if (relativePath.split('/').filter(part => part === '.git').length !== 1) continue;
    const directory = dirname(node.path);
    if (!paths.has(directory)) paths.set(directory, undefined);
  }
  const checked = new Set<string>();
  for (const path of starts) {
    for (let rel = path || '.'; !checked.has(rel); rel = posix.dirname(rel)) {
      checked.add(rel);
      const directory = join(scope.root, rel), marker = join(directory, '.git');
      if (paths.has(directory) || scope.protectedPaths.some(parent => inside(parent, marker))) continue;
      const present = await lstat(marker).then(() => true, error => {
        if (ioMissing(error)) return false;
        if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
        throw error;
      });
      if (present) paths.set(directory, undefined);
    }
  }
  const entries = [...paths].sort(([a], [b]) => a.localeCompare(b));
  const repos: WorkspaceGitRepo[] = [];
  for (let index = 0; index < entries.length; index += 4) {
    repos.push(...await Promise.all(entries.slice(index, index + 4).map(([path, repoId]) => {
      const relativePath = relativeTo(scope.root, path), { origin, ...source } = cloneProvenance(scope.root, scope.document, path);
      return inspectGit(path, { relativePath, ...(repoId && { repoId }), ...source,
        dirtyCount: 0, unpushedCount: 0, hasUpstream: false, isCloned: origin === 'cloned' }, deadline);
    })));
  }
  return repos;
}

export function gitRisks(repos: WorkspaceGitRepo[], selection: string[]) {
  return repos.filter(repo => selection.some(selected => {
    const { relativePath } = repo.summary;
    if (includesPath(selected, relativePath)) return !gitIsSafe(repo);
    if (!includesPath(relativePath, selected)) return false;
    return repo.summary.gitStatusUnknown && !repo.revision || [...repo.changes].some(([changed]) =>
      includesPath(selected, relativePath ? relativePath + '/' + changed : changed));
  }));
}

export function dirtyRepoDetail(repo: WorkspaceGitRepo): WorkspaceDirtyRepoDetail {
  const { relativePath, branch, dirtyCount, unpushedCount, hasUpstream, gitStatusUnknown } = repo.summary;
  return { relativePath, name: relativePath.split('/').at(-1) || repo.path.split(/[\\/]/).at(-1) || relativePath,
    branch, dirtyCount, unpushedCount, hasUpstream, ...(gitStatusUnknown && { gitStatusUnknown }),
    sampleFiles: [...repo.changes.keys()].slice(0, 12) };
}
