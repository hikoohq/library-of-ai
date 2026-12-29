import { lstat, opendir, realpath } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DETAIL_CODES, forbidden, notFound } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, inspectWorkspacePath, isWorkspaceVolumeRoot, otherWorkspaceLocations, workspaceLocationPaths,
  workspaceArtifactLockName, workspaceQuarantineName, workspaceSandboxProtectedPaths,
  type WorkspaceFile, type WorkspaceRepoProvenance } from '@hikoo-core/ai-scroll-spec';
import type { WorkspaceFileReadonlyReason } from './contract.js';
import { absent, inside } from './paths.js';
import type { Workspaces } from './workspaces.js';

export const relativeTo = (root: string, path: string) => relative(root, path).split(sep).join('/');
export const includesPath = (parent: string, child: string) => !parent || parent === child || child.startsWith(parent + '/');
export const pathsOverlap = (a: string, b: string) => inside(a, b) || inside(b, a);
const gitInternal = (path: string) => path.split('/').some(part => part.toLowerCase() === '.git');

export function cloneProvenance(root: string, document: WorkspaceFile, absolutePath: string): WorkspaceRepoProvenance {
  const path = relativeTo(root, absolutePath);
  const cloned = document.clonedPaths?.filter(entry => includesPath(entry.path, path))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return cloned ? { origin: 'cloned', clonedFrom: cloned.clonedFrom, clonedAt: cloned.clonedAt } : { origin: 'mounted' };
}

export function internalPath(relativePath: string, external = false): WorkspaceFileReadonlyReason | undefined {
  const parts = relativePath.toLowerCase().split('/');
  if (external ? parts.includes('.hikoo') : parts[0] === '.hikoo') return 'HIKOO_INTERNAL';
  if (parts.includes('.git')) return 'GIT_INTERNAL';
}

export function workspaceLocation(service: Workspaces, workspaceId: string) {
  return service.location(workspaceId).catch(error => {
    if (!absent(error)) throw error;
    throw notFound('Workspace not found.', { code: DETAIL_CODES.WORKSPACE_NOT_FOUND, workspaceId });
  });
}

export async function workspaceFileScope(service: Workspaces, workspaceId: string) {
  const location = await workspaceLocation(service, workspaceId);
  const { root } = location;
  const protectedPaths = await Promise.all(workspaceSandboxProtectedPaths(service.home).map(canonicalSandboxPath));
  if (isWorkspaceVolumeRoot(root) || protectedPaths.some(path => pathsOverlap(path, root)))
    throw forbidden('This workspace overlaps a protected location.');
  await inspectWorkspacePath(root, '.hikoo/workspace.json');
  const registrations = await otherWorkspaceLocations(service.home, workspaceId);
  for (const other of registrations) {
    const paths = workspaceLocationPaths(other);
    if (paths.some(path => inside(path, root)))
      throw forbidden('Workspace is inside another registered location.', { workspaceId: other.workspaceId });
    protectedPaths.push(...paths);
  }
  const mounts = await Promise.all((location.document.mountedPaths ?? []).map(path => canonicalSandboxPath(path).catch(() => resolve(path))));
  protectedPaths.push(...mounts.filter(path => !inside(path, root)));
  return { ...location, protectedPaths, registrations, workspaceRoot: root, prefix: '' };
}

export type WorkspaceFileScope = Awaited<ReturnType<typeof workspaceFileScope>>;
export type TreeNode = {
  path: string;
  relativePath: string;
  info: Stats;
  bytes: number;
  bytesPartial: boolean;
  incomplete: boolean;
  directIncomplete: boolean;
  protected: boolean;
};

