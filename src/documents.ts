import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { failedPrecondition, invalidArgument, notFound } from '@hikoo-core/ai-law-contracts';
import { workspacePaths } from '@hikoo-core/ai-scroll-spec';
import type { WorkspaceDocumentSummary } from './contract.js';
import { absent } from './paths.js';

const PREVIEW_BYTES = 512 * 1024;
const textExtensions = new Set(['.md', '.markdown', '.txt', '.rst', '.adoc', '.json', '.yaml', '.yml']);
const isDocument = (name: string) => textExtensions.has(extname(name).toLowerCase());
const missing = (error: unknown) => { if (!absent(error)) throw error; };

async function docsDirectory(root: string) {
  const path = workspacePaths(root).docs;
  const info = await lstat(path).catch(missing);
  if (!info) return;
  if (!info.isDirectory() || await realpath(path) !== path)
    throw failedPrecondition('The workspace docs folder must be a regular directory.');
  return path;
}

export async function listWorkspaceDocuments(root: string) {
  const base = await docsDirectory(root), documents: WorkspaceDocumentSummary[] = [];
  if (!base) return { documents };
  async function visit(directory: string) {
    if (await realpath(directory).catch(missing) !== directory) return;
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(missing) ?? []) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile() && isDocument(entry.name)) {
        const info = await lstat(file).catch(missing);
        if (info?.isFile() && await realpath(file).catch(missing) === file) {
          documents.push({ path: relative(base!, file).split(sep).join('/'), name: entry.name,
            size: info.size, mtime: info.mtime.toISOString() });
        }
      }
    }
  }
  await visit(base);
  return { documents: documents.sort((a, b) => a.path.localeCompare(b.path)) };
}

export async function readWorkspaceDocument(root: string, path: string) {
  const parts = path.split('/');
  if (/[\\\0]/.test(path) || parts.some(p => !p || p === '..' || p === '.') || !isDocument(path))
    throw invalidArgument('Expected a text document path relative to docs/.');
  const base = await docsDirectory(root);
  if (!base) throw notFound('Workspace document not found.');
  const file = join(base, ...parts);
  const actual = await realpath(file).catch(missing);
  if (!actual) throw notFound('Workspace document not found.');
  if (actual !== file) throw invalidArgument('Document paths cannot contain symbolic links.');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat(), current = await lstat(file);
    if (!info.isFile() || !current.isFile() || info.dev !== current.dev || info.ino !== current.ino || await realpath(file) !== file)
      throw invalidArgument('Expected a regular file in docs/.');
    if (info.size > PREVIEW_BYTES) throw failedPrecondition('这个文件太大，暂不支持在 Hikoo 内预览。请在访达/文件管理器中直接打开查看。', { code: 'DOCUMENT_TOO_LARGE' });
    const chunks: Buffer[] = [];
    for await (const chunk of handle.createReadStream({ start: 0, end: PREVIEW_BYTES, autoClose: false })) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (bytes.length > PREVIEW_BYTES) throw failedPrecondition('这个文件太大，暂不支持在 Hikoo 内预览。请在访达/文件管理器中直接打开查看。', { code: 'DOCUMENT_TOO_LARGE' });
    try { return { path, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }; }
    catch { throw invalidArgument('The document is not UTF-8 text.'); }
  } finally { await handle.close(); }
}
