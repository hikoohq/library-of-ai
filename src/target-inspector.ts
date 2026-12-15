import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve, sep } from 'node:path';
import { failedPrecondition, isVortexError, slugifyWorkspaceDirName, workspaceRootPathKey,
  type WorkspaceInspectTargetsResult, type WorkspaceTargetMode } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, isWorkspaceVolumeRoot, otherWorkspaceLocations, workspaceLocationPaths,
  workspaceSandboxProtectedPaths, workspaceTmpLinkBase } from '@hikoo-core/ai-scroll-spec';
import { absent, inside } from './paths.js';

const pathKey = (path: string) => workspaceRootPathKey(path, process.platform);
export const containsTargetPath = (parent: string, child: string) => inside(pathKey(parent), pathKey(child));
export const targetPathsOverlap = (a: string, b: string) => containsTargetPath(a, b) || containsTargetPath(b, a);

export async function gitMarker(path: string) {
  const marker = await lstat(join(path, '.git')).catch(error => { if (!absent(error)) throw error; });
  return marker?.isDirectory() ? 'directory' : marker?.isFile() ? 'pointer' : undefined;
}

export async function scanTargetRepositories(root: string) {
  const repos: string[] = [];
  let level = [root];
  let limited = false;
  for (let depth = 1; depth <= 2; depth++) {
    const next: string[] = [];
    let remaining = 200;
    for (const parent of level) {
      if (remaining === 0) { limited = true; break; }
      for await (const entry of await opendir(parent)) {
        if (remaining === 0) { limited = true; break; }
        remaining--;
        if (!entry.isDirectory() || ['.git', '.hikoo', 'node_modules'].includes(entry.name.toLowerCase())) continue;
        const child = join(parent, entry.name);
        if (await gitMarker(child)) repos.push(child);
        else next.push(child);
      }
    }
    level = next;
  }
  return { repos: repos.sort(), limited };
}

export function reserveTargetName(base: string, used: Set<string>) {
  let name = base;
  for (let number = 2; used.has(name); number++) {
    const suffix = `-${number}`;
    name = base.slice(0, 64 - suffix.length) + suffix;
  }
  used.add(name);
  return name;
}

export const reservedTargetNames = ['worktrees', 'artifacts'];

export function suggestTargetNames(paths: readonly string[], reserved: Iterable<string> = reservedTargetNames) {
  const used = new Set(reserved);
  const names = new Map<string, string>();
  let pending = [...paths].sort().map(path => {
    const parts = path.slice(parse(path).root.length).split(sep);
    const choices = parts.map((_, depth) => slugifyWorkspaceDirName(parts.slice(-depth - 1).join('-')));
    return { path, choices };
  });
  for (let depth = 0; pending.some(({ choices }) => depth < choices.length); depth++) {
    const counts = new Map<string, number>();
    const proposed = pending.map(row => ({ ...row, name: row.choices[Math.min(depth, row.choices.length - 1)] }));
    for (const { name } of proposed) counts.set(name, (counts.get(name) ?? 0) + 1);
    pending = proposed.filter(({ path, name }) => {
      if (counts.get(name) !== 1 || used.has(name)) return true;
      names.set(path, reserveTargetName(name, used));
      return false;
    });
  }
  for (const { path, choices } of pending) names.set(path, reserveTargetName(choices[0], used));
  return names;
}

