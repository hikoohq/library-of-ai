import { randomUUID } from 'node:crypto';
import { access, constants, lstat, open, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  failedPrecondition, HISTORIAN_COMING_SOON_CODE, invalidArgument, isHistorianFeatureEnabled, isVortexError, notFound,
  type CoreIdentityRef, type GlobalHistorianConfig, type HistorianDistillDraft, type HistorianDistillRequest, type HistorianFeatureMode,
  type HistorianJobSnapshot, type HistorianSource, type IdentitiesListResult, type KnowledgeTier,
} from '@hikoo-core/ai-law-contracts';
import {
  checkMarkdownSize, createKnowledgeBase, globalKnowledgeDir, isMarkdownPath, patchGlobalHistorianConfig, readEvents,
  readGlobalHistorianConfig, readGroup, readKnowledgeEntry, readResource, relayThreadPaths, resolveEffectiveHistorianConfig,
  scanKnowledge, validateWorkspaceHistorianConfig, workspacePaths, writeWorkspaceFile,
  type KnowledgeBase, type KnowledgeFolder, type KnowledgeScope, type KnowledgeWorkspaceTarget,
} from '@hikoo-core/ai-scroll-spec';
import { isPathWithin, nonEmptyStringSchema, readJsonFile, readJsonlWindow, SerialQueue, hikooIdSchema, writeJsonAtomic, z } from '@hikoo-core/ai-tide-core';
import { HistorianJobRunner } from '@hikoo-core/ai-tide-core/knowledge-jobs';
import { absent, isId } from './paths.js';
import type { Workspaces } from './workspaces.js';
import type {
  HistorianEntryDetail,
  HistorianEntrySummary,
  HistorianIdentityChoice,
  HistorianStateResponse,
  WorkspaceHistorianConfig,
} from './contract.js';

type HistorianSelection = Pick<HistorianDistillRequest, 'identityId' | 'harnessId'>;
const identityFields = { identityId: hikooIdSchema.optional(), harnessId: hikooIdSchema.optional() };
const atMostOneIdentity = ({ identityId, harnessId }: HistorianSelection) => identityId === undefined || harnessId === undefined;
const identityConflict = 'Choose either a custom identity or a default Harness identity.';

const tierSchema = z.enum(['workspace', 'repo', 'global']);
const selectorSchema = z.strictObject({
  workspaceId: hikooIdSchema.optional(),
  tier: tierSchema,
  repoId: hikooIdSchema.optional(),
});
export const historianGetSchema = z.strictObject({
  workspaceId: hikooIdSchema.optional(), scope: z.enum(['global', 'workspace']).optional(),
}).refine(p => p.scope === 'global' || Boolean(p.workspaceId), 'workspaceId is required for workspace historian settings.');
const identitySlot = hikooIdSchema.or(z.literal('')).optional();
export const historianSaveSchema = z.union([
  z.strictObject({ scope: z.literal('global'), identityId: identitySlot, harnessId: identitySlot })
    .refine(({ identityId, harnessId }) => !(identityId && harnessId), identityConflict),
  z.strictObject({ workspaceId: hikooIdSchema, historian: z.looseObject({}).transform((input, ctx) => {
    if (typeof input.repoDocsRelPath === 'string') input.repoDocsRelPath = input.repoDocsRelPath.trim();
    try { return validateWorkspaceHistorianConfig(input); }
    catch (error) {
      ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) });
      return z.NEVER;
    }
  }) }),
]);
export const historianListSchema = selectorSchema.partial({ tier: true }).extend({ query: z.string().optional() });
export const historianReadEntrySchema = selectorSchema.extend({
  relativePath: z.string().refine(isMarkdownPath, 'Expected a relative .md path without traversal.'),
});
export const historianSaveEntrySchema = historianReadEntrySchema.extend({
  content: z.string(), mode: z.enum(['create', 'overwrite', 'append']).optional(), createOnly: z.boolean().optional(),
});
export const historianRunSchema = z.strictObject({
  workspaceId: hikooIdSchema, scope: tierSchema.optional(), repoId: hikooIdSchema.optional(),
  reason: z.string().optional(), note: z.string().optional(), maxMessages: z.number().int().nonnegative().optional(),
});
export const historianDistillSchema = z.strictObject({
  workspaceId: hikooIdSchema, ...identityFields, instruction: nonEmptyStringSchema,
  targetTier: tierSchema, repoId: hikooIdSchema.optional(), topic: z.string().optional(),
  maxMessages: z.number().int().nonnegative().optional(),
}).refine(atMostOneIdentity, identityConflict);
export const historianJobSchema = z.strictObject({ jobId: nonEmptyStringSchema });

