import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { TextDecoder } from 'node:util';
import { DETAIL_CODES, LOCAL_MEDIA_HEADER_BYTES, alreadyExists, detectLocalMediaFormat, failedPrecondition, forbidden, invalidArgument,
  isSupportedLocalMediaExtension, isVortexError, notFound, notSupported, type LocalMediaStreamResponse } from '@hikoo-core/ai-law-contracts';
import { acquireWorkspaceArtifactLock, inspectWorkspacePath, verifyWorkspacePath, workspaceRelativePath } from '@hikoo-core/ai-scroll-spec';
import type { WorkspaceDirtyGitConfirmation, WorkspaceFileCreateInput, WorkspaceFileCreateResponse, WorkspaceFileEntry,
  WorkspaceFileOpenInput, WorkspaceFileOpenResponse, WorkspaceFileReadInput, WorkspaceFileReadResponse, WorkspaceFileRevealInput,
  WorkspaceFileRevealResponse, WorkspaceFilesListInput, WorkspaceFilesListResponse, WorkspaceFilesTrashInput, WorkspaceFilesTrashResponse,
  WorkspaceFileWriteInput, WorkspaceFileWriteResponse } from './contract.js';
import { blockedTrash, cleanupActivity, collapsePaths, incompleteScanBlocker, moveWorkspaceItem, pruneWorkspaceMetadata,
  snapshotRepoPaths, trashActivityBlocker, trashBlocker, trashFailure } from './workspace-trash.js';
import { dirtyRepoDetail, gitRisks, scanWorkspaceGit, workspaceRevision, type WorkspaceGitRepo } from './workspace-git.js';
import { includesPath, internalPath, ioMissing, sameEntry, scanWorkspaceShallow, scanWorkspaceTree, workspaceFileScope, workspaceLocation,
  type TreeNode, type WorkspaceFileScope } from './workspace-tree.js';
import { inside } from './paths.js';
import type { Workspaces } from './workspaces.js';

const previewBytes = 512 * 1024, pictureBytes = 10 * 1024 * 1024;
const hiddenNames = new Set(['node_modules', '.git', '.hikoo']);
const hiddenPath = (path: string) => path.split('/').some(part => hiddenNames.has(part.toLowerCase()));
const pictureExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const etag = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const utf8 = () => new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
const mtime = (info: { mtime: Date }) => info.mtime.toISOString();
const readonly = (message: string) => failedPrecondition(message, { code: 'READONLY_PATH' });
const fileConflict = () => failedPrecondition('文件已变化，请重新读取后保存。', { code: 'FILE_CONFLICT' });

