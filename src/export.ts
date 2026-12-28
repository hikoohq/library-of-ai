import { lstat, mkdir, readdir, realpath, stat, symlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { DETAIL_CODES, failedPrecondition, invalidArgument } from '@hikoo-core/ai-law-contracts';
import { canonicalSandboxPath, workspacePaths } from '@hikoo-core/ai-scroll-spec';
import { copyFileCowBestEffort } from './cow.js';
import { linkedWorktreeInfo } from './git.js';
import { absent, inside, text } from './paths.js';
export function exportSelections(values: unknown): string[] {
  if (!Array.isArray(values) || !values.length) throw invalidArgument('Select at least one workspace path.');
  const paths = [...new Set(values.map(value => {
    if (typeof value !== 'string' || !value || value.includes('\0') || isAbsolute(value)) throw invalidArgument('Selections must be relative paths.');
    const path = normalize(value);
    if (path === '..' || path.startsWith('..' + sep)) throw invalidArgument('Selection escapes the workspace.');
    return path;
  }))];
  return paths.filter(p => !paths.some(parent => p !== parent && inside(parent, p)));
}
export function mayExport(root: string, path: string, excluded: string[]): boolean {
  return inside(root, path) && !excluded.some(folder => inside(folder, path));
}

export function normalizeExportExcludes(values: unknown): string[] {
  if (!Array.isArray(values) || values.length > 64) throw invalidArgument('exportExcludes must be an array of at most 64 rules.');
  return [...new Set(values.map(value => {
    const raw = text(value, 'exportExcludes item').trim();
    if (isAbsolute(raw)) throw invalidArgument('exportExcludes must be relative to the workspace root.');
    const rule = normalize(raw).split(sep).join('/').replace(/\/$/, '');
    if (rule === '.' || rule === '..' || rule.startsWith('../')) throw invalidArgument('Invalid export exclude: ' + raw);
    return rule;
  }))];
}

function matchesExportExclude(local: string, rule: string): boolean {
  if (rule.includes('/')) return local === rule || local.startsWith(rule + '/');
  if (rule.startsWith('*.')) return basename(local).endsWith(rule.slice(1));
  return local.split('/').includes(rule);
}

async function resolveExportParent(target: string, path: string): Promise<string> {
  const actual = await realpath(path);
  if (!inside(target, actual)) throw failedPrecondition('Export destination escapes target directory.', { path });
  return actual;
}

async function exportConflict(target: string, local: string, directory: boolean): Promise<string | undefined> {
  const parts = local.split(sep);
  let path = target;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const info = await lstat(path).catch(error => { if (!absent(error)) throw error; });
    if (!info) return;
    if (directory || index < parts.length - 1) {
      if (info.isDirectory()) continue;
      if (info.isSymbolicLink()) {
        const actual = await resolveExportParent(target, path).catch(error => { if (!absent(error)) throw error; });
        if (actual && (await stat(actual)).isDirectory()) {
          path = actual;
          continue;
        }
      }
    }
    return parts.slice(0, index + 1).join('/');
  }
}

