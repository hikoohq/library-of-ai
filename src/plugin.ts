import { join } from 'node:path';
import { registerErrorRefs, SANDBOX_EGRESS_MODES, SANDBOX_FILE_SCOPES, SANDBOX_LOCAL_PORT_MODES,
  type HistorianFeatureMode, type PluginModule } from '@hikoo-core/ai-law-contracts';
import { MAX_WORKSPACE_CLONED_PATHS, readCatalog, resolveHikooHome, type Harness, type Identity } from '@hikoo-core/ai-scroll-spec';
import { nonEmptyStringSchema, hikooIdSchema, z } from '@hikoo-core/ai-tide-core';
import { definePlugin, rpcMethod } from '@hikoo-core/ai-tide-core/plugin';
import { PLUGIN_MANIFEST, type WorkspaceSessionHistory, type WorkspaceSessionsResult, type WorkspaceSessionsListResponse } from './contract.js';
import { PLUGIN_ERROR_REGISTRY } from './error-registry.js';
import { WorkspaceArtifacts } from './artifacts.js';
import { listWorkspaceDocuments, readWorkspaceDocument } from './documents.js';
import {
  Historian, historianDistillSchema, historianGetSchema, historianJobSchema, historianListSchema, historianReadEntrySchema, historianRunSchema,
  historianSaveEntrySchema, historianSaveSchema,
} from './historian.js';
import { Workspaces } from './workspaces.js';
import { WorkspaceFiles } from './workspace-files.js';
import { WorkspaceCleanup } from './workspace-cleanup.js';
import { isId } from './paths.js';

registerErrorRefs(PLUGIN_ERROR_REGISTRY);

const workspaceIdSchema = z.object({ workspaceId: hikooIdSchema });
const workspaceHistorySchema = workspaceIdSchema.extend({
  memberId: hikooIdSchema.optional(), recordId: nonEmptyStringSchema.optional(),
  targetId: hikooIdSchema.optional(), harnessId: hikooIdSchema.optional(), nativeSessionId: nonEmptyStringSchema.optional(),
  beforeId: nonEmptyStringSchema.optional(), limit: z.number().int().positive().optional(),
}).strict();

const repoSchema = z.looseObject({
  id: hikooIdSchema,
  path: nonEmptyStringSchema,
  defaultBranch: nonEmptyStringSchema.optional(),
});

const targetModeSchema = z.enum(['isolated-copy', 'in-place']);
const clonePathsSchema = z.array(z.unknown()).max(32).optional();
const sandboxSchema = z.strictObject({
  enabled: z.boolean().optional(),
  fileScope: z.enum(SANDBOX_FILE_SCOPES).optional(),
  extraWritePaths: z.array(z.string()).max(32).optional(),
  localPortMode: z.enum(SANDBOX_LOCAL_PORT_MODES).optional(),
  allowedLocalPorts: z.array(z.number()).optional(),
  egressMode: z.enum(SANDBOX_EGRESS_MODES).nullable().optional(),
  allowedDomains: z.array(z.string()).optional(),
});
const createWorkspaceSchema = z.object({
  id: hikooIdSchema.optional(),
  name: nonEmptyStringSchema,
  rootPath: z.string().optional(),
  repos: z.array(repoSchema).optional(),
  tags: z.array(z.string()).max(32).optional(),
  sandbox: sandboxSchema.optional(),
  targets: z.array(z.strictObject({ sourcePath: nonEmptyStringSchema, targetName: hikooIdSchema.optional() })).max(MAX_WORKSPACE_CLONED_PATHS).optional(),
  targetMode: targetModeSchema.optional(),
  storageParentDir: nonEmptyStringSchema.optional(),
});