export type {
  HistorianEntryDetail,
  HistorianEntrySummary,
  HistorianIdentityChoice,
  HistorianStateResponse,
  WorkspaceHistorianConfig,
};
export interface HistorianRunStart { started: true; jobId: string; workspaceId: string }
type HistorianChange = { distillJob: Omit<HistorianJobSnapshot, 'draft'> } | ({ jobId: string } & (
  | { status: 'completed'; entriesCount: number }
  | { status: 'failed'; error: string }
));
type WorkLocation = Awaited<ReturnType<Workspaces['location']>>;
type RunInput = z.infer<typeof historianRunSchema>;

const NUMBERED_DOC_RE = /^\d{3,}(?:re)?-.+\.md$/i;

async function relaySources(root: string, workspaceId: string, limit: number): Promise<HistorianSource[]> {
  const base = workspacePaths(root).relayThreads;
  const within = (path: string) => realpath(path).catch(error => { if (!absent(error)) throw error; });
  if (!limit || await within(base) !== base) return [];
  const sources: HistorianSource[] = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isId(entry.name)) continue;
    const { events } = relayThreadPaths(root, entry.name);
    if (await within(events) !== events) continue;
    const file = await open(events, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (!absent(error) && error.code !== 'ELOOP') throw error;
    });
    if (!file) continue;
    try {
      const info = await file.stat();
      if (!info.isFile()) continue;
      const recent: HistorianSource[] = [];
      for (let end = info.size; end > 0 && recent.length < limit;) {
        const page = await readJsonlWindow(file, end, 1024 * 1024);
        for (const line of page.lines.reverse()) {
          let row: { type?: string; seq?: number; ts?: string; text?: string; summary?: string };
          try { row = JSON.parse(line.text); } catch { continue; }
          const content = row?.type === 'subagent-done' ? row.summary : row?.type === 'user' || row?.type === 'assistant' ? row.text : undefined;
          if (typeof content !== 'string' || !content.trim() || typeof row.ts !== 'string') continue;
          recent.push({ id: entry.name + ':' + row.seq, kind: 'session', workspaceId, createdAt: row.ts, title: '多身份接力 · ' + entry.name, content });
          if (recent.length === limit) break;
        }
        end = page.previousEnd;
      }
      sources.push(...recent);
    } finally { await file.close(); }
  }
  return sources;
}

async function collectSources({ root, document }: WorkLocation, maxMessages = 80): Promise<HistorianSource[]> {
  const hasGroup = Boolean(await readGroup(root));
  const { docs, events } = workspacePaths(root);
  const eventDir = dirname(events);
  const messages = maxMessages ? await realpath(eventDir).then(path => {
    if (path !== eventDir) throw invalidArgument('Workspace messages must stay inside their directory.');
    return readEvents(events);
  }).catch(error => { if (absent(error)) return []; throw error; }) : [];
  const sources = messages.filter(event => event.type === 'message').slice(-maxMessages).filter(event => event.text.trim())
    .map((event): HistorianSource => ({
      id: event.id, kind: 'group', workspaceId: document.id, createdAt: event.ts,
      title: document.name + ' · ' + event.from, content: event.text,
    }));
  const folder: KnowledgeFolder = { tier: 'workspace', workspaceId: document.id, root, directory: docs };
  const documents = await scanKnowledge(folder, false);
  const numbered = (entry: { relativePath: string }) => NUMBERED_DOC_RE.test(entry.relativePath);
  const notes = documents.filter(numbered);
  if (!hasGroup && notes.length < 30) notes.push(...documents.filter(entry => !numbered(entry)).slice(0, 30 - notes.length));
  const files = await Promise.all(notes.slice(0, 30).map(async ({ relativePath, sizeBytes, title, excerpt }): Promise<HistorianSource> => {
    const entry = sizeBytes > 512 * 1024 ? undefined : await readKnowledgeEntry(folder, relativePath).catch(error => {
      if (absent(error) || (isVortexError(error) && (error.code === 'INVALID_ARGUMENT' || error.code === 'NOT_FOUND'))) return undefined;
      throw error;
    });
    return { id: relativePath, kind: 'doc', workspaceId: document.id, title: entry?.title ?? title,
      content: entry?.content ?? title + '\n' + excerpt };
  }));
  const sessionSources = await relaySources(root, document.id, maxMessages);
  const recent = [...sources, ...sessionSources].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')).slice(-maxMessages);
  const all = [...recent, ...files];
  if (!all.length) throw failedPrecondition(hasGroup
    ? '当前项目组暂无群聊消息或编号文档可提炼。'
    : '当前工作区暂无可提炼内容，请先在工作区 docs/ 中放入 Markdown 文档再试。',
    hasGroup ? { code: 'HISTORIAN_NO_GROUP_SOURCES' } : { code: 'HISTORIAN_NO_DOCS_SOURCES' });
  return all;
}