async function ensureExportDirectory(target: string, local: string) {
  let parent = target;
  for (const part of local.split(sep).filter(part => part && part !== '.')) {
    const path = join(parent, part);
    try { await mkdir(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    parent = await resolveExportParent(target, path);
  }
  return parent;
}

export async function exportWorkspace(
  root: string, home: string, values: unknown, destination: unknown, extraExcludes: readonly string[] = [],
) {
  const selections = exportSelections(values);
  const rules = normalizeExportExcludes(extraExcludes);
  if (typeof destination !== 'string' || !isAbsolute(destination)) throw invalidArgument('Destination must be an absolute directory.');
  root = await realpath(root);
  const target = await canonicalSandboxPath(normalize(destination));
  if (inside(root, target)) throw invalidArgument('Destination must be outside the workspace.', {
    code: 'EXPORT_DEST_INSIDE_WORKSPACE', path: target,
  });
  if (inside(target, root)) throw invalidArgument('Destination must not be an ancestor of the workspace.', {
    code: 'EXPORT_DEST_ANCESTOR_OF_WORKSPACE', path: target,
  });
  const existing = await stat(target).catch(error => { if (!absent(error)) throw error; });
  if (existing && !existing.isDirectory())
    throw invalidArgument('Destination must be outside the workspace and not its ancestor.');
  const excluded = [workspacePaths(root).harness, join(home, 'browsers')];
  for (const folder of [...excluded]) {
    try { excluded.push(await realpath(folder)); } catch (e) { if (!absent(e)) throw e; }
  }
  const files = new Map<string, { source: string; link?: { type: 'dir' | 'file'; target: string } }>(), skipped: string[] = [];
  const selectedDirectories = new Set<string>();
  async function visit(local: string, parents: string[]): Promise<void> {
    // Export reports relative paths with forward slashes on every platform.
    const normLocal = sep === '/' ? local : local.split(sep).join('/');
    const entry = join(root, local);
    let path: string, info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(entry);
      path = await realpath(entry);
    } catch (error) {
      if (!absent(error) && (error as NodeJS.ErrnoException).code !== 'ELOOP') throw error;
      skipped.push(normLocal);
      return;
    }
    if (!mayExport(root, path, excluded)) { skipped.push(normLocal); return; }
    if (rules.some(rule => matchesExportExclude(normLocal, rule))) { skipped.push(normLocal); return; }
    if (info.isSymbolicLink()) {
      const linked = await stat(path).catch(error => { if (!absent(error)) throw error; });
      const reference = relative(root, path);
      if (!linked || parents.includes(path) || rules.some(rule => matchesExportExclude(reference.split(sep).join('/'), rule))) {
        skipped.push(normLocal);
      } else if (linked.isDirectory() || linked.isFile()) {
        files.set(local, { source: path, link: { type: linked.isDirectory() ? 'dir' : 'file', target: reference } });
      } else skipped.push(normLocal);
      return;
    }
    if (info.isDirectory()) {
      if (parents.includes(path)) { skipped.push(normLocal); return; }
      selectedDirectories.add(relative(root, entry));
      for (const child of await readdir(path)) await visit(join(local, child), [...parents, path]);
    } else if (info.isFile() && basename(path) === '.git' && await linkedWorktreeInfo(dirname(path))) {
      skipped.push(normLocal);
    } else if (info.isFile()) files.set(local, { source: path });
    else skipped.push(normLocal); // sockets, pipes and devices are not workspace content
  }
  for (const selection of selections) await visit(selection, []);
  const linkedDirectories = new Set<string>();
  for (const { link } of files.values()) {
    if (link?.type === 'dir' && link.target && selectedDirectories.has(link.target)) linkedDirectories.add(link.target);
  }
  const conflicts = new Set<string>();
  for (const local of [...files.keys(), ...linkedDirectories]) {
    const conflict = await exportConflict(target, local, linkedDirectories.has(local));
    if (conflict !== undefined) conflicts.add(conflict);
  }
  if (conflicts.size) {
    throw failedPrecondition('Export destination already exists.', {
      code: DETAIL_CODES.EXPORT_DEST_EXISTS, conflicts: [...conflicts].sort(),
    });
  }
  await mkdir(target, { recursive: true });
  if (await realpath(target) !== target) throw failedPrecondition('Export destination escapes target directory.', { path: target });
  for (const local of linkedDirectories) await ensureExportDirectory(target, local);
  for (const [local, { source, link }] of files) {
    const parent = await ensureExportDirectory(target, dirname(local));
    const entry = join(parent, basename(local));
    if (link) {
      const reference = join(target, link.target);
      const linked = await canonicalSandboxPath(reference);
      if (!inside(target, linked)) { skipped.push(local.split(sep).join('/')); files.delete(local); continue; }
      await symlink(relative(parent, reference) || '.', entry, link.type);
    } else await copyFileCowBestEffort(source, entry);
  }
  return { destination: target, files: [...files.keys()], skipped };
}
