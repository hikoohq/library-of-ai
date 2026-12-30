import { constants, type Stats } from 'node:fs';
import { access, lstat, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { DEFAULT_WORKSPACES_DIR_NAME, failedPrecondition, isVortexError, slugifyWorkspaceDirName, workspaceRootPathKey,
  type WorkspaceInspectTargetsResult, type WorkspaceTargetMode, type WorkspaceVolumeSuggestion } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, defaultWorkspacesDirPath, isWorkspaceVolumeRoot, otherWorkspaceLocations, readDefaultWorkspacesDir,
  resolveDefaultWorkspacesDir, validateDefaultWorkspacesDir, workspaceLocationPaths, workspaceSandboxProtectedPaths,
  workspaceTmpLinkBase } from '@hikoo-core/ai-scroll-spec';
import { absent, inside } from './paths.js';

const pathKey = (path: string) => workspaceRootPathKey(path, process.platform);
const invalidPathChars = /[\x00-\x1f\x7f]/;
export const containsTargetPath = (parent: string, child: string) => inside(pathKey(parent), pathKey(child));
export const targetPathsOverlap = (a: string, b: string) => containsTargetPath(a, b) || containsTargetPath(b, a);

export async function targetProtection(home: string, userHome = homedir()) {
  const roots = await Promise.all([...workspaceSandboxProtectedPaths(home), join(userHome, '.gemini'), workspaceTmpLinkBase]
    .map(path => canonicalSandboxPath(path).catch(() => resolve(path))));
  const canonicalUserHome = await canonicalSandboxPath(userHome);
  const protectedTarget = (path: string) => isWorkspaceVolumeRoot(path) || pathKey(path) === pathKey(canonicalUserHome) ||
    path.split(sep).some(part => ['.git', '.hikoo'].includes(part.toLowerCase())) ||
    roots.some(root => targetPathsOverlap(root, path));
  return { roots, canonicalUserHome, protectedTarget };
}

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

export const reservedTargetNames = ['worktrees', 'artifacts', 'docs'];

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

interface VolumeFileSystem {
  stat(path: string): Promise<Stats>;
  access(path: string, mode: number): Promise<void>;
  realpath(path: string): Promise<string>;
}