async function preflightTarget(folder: KnowledgeFolder): Promise<void> {
  const root = await realpath(folder.root);
  if (!(await lstat(root)).isDirectory()) throw invalidArgument('Expected a knowledge root directory.');
  for (let directory = folder.directory; ; directory = dirname(directory)) {
    const info = await lstat(directory).catch(error => {
      if (!absent(error) || directory === folder.root) throw error;
    });
    if (!info) continue;
    const actual = await realpath(directory);
    if ((directory !== folder.root && !info.isDirectory()) || actual !== resolve(root, relative(folder.root, directory)))
      throw invalidArgument('Expected a knowledge directory without symbolic links.');
    await access(actual, constants.W_OK | constants.X_OK);
    return;
  }
}

export class Historian {
  private readonly lastRun = new Map<string, string>();
  private readonly running = new Set<string>();
  private readonly suspended = new Set<string>();
  private readonly draftWorkspaces = new Map<string, string>();
  private readonly automaticRunners = new Set<HistorianJobRunner>();
  private readonly draftWrites = new SerialQueue();
  private readonly runner: HistorianJobRunner;
  private readonly kb: KnowledgeBase;
  private disposed = false;

  constructor(
    private readonly workspaces: Workspaces,
    private readonly changed: (workspaceId?: string, details?: HistorianChange) => void,
    private readonly draftsDir?: string,
    private readonly historianMode?: HistorianFeatureMode,
  ) {
    this.kb = createKnowledgeBase(this.workspaces.home);
    this.runner = new HistorianJobRunner(workspaces.host, snapshot => {
      const { draft, ...distillJob } = snapshot;
      const workspaceId = this.draftWorkspaces.get(distillJob.jobId);
      if (distillJob.state !== 'running') this.draftWorkspaces.delete(distillJob.jobId);
      const publish = (job = distillJob) => { if (!this.disposed) this.changed(workspaceId, { distillJob: job }); };
      const file = distillJob.state === 'ready' && draft && this.draftFile(distillJob.jobId);
      if (!file) return publish();
      void this.draftWrites.run(() => this.persistDraft(file, snapshot)).then(
        () => publish(),
        error => publish({ ...distillJob, state: 'failed', error: error instanceof Error ? error.message : String(error) }),
      );
    });
  }

  requireFeatureEnabled() {
    if (!isHistorianFeatureEnabled(this.historianMode))
      throw failedPrecondition('知识沉淀功能即将上线，当前暂未开放。', { code: HISTORIAN_COMING_SOON_CODE });
  }

  private draftFile(jobId: string) {
    if (!this.draftsDir) return;
    const file = resolve(this.draftsDir, jobId + '.json');
    if (!isId(jobId) || !isPathWithin(this.draftsDir, file)) throw invalidArgument('Invalid Historian job ID.');
    return file;
  }

