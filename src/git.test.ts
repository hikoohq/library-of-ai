import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { isVortexError } from '@hikoo-core/ai-law-contracts';
import { worktreePath } from '@hikoo-core/ai-scroll-spec';
import { JsonRpcPeer, LineTransport, runProcess, type ProcessResult, type RunProcessOptions } from '@hikoo-core/ai-tide-core';
import { createWorktree, git, hasLinkedWorktree, inspectLinkedWorktree, listWorktrees, normalizeClonePaths, removeWorktree, scanWorktreePaths } from './git.js';
import { parseWorktreeRegistrations } from './workspace-git.js';
import { readFile } from 'node:fs/promises';

const missingDevDir = 'xcrun: error: missing DEVELOPER_DIR path';
// Windows can briefly retain handles in a fixture after its Git process exits.
const gitFixtureCleanup = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 } as const;

test('worktree registrations convert Git for Windows paths and preserve the record flags', () => {
  const output = [
    'worktree D:/ws/worktrees/member/repo\0HEAD 123',
    'worktree d:/ws/repo/\0locked',
    'worktree d:/ws/repo with space/\0prunable gitdir file points to non-existent location',
    'worktree //server/share/checkout\0locked fixture reason\0prunable',
  ].join('\0\0') + '\0\0';
  assert.deepEqual(parseWorktreeRegistrations(output, 'win32'), [
    { path: 'D:\\ws\\worktrees\\member\\repo', locked: false, prunable: false },
    { path: 'D:\\ws\\repo', locked: true, prunable: false },
    { path: 'D:\\ws\\repo with space', locked: false, prunable: true },
    { path: '\\\\server\\share\\checkout', locked: true, prunable: true },
  ]);
  for (const platform of ['darwin', 'linux'] as const) {
    assert.deepEqual(parseWorktreeRegistrations(output, platform), [
      { path: 'D:/ws/worktrees/member/repo', locked: false, prunable: false },
      { path: 'd:/ws/repo/', locked: true, prunable: false },
      { path: 'd:/ws/repo with space/', locked: false, prunable: true },
      { path: '//server/share/checkout', locked: true, prunable: true },
    ]);
  }
});

test('a worktree RPC stays pending beyond two minutes and returns the completed checkout', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'library-worktree-rpc-')));
  t.after(async () => {
    // Catch an active timer mock before fs.rm loads its retry timer.
    await new Promise<void>(resolve => { setTimeout(resolve, 0); });
    await rm(root, gitFixtureCleanup);
  });
  const repo = { id: 'repo', path: join(root, 'source') };
  await mkdir(repo.path);
  await git(repo.path, ['init', '-q']);
  await git(repo.path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  await git(repo.path, ['branch', 'feature']);

  const timeoutModule = new URL('../../vortex-of-ai/packages/ai-throne-runtime/dist/turn-rpc.js', import.meta.url);
  const { hostCallTimeoutMs } = await import(timeoutModule.href) as {
    hostCallTimeoutMs(method: string, params: object): number;
  };
  const requests = new PassThrough(), responses = new PassThrough();
  const client = new JsonRpcPeer(new LineTransport({ input: responses, output: requests }));
  const server = new JsonRpcPeer(new LineTransport({ input: requests, output: responses }));
  t.after(() => { client.close(); server.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let notifyCheckout!: () => void;
    const checkoutStarted = new Promise<void>(resolve => { notifyCheckout = resolve; });
    const run: typeof runProcess = async (command, args = [], options) => {
      if (args.includes('worktree') && args.includes('add')) {
        const checkout = new Promise<void>(resolve => { setTimeout(resolve, 180_000); });
        notifyCheckout();
        await checkout;
      }
      return runProcess(command, args, options);
    };
    let operation!: ReturnType<typeof createWorktree>;
    const method = 'worktrees.create';
    server.onRequest(method, () => operation = createWorktree(root, repo, 'member', 'feature', undefined, { forceCopy: true, run }));
    const response = client.call(method, {}, hostCallTimeoutMs(method, {}));
    void response.catch(() => {});
    await Promise.race([checkoutStarted, response.then(() => assert.fail('RPC finished before Git worktree add'))]);
    t.mock.timers.tick(180_000);
    const created = await operation;
    assert.equal(created.path, worktreePath(root, 'member', repo.id));
    assert.deepEqual(await response, created);
  } finally { t.mock.timers.reset(); }
});