async function nearestDirectory(path: string, fs: VolumeFileSystem) {
  for (let current = path; ; current = dirname(current)) {
    try {
      const canonical = await fs.realpath(current);
      const info = await fs.stat(canonical);
      if (info.isDirectory()) return { path: canonical, dev: info.dev };
    } catch (error) {
      if (!absent(error) && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    }
    if (dirname(current) === current) return;
  }
}

async function resolveStorageContext(home: string, userHome: string, configured: string | undefined, fs: VolumeFileSystem) {
  try {
    const directory = resolveDefaultWorkspacesDir(configured?.trim() || await readDefaultWorkspacesDir(home, userHome), userHome);
    if (!isAbsolute(directory) || invalidPathChars.test(directory) ||
        (process.platform === 'win32' && parse(directory).root === sep)) return;
    const storageParentDir = resolve(directory);
    const ancestor = await nearestDirectory(storageParentDir, fs);
    if (ancestor) return { storageParentDir, dev: ancestor.dev };
  } catch {
    // Keep inspecting targets while the storage path is being edited or unavailable.
  }
}

async function findVolumeMountRoot(path: string, dev: number, statPath: VolumeFileSystem['stat']) {
  for (let parent = dirname(path); parent !== path; parent = dirname(path)) {
    const info = await statPath(parent).catch(() => undefined);
    if (info?.dev !== dev) break;
    path = parent;
  }
  return path;
}

function storageCandidates(volumeRoot: string, sourcePaths: readonly string[], userHomeOnVolume?: string) {
  if (userHomeOnVolume) return [defaultWorkspacesDirPath(userHomeOnVolume)];
  const fallbackDepths = new Map<string, number>();
  for (const sourcePath of sourcePaths) {
    for (let anchor = dirname(sourcePath); anchor !== volumeRoot && containsTargetPath(volumeRoot, anchor); anchor = dirname(anchor)) {
      if (fallbackDepths.has(anchor)) break;
      fallbackDepths.set(anchor, anchor.split(sep).length);
    }
  }
  const fallbacks = [...fallbackDepths].sort(([a, aDepth], [b, bDepth]) =>
    aDepth - bDepth || (a < b ? -1 : a > b ? 1 : 0));
  return [join(volumeRoot, DEFAULT_WORKSPACES_DIR_NAME), ...fallbacks.map(([anchor]) => join(anchor, DEFAULT_WORKSPACES_DIR_NAME))];
}

async function writableStorageParent(candidate: string, home: string, userHome: string, dev: number,
  excludedRoots: readonly string[], fs: VolumeFileSystem) {
  try {
    const canonical = await validateDefaultWorkspacesDir(candidate, home, userHome);
    if (excludedRoots.some(root => containsTargetPath(root, canonical))) return;
    const ancestor = await nearestDirectory(canonical, fs);
    if (ancestor?.dev !== dev) return;
    await fs.access(ancestor.path, constants.W_OK | constants.X_OK);
    return canonical;
  } catch {
    // This candidate may be protected, read-only, or unavailable.
  }
}

export async function inspectTargets(home: string, paths: string[], mode: WorkspaceTargetMode = 'isolated-copy',
  storageParentDir?: string, runtime: Partial<VolumeFileSystem & { userHome: string }> = {}): Promise<WorkspaceInspectTargetsResult> {
  const fs: VolumeFileSystem = { stat: runtime.stat ?? stat, access: runtime.access ?? access, realpath: runtime.realpath ?? realpath };
  const userHome = runtime.userHome ?? homedir();
  const [{ canonicalUserHome, protectedTarget }, locations] = await Promise.all([
    targetProtection(home, userHome), otherWorkspaceLocations(home, ''),
  ]);
  const registered = locations.flatMap(workspaceLocationPaths);
  const result: WorkspaceInspectTargetsResult = { normalizedTargets: [], warnings: [], errors: [] };
  const selected = new Map<string, {
    path: string; dev: number; marker: Awaited<ReturnType<typeof gitMarker>>; childRepos: string[]; submodules: boolean;
  }>();
  for (const sourcePath of paths) {
    try {
      if (!isAbsolute(sourcePath) || invalidPathChars.test(sourcePath))
        throw failedPrecondition('请选择绝对目录路径。', { code: 'INVALID_TARGET_PATH' });
      const path = await fs.realpath(sourcePath);
      const info = await fs.stat(path);
      if (!info.isDirectory()) throw failedPrecondition('目标必须是目录。', { code: 'TARGET_NOT_DIRECTORY' });
      if (protectedTarget(path)) {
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
      selected.set(key, { path, dev: info.dev, marker, childRepos: scan.repos, submodules });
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
  const storage = mode === 'isolated-copy' && rows.some(row => row.marker !== 'pointer')
    ? await resolveStorageContext(home, userHome, storageParentDir, fs) : undefined;
  const sourcesByVolume = new Map<number, string[]>();
  const crossVolumeSourcePaths: string[] = [];
  for (const { path, dev, marker, childRepos, submodules } of rows) {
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
    if (storage && marker !== 'pointer') {
      const sources = sourcesByVolume.get(dev) ?? [];
      sources.push(path);
      sourcesByVolume.set(dev, sources);
      if (dev !== storage.dev) {
        row.crossVolume = true;
        crossVolumeSourcePaths.push(path);
      }
    }
    result.normalizedTargets.push(row);
  }
  if (storage && crossVolumeSourcePaths.length) {
    const homeDev = await fs.stat(canonicalUserHome).then(info => info.dev, () => undefined);
    const excludedRoots = [...registered, ...rows.map(row => row.path)];
    const volumes = await Promise.all([...sourcesByVolume].map(async ([dev, sourcePaths]): Promise<WorkspaceVolumeSuggestion> => {
      const volumeRoot = await findVolumeMountRoot(sourcePaths[0], dev, fs.stat);
      const suggestion: WorkspaceVolumeSuggestion = { volumeRoot, sourcePaths, matchesStorage: dev === storage.dev };
      for (const candidate of storageCandidates(volumeRoot, sourcePaths, dev === homeDev ? userHome : undefined)) {
        const storageParent = await writableStorageParent(candidate, home, userHome, dev, excludedRoots, fs);
        if (storageParent) {
          suggestion.suggestedStorageParentDir = storageParent;
          break;
        }
      }
      return suggestion;
    }));
    volumes.sort((a, b) => b.sourcePaths.length - a.sourcePaths.length ||
      (a.volumeRoot < b.volumeRoot ? -1 : a.volumeRoot > b.volumeRoot ? 1 : 0));
    const suggestedStorageParentDir = volumes.find(volume => !volume.matchesStorage && volume.suggestedStorageParentDir)?.suggestedStorageParentDir;
    result.crossVolume = {
      storageParentDir: storage.storageParentDir,
      crossVolumeSourcePaths,
      multipleSourceVolumes: volumes.length > 1,
      ...(suggestedStorageParentDir && { suggestedStorageParentDir }),
      volumes,
    };
  }
  return result;
}