export async function inspectTargets(home: string, paths: string[], mode: WorkspaceTargetMode = 'isolated-copy'):
  Promise<WorkspaceInspectTargetsResult> {
  const [protectedRoots, locations, userHome] = await Promise.all([
    Promise.all([...workspaceSandboxProtectedPaths(home), join(homedir(), '.gemini'), workspaceTmpLinkBase]
      .map(path => canonicalSandboxPath(path).catch(() => resolve(path)))),
    otherWorkspaceLocations(home, ''), canonicalSandboxPath(homedir()),
  ]);
  const registered = locations.flatMap(workspaceLocationPaths);
  const result: WorkspaceInspectTargetsResult = { normalizedTargets: [], warnings: [], errors: [] };
  const selected = new Map<string, { path: string; marker: Awaited<ReturnType<typeof gitMarker>>; childRepos: string[]; submodules: boolean }>();
  for (const sourcePath of paths) {
    try {
      if (!isAbsolute(sourcePath) || /[\x00-\x1f\x7f]/.test(sourcePath))
        throw failedPrecondition('请选择绝对目录路径。', { code: 'INVALID_TARGET_PATH' });
      const path = await realpath(sourcePath);
      const info = await stat(path);
      if (!info.isDirectory()) throw failedPrecondition('目标必须是目录。', { code: 'TARGET_NOT_DIRECTORY' });
      if (isWorkspaceVolumeRoot(path) || pathKey(path) === pathKey(userHome) ||
          path.split(sep).some(part => ['.git', '.hikoo'].includes(part.toLowerCase())) ||
          protectedRoots.some(root => targetPathsOverlap(root, path))) {
        throw failedPrecondition('目标与受保护的位置重叠。', { code: 'TARGET_PROTECTED' });
      }
      if (registered.some(root => targetPathsOverlap(root, path)))
        throw failedPrecondition('目标与已登记的工作区或仓库重叠。', { code: 'TARGET_ALREADY_REGISTERED' });
      const key = `${info.dev}:${info.ino}`;
      if (selected.has(key)) {
        result.warnings.push(`已合并重复目录：${sourcePath}`);
        continue;
      }
      const marker = await gitMarker(path);
      const scan = marker ? { repos: [], limited: false } : await scanTargetRepositories(path);
      const submodules = Boolean(marker && await lstat(join(path, '.gitmodules')).then(info => info.isFile(), error => {
        if (!absent(error)) throw error;
        return false;
      }));
      selected.set(key, { path, marker, childRepos: scan.repos, submodules });
      if (scan.limited) result.warnings.push(`目录较大，仅展示已检查到的子仓库：${path}`);
      if (mode === 'isolated-copy' && marker === 'pointer') {
        result.errors.push({ sourcePath, code: 'TARGET_GIT_POINTER', message: '不能直接复制 Git 工作树或子模块，请选择完整仓库或改为原地修改。' });
      }
    } catch (error) {
      const code = isVortexError(error) && typeof error.details?.code === 'string' ? error.details.code
        : absent(error) ? 'TARGET_NOT_FOUND' : 'TARGET_UNAVAILABLE';
      result.errors.push({ sourcePath, code, message: isVortexError(error) ? error.message :
        code === 'TARGET_NOT_FOUND' ? '目标目录不存在。' : '无法检查目标目录，请检查目录权限。' });
    }
  }
  const rows = [...selected.values()];
  const names = suggestTargetNames(rows.map(row => row.path));
  for (const { path, marker, childRepos, submodules } of rows) {
    const parents = rows.filter(row => row.path !== path && containsTargetPath(row.path, path)).sort((a, b) => b.path.length - a.path.length);
    const parent = parents.find(row => row.marker) ?? parents[0];
    const hasSelectedChild = rows.some(row => row.path !== path && containsTargetPath(path, row.path));
    const row: WorkspaceInspectTargetsResult['normalizedTargets'][number] = {
      sourcePath: path, suggestedName: names.get(path)!, isGitRepo: Boolean(marker), relation: 'standalone',
    };
    if (childRepos.length >= 2) {
      const childNames = suggestTargetNames(childRepos);
      row.relation = 'aggregate-parent';
      row.childRepos = childRepos.map(sourcePath => ({ sourcePath, name: childNames.get(sourcePath)! }));
    } else if (marker && (hasSelectedChild || submodules)) {
      row.relation = 'monorepo-parent';
    }
    if (parent) {
      if (parent.marker) row.relation = 'nested-in-git-parent';
      else if (parent.childRepos.length >= 2 && row.relation === 'standalone') row.relation = 'nested-in-aggregate';
      row.parentSourcePath = parent.path;
      row.conflictNote = parent.marker ? '该目录属于已选 Git 仓库。请选择父仓库或只保留子目录。'
        : '该目录位于已选父目录内。请选择父目录或展开后选择子目录。';
    }
    result.normalizedTargets.push(row);
  }
  return result;
}