const updateWorkspaceSchema = z.object({
  workspaceId: hikooIdSchema,
  name: nonEmptyStringSchema.optional(),
  repos: z.array(repoSchema).optional(),
  description: z.string().max(500).optional(),
  archived: z.boolean().optional(),
  stopActive: z.boolean().optional(),
  rootPath: nonEmptyStringSchema.optional(),
  cowPolicy: z.enum(['auto', 'copy']).optional(),
  sandbox: sandboxSchema.optional(),
  defaultClonePaths: clonePathsSchema,
  exportExcludes: z.array(nonEmptyStringSchema).max(64).optional(),
  userTags: z.array(z.string()).optional(),
  historian: z.looseObject({}).nullable().optional(),
  portRange: z.looseObject({ start: z.number(), end: z.number() }).nullable().optional(),
});

const setWorkspaceUserTagsSchema = z.object({
  workspaceId: hikooIdSchema,
  tags: z.array(z.string()),
});

const cleanArtifactsSchema = workspaceIdSchema.extend({
  categories: z.array(z.enum(['worktrees', 'sandboxTmp', 'buildArtifacts'])).optional(),
  itemIds: z.array(z.string().refine(value => {
    if (['tmp', 'runs', 'artifacts', 'shortLink'].includes(value)) return true;
    const match = /^(?:worktrees|dot-hikoo):([^/]+)\/([^/]+)$/.exec(value);
    return match !== null && isId(match[1]) && isId(match[2]);
  }, 'Expected a workspace artifact ID.')).optional(),
}).strict().refine(({ categories, itemIds }) => Boolean(categories?.length || itemIds?.length), 'Select at least one artifact.');

const exportWorkspaceSchema = z.object({
  workspaceId: hikooIdSchema,
  selections: z.array(nonEmptyStringSchema).min(1, 'Select at least one workspace path.'),
  destination: nonEmptyStringSchema,
});

const cloneMaterialSchema = z.object({
  workspaceId: hikooIdSchema,
  sourcePath: nonEmptyStringSchema,
  targetPath: z.unknown().optional(),
});

const createBranchSchema = z.object({
  workspaceId: hikooIdSchema,
  repoId: hikooIdSchema,
  name: z.string(),
  from: nonEmptyStringSchema.optional(),
});

const createWorktreeSchema = z.object({
  workspaceId: hikooIdSchema,
  repoId: hikooIdSchema,
  memberId: hikooIdSchema,
  branch: nonEmptyStringSchema,
  clonePaths: clonePathsSchema,
});

const removeWorktreeSchema = z.object({
  workspaceId: hikooIdSchema,
  memberId: hikooIdSchema,
  repoId: hikooIdSchema,
});

const openWorktreeSchema = z.strictObject({
  workspaceId: hikooIdSchema, memberId: hikooIdSchema, repoId: hikooIdSchema,
  identity: hikooIdSchema.optional(), harness: hikooIdSchema.optional(),
}).refine(({ identity, harness }) => (identity !== undefined) !== (harness !== undefined), 'Expected exactly one identity or harness.');

const ownUiOrGroupAccess = { kind: 'plugin', allowPlugins: ['hikoo.as-ai-has-written'], allowOwnUi: true } as const;