function imageMime(path: string, bytes: Buffer): string | undefined {
  const ext = extname(path).toLowerCase();
  if (ext === '.png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if ((ext === '.jpg' || ext === '.jpeg') && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  const header = bytes.subarray(0, 12).toString('ascii');
  if (ext === '.gif' && /^GIF8[79]a/.test(header)) return 'image/gif';
  if (ext === '.webp' && header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
}

function parseText(bytes: Buffer, partial = false) {
  if (bytes.includes(0)) return;
  try { return utf8().decode(bytes, { stream: partial }); } catch { return undefined; }
}

function checkVisible(scope: WorkspaceFileScope, path: string) {
  if (scope.protectedPaths.some(parent => inside(parent, path))) throw forbidden('Path belongs to another registered location.');
}

async function readRegular(target: Awaited<ReturnType<typeof inspectWorkspacePath>>, limit: number) {
  if (!target.info.isFile()) throw readonly('Only regular files can be opened.');
  const file = await open(target.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || !sameEntry(before, target.info)) throw fileConflict();
    await verifyWorkspacePath(target.root, target.relativePath, target.identity);
    const buffer = Buffer.alloc(Math.min(limit, before.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
      throw fileConflict();
    return { bytes: buffer.subarray(0, offset), info: after };
  } finally { await file.close(); }
}

function changedPaths(repos: WorkspaceGitRepo[]) {
  const paths = new Map<string, NonNullable<WorkspaceFileEntry['gitStatus']>>(), counts = new Map<string, number>();
  for (const { changes, summary } of repos) {
    for (const [path, status] of changes) {
      const full = summary.relativePath ? summary.relativePath + '/' + path : path;
      if (paths.has(full)) continue;
      paths.set(full, status);
      for (let parent = full; parent !== '.'; parent = posix.dirname(parent)) {
        counts.set(parent, (counts.get(parent) ?? 0) + 1);
      }
    }
  }
  return { paths, counts };
}

function listEntry(node: TreeNode, gitRoots: ReadonlySet<string>, changes: ReturnType<typeof changedPaths>,
  clonedPaths: ReadonlySet<string>): WorkspaceFileEntry {
  const rel = node.relativePath;
  const dirty = changes.counts.get(rel);
  return { name: basename(node.path), relativePath: rel,
    kind: node.info.isDirectory() ? 'dir' : node.info.isSymbolicLink() ? 'symlink' : 'file',
    size: node.bytes, mtime: mtime(node.info), sizePartial: node.bytesPartial || undefined,
    hidden: hiddenPath(rel) || undefined, protected: Boolean(node.protected || internalPath(rel)) || undefined,
    isCloned: clonedPaths.has(rel) || undefined, isGitRepo: gitRoots.has(rel) || undefined,
    gitStatus: changes.paths.get(rel) ?? (dirty ? 'dirty' : undefined), dirtyCount: dirty };
}

async function directGitMarkers(scope: WorkspaceFileScope, entries: readonly TreeNode[], deadline: number) {
  const roots = new Set<string>();
  for (const node of entries) {
    if (performance.now() >= deadline) break;
    if (!node.info.isDirectory()) continue;
    const marker = join(node.path, '.git');
    if (scope.protectedPaths.some(path => inside(path, marker))) continue;
    try {
      if (await realpath(node.path) !== node.path) continue;
      const info = await lstat(marker);
      if (info.dev === node.info.dev && (info.isFile() || info.isDirectory())) roots.add(node.relativePath);
    } catch (error) {
      if (!ioMissing(error) && !['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return roots;
}

export class WorkspaceFiles {
  constructor(private readonly service: Workspaces) {}

  async list(input: WorkspaceFilesListInput): Promise<WorkspaceFilesListResponse> {
    const scope = await workspaceFileScope(this.service, input.workspaceId);
    const relativePath = workspaceRelativePath(input.relativePath, true);
    const target = await inspectWorkspacePath(scope.root, relativePath, true);
    checkVisible(scope, target.path);
    if (!target.info.isDirectory()) throw invalidArgument('Expected a workspace directory.');
    const shallow = input.shallow === true && input.onlyChanged !== true;
    const scanPath = input.onlyChanged ? '' : relativePath;
    const { nodes, rootNode, deadline } = shallow ? await scanWorkspaceShallow(scope, target) : await scanWorkspaceTree(scope, scanPath);
    const truncated = (input.onlyChanged ? rootNode.incomplete : rootNode.directIncomplete) || undefined;
    const direct = [...nodes.values()].filter(node => node.relativePath && node.relativePath !== relativePath &&
      posix.dirname(node.relativePath) === (relativePath || '.') && !node.protected &&
      (node.info.isFile() || node.info.isDirectory() || node.info.isSymbolicLink()));
    const repos = shallow ? [] : await scanWorkspaceGit(scope, nodes, undefined, scanPath);
    const clones = new Set(scope.document.clonedPaths?.map(entry => entry.path));
    const changes = changedPaths(repos), gitRoots = shallow ? await directGitMarkers(scope, direct, deadline)
      : new Set(repos.map(repo => repo.summary.relativePath));
    const entry = (node: TreeNode) => listEntry(node, gitRoots, changes, clones);
    let entries: WorkspaceFileEntry[];
    if (input.onlyChanged) {
      const byPath = new Map<string, WorkspaceFileEntry>();
      for (const [full, gitStatus] of changes.paths) {
        const node = nodes.get(full);
        if (node?.protected || scope.protectedPaths.some(parent => inside(parent, join(scope.root, full))) ||
            (!input.showHidden && hiddenPath(full))) continue;
        const row = node ? entry(node) : { name: posix.basename(full), relativePath: full, kind: 'file' as const, size: 0, mtime: new Date(0).toISOString() };
        byPath.set(full, { ...row, gitStatus, changeReason: 'git' });
      }
      const recent = [...nodes.values()].filter(node => node.info.isFile() && !node.protected && !hiddenPath(node.relativePath) &&
        !repos.some(repo => includesPath(repo.summary.relativePath, node.relativePath)))
        .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs).slice(0, 50);
      for (const node of recent) byPath.set(node.relativePath, { ...entry(node), changeReason: 'recent' });
      entries = [...byPath.values()];
    } else {
      entries = direct.filter(node => input.showHidden || !hiddenNames.has(basename(node.path).toLowerCase())).map(entry);
      entries.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name));
    }
    const docs = join(scope.root, 'docs');
    const hasDocsDir = await lstat(docs).then(info => info.isDirectory() && !scope.protectedPaths.some(path => inside(path, docs)),
      error => { if (!ioMissing(error)) throw error; return false; });
    return { workspaceId: input.workspaceId, rootPath: scope.root, relativePath, hasDocsDir,
      hiddenCount: direct.filter(node => hiddenNames.has(basename(node.path).toLowerCase())).length,
      ...(shallow ? { statsPending: true, totalBytesPartial: true }
        : rootNode.relativePath === '' && { totalBytes: rootNode.bytes, totalBytesPartial: rootNode.bytesPartial }),
      entries, repos: repos.map(repo => repo.summary), truncated };
  }

  async read({ workspaceId, relativePath: supplied, includeMedia, includeMediaStream }: WorkspaceFileReadInput): Promise<WorkspaceFileReadResponse> {
    const scope = await workspaceFileScope(this.service, workspaceId);
    const relativePath = workspaceRelativePath(supplied);
    const prefix = posix.dirname(relativePath);
    const parent = await inspectWorkspacePath(scope.root, prefix === '.' ? '' : prefix, true);
    const path = join(parent.path, posix.basename(relativePath));
    checkVisible(scope, path);
    const link = await lstat(path).catch(error => { if (!ioMissing(error)) throw error; });
    if (link?.isSymbolicLink()) return { relativePath, name: basename(path), kind: 'binary', size: link.size,
      mtime: mtime(link), editable: false, readonlyReason: 'SYMLINK' };
    const target = await inspectWorkspacePath(scope.root, relativePath);
    if (isSupportedLocalMediaExtension(target.path)) {
      const { bytes, info } = await readRegular(target, LOCAL_MEDIA_HEADER_BYTES);
      const media = detectLocalMediaFormat(target.path, bytes);
      if (media) {
        const meta = { relativePath, name: basename(target.path), size: info.size, mtime: mtime(info), editable: false };
        if (includeMedia !== true) return { ...meta, kind: 'binary', readonlyReason: 'BINARY' };
        const stream = includeMediaStream === false || internalPath(relativePath) ? undefined :
          await this.service.host.callCapability<LocalMediaStreamResponse>('hikoo.core', 'media.issueWorkspaceStream', { workspaceId, relativePath })
            .catch(error => {
              if (!isVortexError(error) || !['NOT_SUPPORTED', 'NOT_FOUND', 'FORBIDDEN'].includes(error.code)) throw error;
              return undefined;
            });
        return { ...meta, kind: media.kind, mediaMimeType: media.mimeType, ...(stream?.streamUrl && { mediaStreamUrl: stream.streamUrl }) };
      }
    }
    const picture = pictureExtensions.has(extname(target.path).toLowerCase());
    const { bytes, info } = await readRegular(target, picture ? pictureBytes : previewBytes);
    const meta = { relativePath, name: basename(target.path), size: info.size, mtime: mtime(info) };
    const mime = imageMime(target.path, bytes);
    if (mime) return { ...meta, kind: 'image', editable: false, ...(info.size > pictureBytes
      ? { imageTooLarge: true, readonlyReason: 'TOO_LARGE' as const }
      : { imageDataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64') }) };
    const content = parseText(bytes, info.size > bytes.length);
    if (content === undefined) return { ...meta, kind: 'binary', editable: false, readonlyReason: 'BINARY' };
    const isMarkdown = /\.(?:md|markdown)$/i.test(target.path);
    if (info.size > previewBytes)
      return { ...meta, kind: 'text', isMarkdown, content: '', tooLarge: true, truncated: true, editable: false, readonlyReason: 'TOO_LARGE' };
    const reason = internalPath(relativePath);
    return { ...meta, kind: 'text', isMarkdown, content, editable: !reason, readonlyReason: reason,
      ...(!reason && { etag: etag(bytes) }) };
  }

  async write({ workspaceId, relativePath: supplied, content, expectedEtag }: WorkspaceFileWriteInput): Promise<WorkspaceFileWriteResponse> {
    const relativePath = workspaceRelativePath(supplied);
    if (internalPath(relativePath)) throw readonly('工作区或 Git 内部路径为只读。');
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > previewBytes) throw failedPrecondition('文本超过 512 KiB。', { code: 'FILE_TOO_LARGE' });
    const scope = await workspaceFileScope(this.service, workspaceId);
    const checkMissing = (error: unknown) => {
      if (ioMissing(error) || (isVortexError(error) && error.code === 'NOT_FOUND')) {
        throw notFound('文件已被移动或删除。', { code: 'WORKSPACE_FILE_NOT_FOUND', path: relativePath });
      }
    };
    const target = await inspectWorkspacePath(scope.root, relativePath).catch(error => {
      checkMissing(error);
      if (isVortexError(error) && error.code === 'FORBIDDEN') throw readonly(error.message);
      throw error;
    });
    checkVisible(scope, target.path);
    const original = await readRegular(target, previewBytes).catch(error => { checkMissing(error); throw error; });
    if (detectLocalMediaFormat(target.path, original.bytes)) throw readonly('音视频文件只能预览，不能按文本编辑。');
    if (original.info.size > previewBytes) throw failedPrecondition('文本超过 512 KiB。', { code: 'FILE_TOO_LARGE' });
    if (parseText(original.bytes) === undefined || parseText(bytes) === undefined || imageMime(target.path, original.bytes))
      throw readonly('只有有效的 UTF-8 文本可编辑。');
    if (expectedEtag !== etag(original.bytes)) throw fileConflict();
    await access(target.path, constants.W_OK).catch(error => { checkMissing(error); throw readonly('没有文件写权限。'); });
    const temporary = join(dirname(target.path), '.workspace-write-' + randomUUID());
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(bytes);
      await file.chmod(original.info.mode & 0o777);
      await file.sync();
      const current = await verifyWorkspacePath(scope.root, relativePath, target.identity).catch(error => {
        checkMissing(error);
        throw fileConflict();
      });
      const { bytes: currentBytes } = await readRegular(current, previewBytes + 1).catch(error => { checkMissing(error); throw error; });
      if (etag(currentBytes) !== expectedEtag) throw fileConflict();
      await rename(temporary, target.path);
      const info = await file.stat();
      return { relativePath, size: info.size, mtime: mtime(info), etag: etag(bytes) };
    } finally {
      const info = await file.stat().catch(() => undefined);
      const left = await lstat(temporary).catch(() => undefined);
      if (info && left && sameEntry(info, left)) await unlink(temporary).catch(() => undefined);
      await file.close();
    }
  }

  async create({ workspaceId, relativePath: supplied, content = '' }: WorkspaceFileCreateInput): Promise<WorkspaceFileCreateResponse> {
    const requested = workspaceRelativePath(supplied);
    if (internalPath(requested) || hiddenPath(requested)) throw readonly('工作区或 Git 内部路径为只读。');
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > previewBytes) throw failedPrecondition('文本超过 512 KiB。', { code: 'FILE_TOO_LARGE' });
    if (parseText(bytes) === undefined) throw readonly('只有有效的 UTF-8 文本可创建。');
    const scope = await workspaceFileScope(this.service, workspaceId), { root } = scope;
    checkVisible(scope, join(root, requested));
    const name = posix.basename(requested);
    let parent = await inspectWorkspacePath(root, '', true);
    for (const part of requested.split('/').slice(0, -1)) {
      const child = posix.join(parent.relativePath, part);
      const existing = await inspectWorkspacePath(root, child).catch(error => {
        if (!isVortexError(error) || error.code !== 'NOT_FOUND') throw error;
      });
      if (!existing) {
        checkVisible(scope, join(parent.path, part));
        await verifyWorkspacePath(root, parent.relativePath, parent.identity);
        await mkdir(join(parent.path, part)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
      }
      parent = existing ?? await inspectWorkspacePath(root, child);
      checkVisible(scope, parent.path);
      if (!parent.info.isDirectory()) throw readonly('新文件的父路径必须是目录。');
    }
    const relativePath = posix.join(parent.relativePath, name);
    if (internalPath(relativePath) || hiddenPath(relativePath)) throw readonly('工作区或 Git 内部路径为只读。');
    const path = join(parent.path, name);
    checkVisible(scope, path);
    await verifyWorkspacePath(root, parent.relativePath, parent.identity);
    const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST' || error.code === 'EISDIR' || error.code === 'ELOOP')
          throw alreadyExists('已存在同名文件或目录。', { code: 'WORKSPACE_FILE_ALREADY_EXISTS', path: relativePath });
        throw error;
      });
    try {
      await verifyWorkspacePath(root, parent.relativePath, parent.identity);
      const created = await inspectWorkspacePath(root, relativePath);
      if (!sameEntry(created.info, await file.stat())) throw fileConflict();
      await file.writeFile(bytes);
      await file.sync();
      const { info } = await verifyWorkspacePath(root, relativePath, created.identity);
      return { relativePath, name, size: info.size, mtime: mtime(info), etag: etag(bytes) };
    } catch (error) {
      const [owned, current] = await Promise.all([file.stat().catch(() => undefined),
        inspectWorkspacePath(root, relativePath).catch(() => undefined)]);
      if (owned && current && sameEntry(owned, current.info)) await unlink(path).catch(() => undefined);
      throw error;
    } finally {
      await file.close();
    }
  }

  reveal({ workspaceId, relativePath }: WorkspaceFileRevealInput): Promise<WorkspaceFileRevealResponse> {
    return this.service.host.callCapability('hikoo.core', 'locations.revealInFileManager',
      { workspaceId, ...(relativePath !== undefined && { relativePath: workspaceRelativePath(relativePath, true) }) });
  }

  open({ workspaceId, relativePath, chooseApp }: WorkspaceFileOpenInput): Promise<WorkspaceFileOpenResponse> {
    return this.service.host.callCapability('hikoo.core', 'locations.openWorkspaceFile',
      { workspaceId, relativePath: workspaceRelativePath(relativePath), ...(chooseApp && { chooseApp }) });
  }

  async trash(input: WorkspaceFilesTrashInput): Promise<WorkspaceFilesTrashResponse> {
    const root = (await workspaceLocation(this.service, input.workspaceId)).root;
    const unlock = await acquireWorkspaceArtifactLock(root);
    try {
      const scope = await workspaceFileScope(this.service, input.workspaceId);
      if (scope.root !== root) throw forbidden('Workspace root changed.');
      const result: WorkspaceFilesTrashResponse = { trashed: [], skipped: [], freedBytes: 0, prunedRepoIds: [] };
      const paths = [...new Set(input.paths.map(path => path === '.' ? path : workspaceRelativePath(path)))];
      const activity = await cleanupActivity(this.service, scope);
      const eligible: Array<{ path: string; entry: Awaited<ReturnType<typeof inspectWorkspacePath>> }> = [];
      for (const path of paths) {
        const pathKind = internalPath(path);
        const active = path !== '.' && pathKind !== 'GIT_INTERNAL' ? trashActivityBlocker(activity, path, []) : undefined;
        if (active) {
          result.skipped.push({ path, ...blockedTrash(active) });
          continue;
        }
        if (path === '.' || pathKind) {
          result.skipped.push({ path, kind: 'protected', code: 'PROTECTED', reasonCode: 'PROTECTED_PATH', reason: '该工作区路径受保护。' });
          continue;
        }
        const blocked = trashBlocker(scope, path, []);
        if (blocked) {
          result.skipped.push({ path, ...blockedTrash(blocked) });
          continue;
        }
        try {
          eligible.push({ path, entry: await inspectWorkspacePath(root, path) });
        } catch (error) { result.skipped.push({ path, ...trashFailure(error) }); }
      }
      const selected = collapsePaths(eligible, item => item.path);
      if (!selected.length) return result;
      const nodes = new Map<string, TreeNode>();
      const measured: Array<{ path: string; identity: string; bytes: number; directory: boolean }> = [];
      for (const { path, entry } of selected) {
        const directory = entry.info.isDirectory();
        let bytes = entry.info.size;
        if (directory) {
          try {
            const tree = await scanWorkspaceTree(scope, path);
            if (!sameEntry(tree.rootNode.info, entry.info)) throw fileConflict();
            if (tree.rootNode.incomplete) {
              result.skipped.push({ path, ...blockedTrash(incompleteScanBlocker) });
              continue;
            }
            for (const [rel, node] of tree.nodes) nodes.set(rel, node);
            bytes = tree.rootNode.bytes;
          } catch (error) {
            result.skipped.push({ path, ...trashFailure(error) });
            continue;
          }
        }
        measured.push({ path, identity: entry.identity, bytes, directory });
      }
      if (!measured.length) return result;
      const repos = await scanWorkspaceGit(scope, nodes, undefined, measured.map(({ path }) => path));
      const currentActivity = await cleanupActivity(this.service, scope);
      const targets = measured.filter(({ path, directory }) => {
        const blocked = trashActivityBlocker(currentActivity, path, repos) ?? trashBlocker(scope, path, repos, directory);
        if (blocked) result.skipped.push({ path, ...blockedTrash(blocked) });
        return !blocked;
      });
      const risky = gitRisks(repos, targets.map(item => item.path));
      const token = workspaceRevision([input.workspaceId, root, targets.sort((a, b) => a.path.localeCompare(b.path)),
        risky.map(repo => [repo.summary, repo.revision])]);
      if (risky.length && (!input.confirmDirtyGit || input.confirmToken !== token)) {
        throw failedPrecondition('请确认移入废纸篓的 Git 改动。', {
          code: 'GIT_DIRTY_CONFIRM_REQUIRED', confirmToken: token, dirtyRepos: risky.map(dirtyRepoDetail),
        } satisfies WorkspaceDirtyGitConfirmation);
      }
      if (!targets.length) return result;
      const previousPaths = await snapshotRepoPaths(scope);
      for (const target of targets) {
        try {
          const warnings = await moveWorkspaceItem(this.service, scope, target.path, repos, target.identity);
          result.trashed.push(target.path);
          result.freedBytes += target.bytes;
          for (const reason of warnings) result.skipped.push({ path: target.path, code: 'FAILED', kind: 'failed', reasonCode: 'FAILED', reason });
        } catch (error) { result.skipped.push({ path: target.path, ...trashFailure(error) }); }
      }
      if (!result.trashed.length && result.skipped.some(row => row.code === 'TRASH_UNAVAILABLE'))
        throw notSupported('系统废纸篓不可用。', { code: DETAIL_CODES.TRASH_UNAVAILABLE });
      try { result.prunedRepoIds = await pruneWorkspaceMetadata(scope, result.trashed, previousPaths); }
      catch {
        for (const path of result.trashed)
          result.skipped.push({ path, code: 'FAILED', kind: 'failed', reasonCode: 'FAILED', reason: '条目已移入废纸篓，工作区来源或仓库登记尚未同步。' });
      }
      return result;
    } finally { await unlock(); }
  }
}