test('worktree add gives a slow checkout ten minutes and rolls back a partially registered checkout', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'library-worktree-rollback-')));
  t.after(() => rm(root, gitFixtureCleanup));
  const repo = { id: 'repo', path: join(root, 'source') };
  await mkdir(repo.path);
  await git(repo.path, ['init', '-q']);
  await git(repo.path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  await git(repo.path, ['branch', 'feature']);
  const target = worktreePath(root, 'member', repo.id);
  let timeout: number | undefined;
  const run: typeof runProcess = async (command, args = [], options) => {
    const result = await runProcess(command, args, options);
    if (args.includes('worktree') && args.includes('add')) {
      assert.equal(result.code, 0, result.stderr);
      timeout = options?.timeoutMs;
      await writeFile(join(target, 'partial'), 'checkout material');
      return { ...result, timedOut: true };
    }
    return result;
  };
  await assert.rejects(createWorktree(root, repo, 'member', 'feature', undefined, { forceCopy: true, run }),
    { code: 'FAILED_PRECONDITION' });
  assert.equal(timeout, 600_000);
  await assert.rejects(readFile(join(target, 'partial')), { code: 'ENOENT' });
  assert.ok(!(await git(repo.path, ['worktree', 'list', '--porcelain'])).includes('refs/heads/feature'));
  const retry = await createWorktree(root, repo, 'member', 'feature', undefined, { forceCopy: true });
  assert.equal(retry.path, target);
});

test('worktree rollback preserves a pre-existing destination and removes its own half-created directory', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'library-worktree-partial-')));
  t.after(() => rm(root, gitFixtureCleanup));
  const repo = { id: 'repo', path: join(root, 'source') };
  await mkdir(repo.path);
  await git(repo.path, ['init', '-q']);
  await git(repo.path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-qm', 'fixture']);
  await git(repo.path, ['branch', 'feature']);
  const existing = worktreePath(root, 'existing', repo.id), partial = worktreePath(root, 'member', repo.id);
  await mkdir(existing, { recursive: true });
  await writeFile(join(existing, 'user.txt'), 'keep');
  const run: typeof runProcess = async (command, args = [], options) => {
    if (!(args.includes('worktree') && args.includes('add'))) return runProcess(command, args, options);
    assert.equal(options?.timeoutMs, 30);
    await writeFile(join(partial, 'partial'), 'checkout material');
    return { code: null, signal: null, stdout: '', stderr: '', timedOut: true };
  };
  const options = { forceCopy: true, run, worktreeTimeoutMs: 30 };
  await assert.rejects(createWorktree(root, repo, 'existing', 'feature', undefined, options),
    { details: { code: 'WORKTREE_DIR_EXISTS' } });
  await assert.rejects(createWorktree(root, repo, 'member', 'feature', undefined, options), { code: 'FAILED_PRECONDITION' });
  assert.equal(await readFile(join(existing, 'user.txt'), 'utf8'), 'keep');
  await assert.rejects(readdir(partial), { code: 'ENOENT' });
});