  private async persistDraft(file: string, snapshot: HistorianJobSnapshot) {
    await writeJsonAtomic(file, snapshot);
    const dir = dirname(file);
    const older = (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && entry.name.endsWith('.json') && isId(entry.name.slice(0, -5)))
      .map(entry => join(dir, entry.name)).filter(path => path !== file);
    const dated = await Promise.all(older.map(async path => ({ path, mtime: (await lstat(path)).mtimeMs })));
    dated.sort((a, b) => b.mtime - a.mtime);
    await Promise.all(dated.slice(19).map(({ path }) => rm(path, { force: true })));
  }

  isRunning(workspaceId: string): boolean {
    return this.running.has(workspaceId) || [...this.draftWorkspaces.values()].includes(workspaceId);
  }

  suspend(workspaceId: string): void {
    if (this.isRunning(workspaceId))
      throw failedPrecondition('知识沉淀正在运行，请稍后清理。', { code: 'HISTORIAN_BUSY' });
    this.suspended.add(workspaceId);
  }

  forget(workspaceId: string): void {
    this.release(workspaceId);
    this.lastRun.delete(workspaceId);
  }

  release(workspaceId: string): void {
    this.suspended.delete(workspaceId);
  }

  private workspaceTargets({ root, document }: WorkLocation, global: GlobalHistorianConfig, repoId?: string) {
    const { repoDocsRelPath } = resolveEffectiveHistorianConfig(global, document.historian).config;
    const repos = repoId ? [this.workspaces.repo(document, repoId)] : document.repos;
    return [{ workspaceId: document.id, workspaceRoot: root, repoDocsRelPath, repos }];
  }

  async get({ workspaceId, scope }: z.infer<typeof historianGetSchema>): Promise<HistorianStateResponse> {
    const [global, location] = await Promise.all([
      readGlobalHistorianConfig(this.workspaces.home),
      scope === 'global' ? undefined : this.workspaces.location(workspaceId),
    ]);
    const effective = resolveEffectiveHistorianConfig(global, location?.document.historian);
    const historian = effective.config;
    const [core, entries] = await Promise.all([
      this.workspaces.host.callCapability<IdentitiesListResult>('hikoo.core', 'identities.list', { includeDefault: true }),
      this.kb.list(location ? this.workspaceTargets(location, global) : []),
    ]);
    const tierCounts = { workspace: 0, repo: 0, global: 0 };
    for (const entry of entries) tierCounts[entry.tier] += 1;
    const identities = core.identities.map(({ id, ref, default: isDefault, name, description, tags, harnessId, targetId, model, avatar, userTags }) =>
      ({ id, ref, default: isDefault, name, description, tags, harness: harnessId ?? '', targetId, model, avatar, userTags }));
    return {
      scope: location ? 'workspace' : 'global', global,
      ...(location && { workspaceId: location.document.id, effective, lastRunAt: this.lastRun.get(location.document.id) }),
      enabled: historian.enabled, promptOnClose: historian.promptOnClose, historian, tierCounts,
      running: location ? this.running.has(location.document.id) : false, identities,
    };
  }

  async save(params: z.infer<typeof historianSaveSchema>): Promise<HistorianStateResponse> {
    this.requireFeatureEnabled();
    if ('scope' in params) {
      const { scope, ...slots } = params;
      await patchGlobalHistorianConfig(this.workspaces.home, slots);
      this.changed();
      return this.get({ scope });
    }
    const { workspaceId, historian } = params;
    const { root, document } = await this.workspaces.location(workspaceId);
    await writeWorkspaceFile(root, { ...document, historian });
    this.changed(workspaceId);
    return this.get({ workspaceId });
  }

  async listEntries(params: z.infer<typeof historianListSchema>) {
    const search = params.query?.trim().toLowerCase();
    const entries = (await this.kb.list(await this.entryTargets(params), { tier: params.tier }))
      .filter(entry => !search || [entry.relativePath, entry.title, entry.excerpt].some(value => value.toLowerCase().includes(search)))
      .slice(0, 200);
    return { entries };
  }

  private async entryTargets({ workspaceId, tier, repoId }: Partial<KnowledgeScope>) {
    if (tier === 'global') return [];
    if (!workspaceId) throw invalidArgument('workspaceId is required for workspace or repository knowledge.');
    const location = await this.workspaces.location(workspaceId);
    const global = await readGlobalHistorianConfig(this.workspaces.home);
    return this.workspaceTargets(location, global, tier === 'workspace' ? undefined : repoId);
  }