export const createLibraryOfAiPlugin = (
  { historianMode }: { historianMode?: HistorianFeatureMode } = {},
): PluginModule => definePlugin(PLUGIN_MANIFEST, async (context, kit) => {
  const service = new Workspaces(resolveHikooHome(context.homeDir), context.host, context.logger);
  const artifacts = new WorkspaceArtifacts(service);
  const historian = new Historian(service,
    (workspaceId, completion) => kit.events.emit('changed', { workspaceId, historianChanged: true, ...completion }),
    join(context.dataDir, 'historian-jobs'),
    historianMode,
  );
  kit.onDispose(() => historian.dispose());
  const files = new WorkspaceFiles(service);
  const cleanup = new WorkspaceCleanup(service, artifacts, historian);
  const filesChanged = (workspaceId: string, removed = false) => {
    if (typeof context.host.emitEvent !== 'function') return;
    kit.events.emit('changed', removed ? { workspaceId, workspaceChanged: true, removed: true } :
      { workspaceId, filesChanged: true });
  };

  return {
    methods: kit.rpc({
      'workspaces.list': rpcMethod({
        access: 'trusted',
        handler: () => service.list(),
      }),
      'workspaces.get': rpcMethod({
        access: 'trusted',
        input: workspaceIdSchema,
        handler: (p) => service.get(p),
      }),
      'workspaces.sessions.list': rpcMethod({
        access: 'ownUi', input: workspaceIdSchema.strict(),
        handler: async (p): Promise<WorkspaceSessionsListResponse> => {
          const [records, adapterCapabilities, catalog] = await Promise.all([
            context.host.callCapability<WorkspaceSessionsResult>('harness.runtime', 'sessions.listRecords', { ...p, includeNative: true }),
            service.adapterCapabilities(),
            readCatalog(resolveHikooHome(context.homeDir), ['identity', 'harness']).catch(() => ({ resources: [] })),
          ]);
          const identityNames: Record<string, string> = {};
          const harnessNames: Record<string, string> = {};
          const targetNames: Record<string, string> = {};
          for (const res of catalog.resources) {
            if (res.kind === 'identity') {
              const ident = res as Identity;
              if (ident.name?.trim()) identityNames[ident.id] = ident.name.trim();
            } else if (res.kind === 'harness') {
              const h = res as Harness;
              if (h.name?.trim()) {
                harnessNames[h.id] = h.name.trim();
                if (h.targetId && !targetNames[h.targetId]) targetNames[h.targetId] = h.name.trim();
              }
            }
          }
          return { ...records, adapterCapabilities, identityNames, harnessNames, targetNames };
        },
      }),
      'workspaces.sessions.read': rpcMethod({
        access: 'ownUi', input: workspaceHistorySchema,
        handler: p => context.host.callCapability<WorkspaceSessionHistory>('harness.runtime', 'sessions.history', p),
      }),
      'workspaces.docs.list': rpcMethod({
        access: 'ownUi', input: workspaceIdSchema.strict(),
        handler: async ({ workspaceId }) => listWorkspaceDocuments((await service.location(workspaceId)).root),
      }),
      'workspaces.docs.read': rpcMethod({
        access: 'ownUi', input: workspaceIdSchema.extend({ path: nonEmptyStringSchema }).strict(),
        handler: async ({ workspaceId, path }) => readWorkspaceDocument((await service.location(workspaceId)).root, path),
      }),
      'workspaces.files.list': rpcMethod({
        access: ownUiOrGroupAccess,
        input: workspaceIdSchema.extend({ relativePath: z.string().optional(), showHidden: z.boolean().optional(), onlyChanged: z.boolean().optional(),
          shallow: z.boolean().optional() }).strict(),
        handler: input => files.list(input),
      }),
      'workspaces.files.read': rpcMethod({
        access: ownUiOrGroupAccess,
        input: workspaceIdSchema.extend({ relativePath: nonEmptyStringSchema }).strict(),
        handler: input => files.read(input),
      }),
      'workspaces.files.create': rpcMethod({
        access: ownUiOrGroupAccess, serialize: true,
        input: workspaceIdSchema.extend({ relativePath: nonEmptyStringSchema, content: z.string().optional() }).strict(),
        handler: async input => {
          const result = await files.create(input);
          filesChanged(input.workspaceId);
          return result;
        },
      }),
      'workspaces.files.write': rpcMethod({
        access: ownUiOrGroupAccess, serialize: true,
        input: workspaceIdSchema.extend({ relativePath: nonEmptyStringSchema, content: z.string(), expectedEtag: nonEmptyStringSchema }).strict(),
        handler: async input => {
          const result = await files.write(input);
          filesChanged(input.workspaceId);
          return result;
        },
      }),
      'workspaces.files.trash': rpcMethod({
        access: ownUiOrGroupAccess, serialize: true,
        input: workspaceIdSchema.extend({ paths: z.array(nonEmptyStringSchema).min(1), confirmDirtyGit: z.boolean().optional(),
          confirmToken: nonEmptyStringSchema.optional() }).strict(),
        handler: async input => {
          const result = await files.trash(input);
          if (result.trashed.length) filesChanged(input.workspaceId);
          return result;
        },
      }),
      'workspaces.files.reveal': rpcMethod({
        access: ownUiOrGroupAccess, input: workspaceIdSchema.extend({ relativePath: z.string().optional() }).strict(),
        handler: input => files.reveal(input),
      }),
      'workspaces.cleanup.inspect': rpcMethod({
        access: ownUiOrGroupAccess, input: workspaceIdSchema.strict(),
        handler: ({ workspaceId }) => cleanup.inspect(workspaceId),
      }),
      'workspaces.cleanup.execute': rpcMethod({
        access: 'ownUi', serialize: true,
        input: workspaceIdSchema.extend({ planRevision: nonEmptyStringSchema, itemIds: z.array(nonEmptyStringSchema).min(1),
          confirmRiskyIds: z.array(nonEmptyStringSchema).optional(), confirmChatArchive: z.boolean().optional() }).strict(),
        handler: async input => {
          const result = await cleanup.execute(input);
          if (result.unregistered || result.trashed.length || result.tmpLinkRemoved) filesChanged(input.workspaceId, result.unregistered);
          return result;
        },
      }),
      'workspaces.artifacts.inspect': rpcMethod({
        access: 'ownUi', input: workspaceIdSchema.strict(),
        handler: ({ workspaceId }) => artifacts.inspect(workspaceId),
      }),
      'workspaces.artifacts.clean': rpcMethod({
        access: 'ownUi', serialize: true, input: cleanArtifactsSchema,
        handler: (p) => artifacts.clean(p),
      }),
      'workspaces.launchIdentities': rpcMethod({
        access: 'ownUi',
        handler: () => service.launchIdentities(),
      }),
      'workspaces.inspectTargets': rpcMethod({
        access: ownUiOrGroupAccess,
        input: z.strictObject({
          paths: z.array(z.string()).max(MAX_WORKSPACE_CLONED_PATHS),
          mode: targetModeSchema.optional(),
          storageParentDir: z.string().optional(),
        }),
        handler: input => service.inspectTargets(input),
      }),
      'workspaces.create': rpcMethod({
        access: ownUiOrGroupAccess,
        serialize: true,
        input: createWorkspaceSchema,
        handler: (p) => service.create(p),
      }),
      'workspaces.registerExisting': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: z.strictObject({ rootPath: nonEmptyStringSchema }),
        handler: p => service.registerExisting(p),
      }),
      'workspaces.update': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: updateWorkspaceSchema,
        handler: async (p) => {
          if (p.historian !== undefined) historian.requireFeatureEnabled();
          const updated = await service.update(p);
          if (typeof context.host.emitEvent === 'function') {
            kit.events.emit('changed', {
              workspaceId: p.workspaceId,
              workspaceChanged: true,
              ...(p.historian !== undefined && { historianChanged: true }),
              ...(p.archived !== undefined ? { archived: p.archived, groupSynced: Boolean(updated.group) } : {}),
              ...(p.archived === true && p.stopActive === true && { servicesStopped: true }),
            });
          }
          return updated;
        },
      }),
      'workspaces.updateSandbox': rpcMethod({
        // Group approval holds the group lock while archive RPCs can call back into Groups.
        access: ownUiOrGroupAccess,
        input: workspaceIdSchema.extend({ sandbox: sandboxSchema }).strict(),
        handler: async p => {
          const updated = await service.updateSandbox(p);
          if (typeof context.host.emitEvent === 'function') kit.events.emit('changed', { workspaceId: p.workspaceId, workspaceChanged: true });
          return updated;
        },
      }),
      'workspaces.setUserTags': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: setWorkspaceUserTagsSchema,
        handler: async (p) => {
          const result = await service.setUserTags(p);
          if (typeof context.host.emitEvent === 'function') {
            kit.events.emit('changed', { workspaceId: p.workspaceId, tagsChanged: true });
          }
          return result;
        },
      }),
      'workspaces.historian.get': rpcMethod({
        access: 'trusted',
        input: historianGetSchema,
        handler: p => historian.get(p),
      }),
      'workspaces.historian.save': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: historianSaveSchema,
        handler: p => historian.save(p),
      }),
      'workspaces.historian.run': rpcMethod({
        access: ownUiOrGroupAccess,
        input: historianRunSchema,
        handler: p => historian.run(p),
      }),
      'workspaces.historian.distill': rpcMethod({
        access: 'ownUi',
        input: historianDistillSchema,
        handler: p => historian.distill(p),
      }),
      'workspaces.historian.jobGet': rpcMethod({
        access: 'ownUi',
        input: historianJobSchema,
        handler: p => historian.jobGet(p),
      }),
      'workspaces.historian.jobCancel': rpcMethod({
        access: 'ownUi',
        input: historianJobSchema,
        handler: p => historian.jobCancel(p),
      }),
      'workspaces.historian.listEntries': rpcMethod({
        access: 'trusted',
        input: historianListSchema,
        handler: p => historian.listEntries(p),
      }),
      'workspaces.historian.readEntry': rpcMethod({
        access: 'trusted',
        input: historianReadEntrySchema,
        handler: p => historian.readEntry(p),
      }),
      'workspaces.historian.saveEntry': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: historianSaveEntrySchema,
        handler: p => historian.saveEntry(p),
      }),
      'workspaces.export': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: exportWorkspaceSchema,
        handler: (p) => service.export(p),
      }),
      'workspaces.clone': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: cloneMaterialSchema,
        handler: (p) => service.clone(p),
      }),
      'workspaces.cleanup': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: workspaceIdSchema,
        handler: async (p) => {
          historian.suspend(p.workspaceId);
          try {
            const result = await service.cleanup(p);
            historian.forget(p.workspaceId);
          filesChanged(p.workspaceId, true);
            return result;
          } catch (error) {
            historian.release(p.workspaceId);
            throw error;
          }
        },
      }),
      'workspaces.unregister': rpcMethod({
        access: 'ownUi',
        serialize: true,
        input: workspaceIdSchema,
        handler: async (p) => {
          const result = await service.unregister(p);
          historian.forget(p.workspaceId);
          filesChanged(p.workspaceId, true);
          return result;
        },
      }),
      'branches.list': rpcMethod({
        access: 'ownUi',
        input: createBranchSchema.pick({ workspaceId: true, repoId: true }),
        handler: (p) => service.branches(p),
      }),
      'branches.create': rpcMethod({
        access: ownUiOrGroupAccess,
        serialize: true,
        input: createBranchSchema,
        handler: async p => {
          const result = await service.branch(p);
          if (typeof context.host.emitEvent === 'function') kit.events.emit('changed', { workspaceId: p.workspaceId, workspaceChanged: true });
          return result;
        },
      }),
      'worktrees.create': rpcMethod({
        access: ownUiOrGroupAccess,
        serialize: true,
        input: createWorktreeSchema,
        handler: async p => {
          const result = await service.worktree(p);
          if (typeof context.host.emitEvent === 'function') kit.events.emit('changed', { workspaceId: p.workspaceId, workspaceChanged: true });
          return result;
        },
      }),
      'worktrees.list': rpcMethod({
        access: ownUiOrGroupAccess,
        input: workspaceIdSchema,
        handler: (p) => service.worktrees(p),
      }),
      'worktrees.openTerminal': rpcMethod({
        access: 'ownUi',
        input: openWorktreeSchema,
        handler: (p) => service.openWorktree(p, 'locations.openTerminal'),
      }),
      'worktrees.openDesktop': rpcMethod({
        access: 'ownUi',
        input: openWorktreeSchema,
        handler: (p) => service.openWorktree(p, 'locations.openDesktop'),
      }),
      'worktrees.remove': rpcMethod({
        access: ownUiOrGroupAccess,
        serialize: true,
        input: removeWorktreeSchema,
        handler: async p => {
          const result = await service.removeWorktree(p);
          if (typeof context.host.emitEvent === 'function') kit.events.emit('changed', { workspaceId: p.workspaceId, workspaceChanged: true });
          return result;
        },
      }),
    }),
  };
});

export const libraryOfAiPlugin = createLibraryOfAiPlugin();
export default libraryOfAiPlugin;