test('one rev-parse validates a linked worktree and reads its branch', async t => {
  const base = await mkdtemp(join(tmpdir(), 'library-git-trace-'));
  t.after(() => rm(base, gitFixtureCleanup));
  const root = await realpath(base), repo = join(root, 'source repo');
  await mkdir(repo);
  await git(repo, ['init', '-q']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  const path = worktreePath(root, 'member', 'repository');
  await mkdir(dirname(path), { recursive: true });
  await git(repo, ['worktree', 'add', '-q', '-b', 'trial', path]);
  await writeFile(join(path, 'pending'), 'untracked');
  const trace = join(root, 'git.trace'), previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  t.after(() => { if (previous === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = previous; });
  const commands = async () => (await readFile(trace, 'utf8')).match(/\b(rev-parse|status)\b/g) ?? [];
  for (const args of [['--show-toplevel'], ['--git-common-dir'], ['--git-dir'], ['--abbrev-ref', 'HEAD']])
    await git(path, ['rev-parse', ...args]);
  await git(path, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  assert.deepEqual(await commands(), ['rev-parse', 'rev-parse', 'rev-parse', 'rev-parse', 'status']);
  await writeFile(trace, '');
  const linked = await inspectLinkedWorktree(path, 'member', 'repository');
  assert.deepEqual(await commands(), ['rev-parse', 'status']);
  assert.equal(linked?.branch, 'trial');
  assert.deepEqual(linked?.changes, ['pending']);
  assert.equal(await realpath(linked!.commonDir), await realpath(join(repo, '.git')));
  await writeFile(trace, '');
  assert.equal(await hasLinkedWorktree(root, 'member', 'repository'), true);
  assert.deepEqual(await commands(), ['rev-parse']);
  t.diagnostic('linked worktree Git calls: rev-parse 4 to 1, total 5 to 2');
});

test('git classifies missing Git and macOS tools without changing other results', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'library-git-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const args = ['rev-parse', 'HEAD'];
  const invoke = (result: Partial<ProcessResult>, options: { cwd?: string; allowMissing?: boolean; args?: string[] } = {}) =>
    git(options.cwd ?? cwd, options.args ?? args, {
      allowMissing: options.allowMissing,
      platform: 'linux',
      run: async () => ({ code: 1, signal: null, stdout: '', stderr: '', timedOut: false, ...result }),
    });
  const failure = (reason: string, code?: string, failedArgs = args) => ({
    code: 'FAILED_PRECONDITION',
    details: { args: failedArgs, reason, ...(code && { code }) },
  });
  const missing = 'GIT_NOT_INSTALLED';
  const enoent = 'spawn git ENOENT';
  const xcrun = 'xcrun: error: invalid active developer path (test-developer-tools), missing xcrun';

  await assert.rejects(invoke({ code: null, error: enoent }), {
    ...failure(enoent, missing),
    message: /xcode-select --install.*Git for Windows.*Linux/,
  });
  await assert.rejects(invoke({ code: null, error: enoent }, { cwd: join(cwd, 'missing') }), failure(enoent));
  await assert.rejects(invoke({ stderr: xcrun }, { allowMissing: true }), failure(xcrun, missing));
  for (const stderr of [missingDevDir, 'xcode-select: note: no developer tools were found', 'xcode-select --install']) {
    await assert.rejects(invoke({ stderr }), failure(stderr, missing));
  }

  const notRepo = 'fatal: not a git repository';
  await assert.rejects(invoke({ stderr: notRepo }), failure(notRepo, 'GIT_NOT_REPO'));
  const worktreeArgs = ['worktree', 'add', 'checkout', 'trial'];
  for (const stderr of ['fatal: checkout already exists', 'fatal: trial is already used by worktree']) {
    await assert.rejects(invoke({ stderr }, { args: worktreeArgs }), failure(stderr, 'GIT_BRANCH_OR_DIR_CONFLICT', worktreeArgs));
  }
  for (const stderr of [
    'fatal: tool reported ENOENT',
    'fatal: invalid reference',
    "fatal: 'xcode-select --install' is not a valid branch name",
  ]) {
    await assert.rejects(invoke({ stderr }), failure(stderr));
  }
  assert.equal(await invoke({ code: 0, stdout: 'ok\n', stderr: xcrun }), 'ok\n');
  assert.equal(await invoke({}, { allowMissing: true }), '');
});

test('clone paths report structured reasons for invalid repository-relative selections', () => {
  for (const [path, reason] of [
    ['/absolute', 'absolute'],
    ['C:\\absolute', 'absolute'],
    ['C:relative', 'absolute'],
    ['~/cache', 'absolute'],
    ['../escape', 'escape'],
    ['sub/../docs', 'escape'],
    ['sub\\..\\docs', 'escape'],
    ['.git/config', 'reserved'],
    ['.hikoo', 'reserved'],
    ['./.hikoo/cache', 'reserved'],
    ['cache/.HiKoo/files', 'reserved'],
    ['cache/.git/files', 'reserved'],
    ['   ', 'empty'],
    ['.', 'empty'],
    ['nul\0path', 'invalid-character'],
    [42, 'type'],
  ] as const) {
    assert.throws(() => normalizeClonePaths([path]), {
      code: 'INVALID_ARGUMENT', details: { code: 'INVALID_CLONE_PATH', path, reason },
    });
  }
  assert.deepEqual(normalizeClonePaths([' cache/ ', 'cache/sub', 'other']), ['cache', 'other']);
  assert.deepEqual(normalizeClonePaths(['.\\cache\\sub\\', 'cache/sub/child']), ['cache/sub']);
});

async function cltFixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'library-git-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cltDir = join(cwd, 'clt');
  const cltGit = join(cltDir, 'usr', 'bin', 'git');
  await mkdir(dirname(cltGit), { recursive: true });
  await writeFile(cltGit, '', { mode: 0o755 });
  return { cwd, cltDir, cltGit };
}

const missingResult: ProcessResult = { code: 1, signal: null, stdout: '', stderr: missingDevDir, timedOut: false };

test('macOS Git retries with the CLT executable and the original process options', async t => {
  const { cwd, cltDir, cltGit } = await cltFixture(t);
  const args = ['rev-parse', 'HEAD'];
  const safeArgs = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
  for (const DEVELOPER_DIR of [undefined, ' ', 'relative', join(cwd, 'missing')]) {
    const env = { DEVELOPER_DIR, PATH: process.env.PATH, OTHER: 'preserved' };
    const processOptions = { env, stdin: 'input', maxOutputBytes: 1024 };
    const calls: { command: string; args?: string[]; options?: RunProcessOptions }[] = [];
    const stdout = await git(cwd, args, {
      ...processOptions, platform: 'darwin', cltDir,
      run: async (command, args, options) => {
        calls.push({ command, args, options });
        return command === 'git' ? missingResult : { ...missingResult, code: 0, stderr: '', stdout: 'commit\n' };
      },
    });
    assert.equal(stdout, 'commit\n');
    assert.deepEqual(calls.map(({ command, args, options }) => ({
      command, args, cwd: options?.cwd, stdin: options?.stdin, maxOutputBytes: options?.maxOutputBytes, env: options?.env,
    })), [
      { command: 'git', args: safeArgs, cwd, ...processOptions },
      { command: cltGit, args: safeArgs, cwd, ...processOptions, env: { ...env, DEVELOPER_DIR: cltDir } },
    ]);
  }
});

test('host Git ignores repository hooks and fsmonitor during a worktree checkout', async t => {
  const base = await mkdtemp(join(tmpdir(), 'library-git-'));
  t.after(() => rm(base, gitFixtureCleanup));
  const repo = join(base, 'repo'), worktree = join(base, 'checkout');
  await git(base, ['init', repo]);
  await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', 'Base']);
  const monitor = join(repo, '.git', 'fsmonitor-fixture');
  const hooks = join(repo, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(monitor, '#!/bin/sh\nprintf "fixture fsmonitor ran\\n" >&2\nexit 1\n', { mode: 0o700 });
  await writeFile(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await git(repo, ['config', '--local', 'core.fsmonitor', monitor]);
  await git(repo, ['config', '--local', 'core.hooksPath', hooks]);
  await git(repo, ['worktree', 'add', '-b', 'fixture', worktree]);
  const status = await git(worktree, ['status', '--porcelain'], {
    run: async (command, args, options) => {
      const result = await runProcess(command, args, options);
      assert.doesNotMatch(result.stderr, /fixture fsmonitor ran/);
      return result;
    },
  });
  assert.equal(status, '');
});

test('removing a worktree prunes empty parents and preserves sibling worktrees', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'library-worktree-parents-')));
  t.after(() => rm(root, gitFixtureCleanup));
  await git(root, ['init', '-q']);
  await git(root, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '--allow-empty', '-qm', 'Initial']);
  const first = worktreePath(root, 'reviewer', 'first'), second = worktreePath(root, 'reviewer', 'second');
  const memberDir = dirname(first);
  await mkdir(memberDir, { recursive: true });
  await git(root, ['worktree', 'add', '-q', '-b', 'first', first]);
  await git(root, ['worktree', 'add', '-q', '-b', 'second', second]);

  await removeWorktree(root, 'reviewer', 'first');
  assert.deepEqual(await readdir(memberDir), ['second']);
  await removeWorktree(root, 'reviewer', 'second');
  await assert.rejects(readdir(dirname(memberDir)), { code: 'ENOENT' });
});