  async readEntry(params: z.infer<typeof historianReadEntrySchema>) {
    return this.kb.read(params, params.relativePath, await this.entryTargets(params));
  }

  async saveEntry(params: z.infer<typeof historianSaveEntrySchema>) {
    this.requireFeatureEnabled();
    const entry = await this.kb.save(params, params.relativePath, params.content,
      params.mode ?? (params.createOnly ? 'create' : 'overwrite'), await this.entryTargets(params));
    this.changed(params.workspaceId);
    return entry;
  }

  private assertAvailable(workspaceId: string): void {
    this.requireFeatureEnabled();
    if (this.disposed || this.suspended.has(workspaceId)) throw failedPrecondition('知识沉淀当前不可启动，请稍后重试。', { code: 'HISTORIAN_UNAVAILABLE' });
  }

  private async identity(global: GlobalHistorianConfig, location?: WorkLocation, override: HistorianSelection = {}): Promise<CoreIdentityRef> {
    const { identityId, harnessId } = override.identityId || override.harnessId
      ? override : resolveEffectiveHistorianConfig(global, location?.document.historian).config;
    const id = identityId ?? harnessId, kind = identityId ? 'identity' : 'harness';
    if (!id) throw failedPrecondition('请先在知识沉淀配置中选择底层身份。', { code: 'HISTORIAN_IDENTITY_REQUIRED' });
    await readResource(this.workspaces.home, kind, id).catch(error => {
      if (absent(error)) throw failedPrecondition('配置的知识沉淀身份不存在，请重新选择。', { code: 'HISTORIAN_IDENTITY_NOT_FOUND' });
      throw error;
    });
    return kind === 'identity' ? { identity: id } : { harness: id };
  }

  async distill(params: z.infer<typeof historianDistillSchema>) {
    const { workspaceId, instruction, targetTier, repoId, topic, maxMessages } = params;
    this.assertAvailable(workspaceId);
    const location = await this.workspaces.location(workspaceId);
    const global = await readGlobalHistorianConfig(this.workspaces.home);
    const { identity, harness } = await this.identity(global, location, params);
    const workspaces = targetTier === 'global' ? [] : this.workspaceTargets(location, global);
    this.kb.resolveFolder({ tier: targetTier, workspaceId, repoId }, workspaces);
    const sources = await collectSources(location, maxMessages);
    const current = await this.workspaces.location(workspaceId);
    this.assertAvailable(workspaceId);
    if (current.root !== location.root) throw failedPrecondition('工作区已变更，请重新提炼。', { code: 'WORKSPACE_CHANGED' });
    const job = this.runner.start({ identityId: identity, harnessId: harness, instruction, sources, targetTier, workspaceId, repoId, cwd: location.root,
      sourceKind: 'workspace', defaultCwd: globalKnowledgeDir(this.workspaces.home), topic });
    this.draftWorkspaces.set(job.jobId, workspaceId);
    return job;
  }

  async jobGet({ jobId }: { jobId: string }) {
    const active = this.runner.get(jobId);
    if (active) return active;
    const file = this.draftFile(jobId);
    const snapshot = file && await readJsonFile<HistorianJobSnapshot>(file);
    if (snapshot && snapshot.jobId === jobId && snapshot.state === 'ready') return snapshot;
    throw notFound('Historian job not found.');
  }

  async jobCancel({ jobId }: { jobId: string }) {
    this.requireFeatureEnabled();
    const snapshot = this.runner.cancel(jobId) ?? await this.jobGet({ jobId });
    const file = this.draftFile(jobId);
    if (file) await this.draftWrites.run(() => rm(file, { force: true }));
    const { draft: _draft, ...status } = snapshot;
    return status;
  }