export const ioMissing = (error: unknown) => absent(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR';
export const sameEntry = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;

export async function hasManagedArtifactRoot(root: string, document: WorkspaceFile) {
  return document.ownership === 'managed' && !await lstat(join(root, '.git')).then(() => true, error => {
    if (!absent(error)) throw error;
    return false;
  });
}

export async function scanWorkspaceTree(scope: WorkspaceFileScope, start = '', budgetMs = 800, maxEntries = 20_000) {
  const deadline = performance.now() + budgetMs;
  return scanTree(scope, await inspectWorkspacePath(scope.root, start, true), deadline, maxEntries, false);
}

type DirectoryTarget = Awaited<ReturnType<typeof inspectWorkspacePath>>;

export function scanWorkspaceShallow(scope: WorkspaceFileScope, target: DirectoryTarget) {
  return scanTree(scope, target, performance.now() + 800, 20_000, true);
}

async function scanTree(scope: WorkspaceFileScope, first: DirectoryTarget, deadline: number, maxEntries: number, shallow: boolean) {
  const start = first.relativePath;
  const nodes = new Map<string, TreeNode>();
  const pending: TreeNode[] = [];
  const gitDirs: TreeNode[] = [];
  let visited = 0;
  const spent = () => visited >= maxEntries || performance.now() >= deadline;
  const incompleteness = (entry: TreeNode) => {
    entry.bytesPartial = true;
    entry.directIncomplete = true;
    if (!gitInternal(entry.relativePath)) entry.incomplete = true;
  };

  function record(path: string, relativePath: string, info: Stats) {
    const protectedPath = info.dev !== first.info.dev || scope.protectedPaths.some(parent => inside(parent, path)) ||
      Boolean(scope.prefix && internalPath(relativePath, true) === 'HIKOO_INTERNAL');
    // Dependency trees are skipped unless explicitly opened as the scan start; their sizes stay partial.
    const dependencyDir = !protectedPath && info.isDirectory() && relativePath !== start &&
      relativePath.slice(relativePath.lastIndexOf('/') + 1).toLowerCase() === 'node_modules';
    const node: TreeNode = { path, relativePath, info, protected: protectedPath, bytes: info.isFile() ? info.size : 0,
      bytesPartial: protectedPath || shallow && info.isDirectory() || dependencyDir, incomplete: false, directIncomplete: false };
    nodes.set(relativePath, node);
    if (!protectedPath && info.isDirectory() && !dependencyDir && (!shallow || relativePath === start) &&
        !(scope.prefix && gitInternal(relativePath))) {
      (gitInternal(relativePath) && !start ? gitDirs : pending).push(node);
    }
    return node;
  }

  const startNode = record(first.path, start, first.info);
  async function scan(node: TreeNode) {
    if (spent()) { incompleteness(node); return; }
    try {
      const current = await lstat(node.path);
      if (!sameEntry(current, node.info) || !current.isDirectory() || await realpath(node.path) !== node.path) {
        incompleteness(node);
        return;
      }
      const dir = await opendir(node.path);
      for await (const item of dir) {
        if (spent()) { incompleteness(node); break; }
        visited++;
        if (node.relativePath === '.hikoo' && [workspaceArtifactLockName, workspaceQuarantineName].includes(item.name)) continue;
        const path = join(node.path, item.name);
        const rel = node.relativePath ? node.relativePath + '/' + item.name : item.name;
        const info = await lstat(path).catch(error => { if (!ioMissing(error)) throw error; });
        if (info) record(path, rel, info);
        else incompleteness(node);
      }
    } catch (error) {
      if (!ioMissing(error) && !['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      incompleteness(node);
    }
  }

  for (let index = 0; index < pending.length; index++) await scan(pending[index]);
  for (let index = 0; index < gitDirs.length; index++) await scan(gitDirs[index]);
  for (const node of [...nodes.values()].reverse()) {
    if (node === startNode) break;
    const parentPath = dirname(node.relativePath).split(sep).join('/');
    const parent = nodes.get(parentPath === '.' ? '' : parentPath);
    if (!parent) continue;
    parent.bytes += node.bytes;
    parent.bytesPartial ||= node.bytesPartial;
    parent.incomplete ||= node.incomplete;
  }
  return { nodes, rootNode: startNode, deadline };
}