test('listing worktrees skips bad links in scan order and still reports missing Git', async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'library-worktrees-')));
  t.after(() => rm(base, gitFixtureCleanup));
  const root = join(base, 'workspace'), repo = join(base, 'repo');
  const damaged = worktreePath(root, 'broken', 'app');
  await mkdir(damaged, { recursive: true });
  await writeFile(join(damaged, '.git'), 'gitdir: ' + join(base, 'missing-gitdir') + '\n');
  await git(base, ['init', '-q', repo]);
  await git(repo, ['-c', 'user.name=Tests', '-c', 'user.email=tests@example.invalid', 'commit', '--allow-empty', '-qm', 'Initial']);
  for (const member of ['first', 'second']) {
    const path = worktreePath(root, member, 'app');
    await mkdir(dirname(path), { recursive: true });
    await git(repo, ['worktree', 'add', '-q', '-b', member, path]);
  }
  const expected = (await scanWorktreePaths(root)).filter(tree => tree.path !== damaged).map(tree => tree.path);
  assert.deepEqual((await listWorktrees(root)).map(tree => tree.path), expected);

  const originalPath = process.env.PATH;
  try {
    process.env.PATH = base;
    await assert.rejects(listWorktrees(root), error =>
      isVortexError(error) && error.code === 'FAILED_PRECONDITION' && error.details?.code === 'GIT_NOT_INSTALLED');
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test('CLT fallback skips ineligible failures and surfaces the retry error', async t => {
  const { cwd, cltDir, cltGit } = await cltFixture(t);
  const notRepo = 'fatal: not a git repository';
  const spawnError = 'spawn git ENOENT';
  const scenarios = [
    { name: 'CLT is missing', options: { cltDir: join(cwd, 'missing-clt') }, code: 'GIT_NOT_INSTALLED' },
    { name: 'an explicit developer directory is valid', options: { env: { DEVELOPER_DIR: cltDir } }, code: 'GIT_NOT_INSTALLED' },
    { name: 'the platform is not macOS', options: { platform: 'linux' as const }, code: 'GIT_NOT_INSTALLED' },
    { name: 'the first process timed out', first: { timedOut: true }, code: 'GIT_NOT_INSTALLED' },
    { name: 'the first process failed to spawn', first: { code: null, error: spawnError }, code: 'GIT_NOT_INSTALLED' },
    { name: 'a Git error quotes a CLT diagnostic', first: { code: 128, stderr: "fatal: pathspec '" + missingDevDir + "' did not match any files" } },
    { name: 'the retry still has no developer tools', retry: {}, code: 'GIT_NOT_INSTALLED' },
    { name: 'the CLT executable disappears before the retry', retry: { code: null, error: spawnError }, code: 'GIT_NOT_INSTALLED' },
    { name: 'the retry reaches Git and reports a repository error', retry: { code: 128, stderr: notRepo }, code: 'GIT_NOT_REPO' },
  ];
  for (const { name, options, first, retry, code } of scenarios) {
    await t.test(name, async () => {
      const commands: string[] = [];
      const reason = retry?.error ?? retry?.stderr ?? first?.error ?? first?.stderr ?? missingDevDir;
      await assert.rejects(git(cwd, ['status'], {
        platform: 'darwin', cltDir, env: {}, ...options,
        run: async command => {
          commands.push(command);
          return { ...missingResult, ...(command === 'git' ? first : retry) };
        },
      }), { code: 'FAILED_PRECONDITION', details: { args: ['status'], reason, ...(code && { code }) } });
      assert.deepEqual(commands, retry ? ['git', cltGit] : ['git']);
    });
  }
});
