import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { forbidden } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, inspectWorkspacePath, workspaceRelativePath } from '@hikoo-core/ai-scroll-spec';
import type { WorkspaceExternalRoot } from './contract.js';
import { inside } from './paths.js';
import { gitMarker, targetProtection } from './target-inspector.js';
import { internalPath, pathsOverlap, type WorkspaceFileScope } from './workspace-tree.js';

type ExternalTarget = { info: WorkspaceExternalRoot; scope?: WorkspaceFileScope };

export const isExternalKey = (path: string) => path.startsWith('x:');

export function fileKey(scope: WorkspaceFileScope, relativePath: string) {
  return scope.prefix && relativePath ? scope.prefix + '/' + relativePath : scope.prefix || relativePath;
}

// The workspace path validator reserves drive prefixes on every platform. Only keys
// from this workspace's current manifest may select another root.
export async function externalFileTargets(home: string, workspace: WorkspaceFileScope): Promise<ExternalTarget[]> {
  const { root, document, registrations } = workspace;
  const paths = [...new Set([...(document.mountedPaths ?? []), ...document.repos.map(repo => repo.path)]
    .map(path => resolve(path)).filter(path => !inside(root, path)))];
  if (!paths.length) return [];
  const { roots, protectedTarget } = await targetProtection(home);
  const shells = [root, ...registrations.map(other => other.root)];
  const protectedPaths = [...roots, ...shells];
  const targets: ExternalTarget[] = [];
  const covered: string[] = [];
  for (const path of paths.sort((a, b) => a.length - b.length)) {
    // Keep a single entry for a directory and its nested Git repositories even when offline.
    if (covered.some(parent => inside(parent, path))) continue;
    const canonical = await canonicalSandboxPath(path).catch(() => path);
    if (inside(root, canonical) || (canonical !== path && paths.includes(canonical))) continue;
    const prefix = 'x:' + createHash('sha256').update(document.id + '\0' + path).digest('hex').slice(0, 16);
    const info: WorkspaceExternalRoot = { relativePath: prefix, path, name: basename(path) };
    try {
      if (canonical !== path || protectedTarget(path) || shells.some(parent => pathsOverlap(parent, path)))
        throw forbidden('External target is protected.');
      covered.push(path);
      await inspectWorkspacePath(path, '', true);
      await access(path, constants.R_OK | constants.X_OK);
      if (await gitMarker(path)) info.isGitRepo = true;
    } catch {
      targets.push({ info: { ...info, unavailable: true } });
      continue;
    }
    // Other workspaces may share this business directory. Their own roots stay protected.
    targets.push({ info, scope: { ...workspace, root: path, prefix, protectedPaths,
      document: { ...document, clonedPaths: undefined } } });
  }
  return targets;
}

export function resolveFileKey(workspace: WorkspaceFileScope, targets: ExternalTarget[], key?: string, allowRoot = false) {
  if (!key || !isExternalKey(key)) return { scope: workspace, relativePath: workspaceRelativePath(key, allowRoot) };
  const [prefix, ...parts] = key.split('/');
  const scope = targets.find(target => target.info.relativePath === prefix)?.scope;
  if (!scope) throw forbidden('External workspace target is not available.');
  const relativePath = workspaceRelativePath(parts.join('/'), allowRoot && !parts.length);
  if (internalPath(relativePath, true)) throw forbidden('Workspace or Git internal paths are protected.');
  return { scope, relativePath };
}