  async run(params: RunInput): Promise<HistorianRunStart> {
    const { workspaceId, scope, repoId } = params;
    this.assertAvailable(workspaceId);
    if (this.running.has(workspaceId)) throw failedPrecondition('知识沉淀当前不可启动，请稍后重试。', { code: 'HISTORIAN_BUSY' });
    this.running.add(workspaceId);
    try {
      const location = await this.workspaces.location(workspaceId);
      const global = await readGlobalHistorianConfig(this.workspaces.home);
      const ref = await this.identity(global, location);
      const workspaces = scope === 'global' ? [] : this.workspaceTargets(location, global, scope === 'workspace' ? undefined : repoId);
      const targets: KnowledgeFolder[] = [];
      const add = (target: KnowledgeScope) => targets.push(this.kb.resolveFolder(target, workspaces));
      if (!scope || scope === 'workspace') add({ tier: 'workspace', workspaceId });
      if (!scope || scope === 'repo') {
        for (const repo of workspaces[0].repos) add({ tier: 'repo', workspaceId, repoId: repo.id });
      }
      if (!scope || scope === 'global') add({ tier: 'global' });
      if (!targets.length) throw failedPrecondition('工作区尚未登记仓库。', { code: 'HISTORIAN_NO_REPOS' });
      await Promise.all(targets.map(preflightTarget));
      this.assertAvailable(workspaceId);
      const job = { started: true, jobId: randomUUID(), workspaceId } as const;
      setImmediate(() => { void this.finishRun(job, params, location, ref, targets, workspaces); });
      return job;
    } catch (error) {
      this.running.delete(workspaceId);
      throw error;
    }
  }

  private async automaticDraft(request: HistorianDistillRequest): Promise<HistorianDistillDraft> {
    let runner: HistorianJobRunner | undefined;
    try {
      return await new Promise((resolve, reject) => {
        runner = new HistorianJobRunner(this.workspaces.host, snapshot => {
          if (snapshot.draft) resolve(snapshot.draft);
          else if (snapshot.state !== 'running') reject(failedPrecondition(snapshot.error ?? '知识沉淀已停止。'));
        });
        this.automaticRunners.add(runner);
        runner.start(request);
      });
    } finally { if (runner) this.automaticRunners.delete(runner); }
  }

  private async finishRun({ workspaceId, jobId }: HistorianRunStart, params: RunInput,
    location: WorkLocation, { identity, harness }: CoreIdentityRef, targets: KnowledgeFolder[], workspaces: KnowledgeWorkspaceTarget[]): Promise<void> {
    const ranAt = new Date().toISOString();
    let failure: string | undefined;
    try {
      this.assertAvailable(workspaceId);
      const sources = await collectSources(location, params.maxMessages);
      const instruction = ['触发原因：' + (params.reason?.trim() || 'manual'), params.note?.trim()].filter(Boolean).join('\n');
      const drafts: HistorianDistillDraft[] = [];
      for (const target of targets) {
        this.assertAvailable(workspaceId);
        drafts.push(await this.automaticDraft({ identityId: identity, harnessId: harness, instruction, sources, workspaceId, cwd: location.root,
          sourceKind: 'workspace', targetTier: target.tier, repoId: target.repoId }));
      }
      for (const draft of drafts) checkMarkdownSize(draft.markdown);
      const current = await this.workspaces.location(workspaceId);
      this.assertAvailable(workspaceId);
      if (current.root !== location.root) throw failedPrecondition('工作区已变更，请重新沉淀。');
      const stamp = ranAt.slice(0, 16).replace('T', '-').replace(':', '');
      for (const [index, target] of targets.entries()) {
        this.assertAvailable(workspaceId);
        const stem = stamp + '-' + target.tier;
        for (let number = 1; ; number += 1) {
          try {
            await this.kb.save(target, stem + (number > 1 ? '-' + number : '') + '.md', drafts[index].markdown, 'create', workspaces);
            break;
          } catch (error) { if (!isVortexError(error) || error.code !== 'ALREADY_EXISTS') throw error; }
        }
      }
      this.lastRun.set(workspaceId, ranAt);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    } finally {
      this.running.delete(workspaceId);
      if (!this.disposed) {
        this.changed(workspaceId, failure === undefined
          ? { jobId, status: 'completed', entriesCount: targets.length }
          : { jobId, status: 'failed', error: failure });
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.runner.dispose();
    for (const runner of this.automaticRunners) runner.dispose();
    await this.draftWrites.run(async () => {});
  }
}
