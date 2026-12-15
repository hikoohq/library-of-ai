import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { listWorkspaceDocuments, readWorkspaceDocument } from './documents.js';

test('workspace document preview reads nested UTF-8 and rejects escapes and non-text files', async t => {
  const root = await realpath(await mkdtemp(join(process.cwd(), '.library-docs-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await listWorkspaceDocuments(root), { documents: [] });
  const docs = join(root, 'docs');
  await mkdir(join(docs, 'guides'), { recursive: true });
  const path = 'guides/start.md', text = '# 项目实录\n';
  await writeFile(join(docs, path), text);
  await writeFile(join(root, 'private.md'), 'secret');
  await symlink(join(root, 'private.md'), join(docs, 'alias.md'));
  await symlink(root, join(docs, 'outside'));
  await writeFile(join(docs, 'binary.png'), Buffer.from([0xff]));
  const { documents } = await listWorkspaceDocuments(root);
  assert.deepEqual(documents.map(({ path, name, size }) => ({ path, name, size })), [{ path, name: 'start.md', size: Buffer.byteLength(text) }]);
  assert.deepEqual(await readWorkspaceDocument(root, path), { path, text });
  for (const forbidden of ['../private.md', '/private.md', 'alias.md', 'outside/private.md', 'binary.png'])
    await assert.rejects(readWorkspaceDocument(root, forbidden), { code: 'INVALID_ARGUMENT' });
  await writeFile(join(docs, 'bad.md'), Buffer.from([0xff]));
  await assert.rejects(readWorkspaceDocument(root, 'bad.md'), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(readWorkspaceDocument(root, 'missing.md'), { code: 'NOT_FOUND' });
});
