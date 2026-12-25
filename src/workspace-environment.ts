import { realpath } from 'node:fs/promises';
import type { HarnessAdapter } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, inspectWorkspaceTmpLink, isWorkspaceVolumeRoot, legacyPermissionIdentity,
  probeWorkspaceSandbox, readCatalog, readGroup, resolveEffectivePermissionMode, resolveSandboxPolicy,
  workspacePaths, workspaceSandboxWriteRoots, type WorkspaceFile } from '@hikoo-core/ai-scroll-spec';
import type { WorkspaceCleanupInspectResponse, WorkspaceSandboxInspect } from './contract.js';
import { git } from './git.js';
import { absent, inside } from './paths.js';
import type { WorkspaceFileScope } from './workspace-tree.js';
import type { Workspaces } from './workspaces.js';

const missing = (error: NodeJS.ErrnoException) => {
  if (!absent(error)) throw error;
};

function contains(root: string, path: string) {
  return process.platform === 'darwin'
    ? inside(root.normalize('NFC').toLowerCase(), path.normalize('NFC').toLowerCase()) : inside(root, path);
}

async function externalWorktrees(root: string, document: WorkspaceFile, workspaceRoots: string[], repoPaths: string[]) {
  const knownRoots = [root, ...workspaceRoots];
  const result = new Map<string, WorkspaceCleanupInspectResponse['externWorktrees'][number]>();
  for (const repo of document.repos) {
    if (!await realpath(repo.path).catch(missing)) continue;
    const output = await git(repo.path, ['worktree', 'list', '--porcelain', '-z']);
    // Git lists the primary worktree first. NUL separators preserve names containing whitespace.
    for (const record of output.split('\0\0').slice(1)) {
      const [head, ...fields] = record.split('\0');
      if (!head.startsWith('worktree ') || fields.some(field => field.startsWith('prunable'))) continue;
      const path = await realpath(head.slice('worktree '.length)).catch(missing);
      if (!path || result.has(path) || [...repoPaths, ...knownRoots].some(registered => contains(registered, path))) continue;
      const branch = fields.find(field => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length);
      result.set(path, { repoId: repo.id, path, ...(branch && { branch }) });
    }
  }
  return [...result.values()];
}

async function seatCoverage(service: Workspaces, root: string, enabled: boolean, supported: boolean): Promise<WorkspaceSandboxInspect['seatCoverage']> {
  const group = await readGroup(root).catch(() => undefined);
  if (!group?.members.length) return;
  type Adapter = Pick<HarnessAdapter, 'targetId' | 'kind' | 'displayName' | 'capabilities'>;
  type HarnessRow = { id: string; name: string; targetId: string; available: boolean; granted: boolean };
  const [{ resources }, list] = await Promise.all([
    readCatalog(service.home, ['identity', 'harness']),
    service.host.callCapability<{ harnesses: HarnessRow[]; adapters: Adapter[] }>(
      'hikoo.core', 'harnesses.list', {}, { pluginId: 'vortex.core' }).catch(() => undefined),
  ]);
  const harnesses = new Map(list?.harnesses?.map(row => [row.id, row]));
  const adapters = new Map(list?.adapters?.map(adapter => [adapter.targetId, adapter]));
  const identities = new Map(resources.filter(row => row.kind === 'identity').map(row => [row.id, row]));
  const installed = new Map(resources.filter(row => row.kind === 'harness').map(row => [row.id, row]));
  return group.members.map(member => {
    const identity = member.identity ? identities.get(member.identity) : undefined;
    const harnessId = identity?.harness ?? member.harness;
    const registered = harnessId ? harnesses.get(harnessId) : undefined;
    const saved = harnessId ? installed.get(harnessId) : undefined;
    const targetId = registered?.targetId ?? saved?.targetId;
    const adapter = targetId ? adapters.get(targetId) : undefined;
    const kind = adapter?.kind ?? 'unknown';
    const readOnly = resolveEffectivePermissionMode(member.permissionMode,
      legacyPermissionIdentity(member, resources)?.permissionMode) === 'read-only';
    const reasonCode = kind === 'desktop' ? 'desktop_app'
      : !registered?.available || !registered.granted || !adapter ? 'unresolved'
      : !adapter.capabilities.workspaceSandboxLaunch ? 'adapter_unadapted'
      : !supported ? 'platform_unsupported'
      : !enabled && !readOnly ? 'full_machine' : 'enforced';
    const registeredName = registered?.name;
    const engineLabel = registeredName && registeredName !== harnessId ? registeredName
      : adapter?.displayName ?? saved?.name ?? harnessId ?? member.identity ?? '未知引擎';
    return {
      memberId: member.id, memberName: member.overrideName ?? member.name,
      engineLabel,
      ...(targetId && { targetId }), kind, ...(readOnly && { readOnly }),
      writeBoundaryProtected: reasonCode === 'enforced', reasonCode,
    };
  });
}

export async function inspectWorkspaceEnvironment(service: Workspaces, { root, document, registrations }: WorkspaceFileScope) {
  const others = registrations.filter(other => !isWorkspaceVolumeRoot(other.root));
  const local = await Promise.all([
    ...document.repos.map(repo => realpath(repo.path).catch(missing)),
    ...(document.mountedPaths ?? []).map(canonicalSandboxPath),
    realpath(service.home),
  ]);
  const workspaceRoots = others.map(other => other.root);
  const repoPaths = [...local.filter(path => path !== undefined), ...others.flatMap(other => [...other.repositories, ...other.mountedPaths])];
  const [tmpLink, externWorktrees, platform, writeRoots] = await Promise.all([
    inspectWorkspaceTmpLink(root), externalWorktrees(root, document, workspaceRoots, repoPaths),
    probeWorkspaceSandbox(), workspaceSandboxWriteRoots(root, document.repos),
  ]);
  const enabled = resolveSandboxPolicy(document.sandbox).fileScope !== 'full-machine';
  const coverage = await seatCoverage(service, root, enabled, platform.supported);
  return { tmpLink, externWorktrees,
    sandbox: { ...document.sandbox, ...platform, enabled, cacheWritePaths: [],
      defaultWritePaths: [...new Set([...writeRoots, workspacePaths(root).tmp])],
      extraWritePaths: document.sandbox?.extraWritePaths ?? [], ...(coverage && { seatCoverage: coverage }) } };
}
