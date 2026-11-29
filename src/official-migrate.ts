/**
 * Official Sync migration, rollback, and read-only status diagnostic.
 *
 * Design:
 * - Strict precondition: target profile MUST already declare the legacy
 *   `providers.<builtinProviderId>` section (e.g. `providers.opencode-go`).
 *   Blank profiles cannot initialize via `migrate`.
 * - Single confirmation gate via `userQuestions` (or `--confirm` when
 *   non-interactive; fail-closed otherwise).
 * - File backups (`cordis.patch.yml.bak.<stamp>` and
 *   `models-store.json.bak.<stamp>`, keeping 3 newest per category) are
 *   created before confirmation/writes, with byte-restore on mid-apply failure.
 * - Rewrites `agent-default-model` when it points at the deleted builtin
 *   provider, and reports advisory warnings for any other references in
 *   `cordis.patch.yml`.
 * - Rollback restores the previous builtin provider, restores
 *   `agent-default-model`, removes the Managed Custom Providers, and deletes
 *   the profile's OfficialMigrationRecord.
 *
 * @module dsh-model-sync/official-migrate
 */

import { mkdir, open, readFile, readdir, rename, stat as statFd, unlink, writeFile } from 'node:fs/promises'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { GoFetchLike } from './opencode-go-source.ts'
import { resolveDshHome } from './legacy-import.ts'
import { MODELS_STORE_PATH, loadModelsStore, type ModelsStoreAccessor } from './remote-catalog.ts'
import {
  createFilePatchSettingsService,
  scanPatchReferences,
  type PatchFileIo,
  type PatchReferenceHit,
} from './opencode-go-patch-file.ts'
import type { Logger, SettingsMutationOp, SettingsService } from './writer.ts'
import {
  resolveOfficialAdapter,
  type CompatHintsByProtocol,
  type CustomProviderSpec,
  type OfficialAdapterConfig,
  type UpstreamProviderAdapter,
} from './official-adapter.ts'
import type { ModelHintsByProtocol } from './pi-ai-host.ts'
import {
  cleanupLegacyGoStoreKeys,
  createOfficialMigratePromptStore,
  createOfficialMigrationStore,
  type OfficialMigratePromptStore,
  type OfficialMigrationRecord,
  type OfficialMigrationStore,
} from './official-store.ts'
import {
  buildCustomProviderValue,
  resolveCredentialByRefs,
  type OfficialCredentialContext,
} from './official-sync.ts'

export interface AskQuestionOption {
  label: string
  description?: string
}

export interface AskQuestionItem {
  id: string
  question: string
  detail?: string
  header?: string
  options?: AskQuestionOption[]
  multiSelect?: boolean
}

export interface AskAnswerItem {
  id: string
  selected?: string[]
  custom?: string
}

export interface AskServiceShape {
  ask(request: {
    questions: AskQuestionItem[]
    agent?: unknown
    signal?: AbortSignal
  }): Promise<{
    answers?: AskAnswerItem[]
  }>
}

export interface MigrateFs {
  readFile(path: string): Promise<string>
  writeFile(path: string, data: string, mode?: number): Promise<void>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
  mkdir(path: string, options: { recursive: boolean }): Promise<void>
  stat(path: string): Promise<{ mode: number } | undefined>
  readdir(path: string): Promise<string[]>
  writeFileExclusive(path: string, data: string, mode?: number): Promise<boolean>
}

export interface MigrateTargetProfile {
  profileKey: string
  profileDir?: string
  isCurrent: boolean
  settings: SettingsService | undefined
  patchText?: string
  patchPath?: string
}

export interface OfficialMigrateDeps {
  adapter: UpstreamProviderAdapter
  config: OfficialAdapterConfig
  home: string
  modelsStorePath: string
  profilesDir?: string
  currentProfile: {
    key: string | undefined
    dir: string | undefined
  }
  currentSettings: SettingsService | undefined
  credentialCtx: OfficialCredentialContext
  logger: Logger
  timeoutMs?: number
  fetchImpl?: GoFetchLike
  detectHostSessionHeader?: () => boolean
  loadPiAiCompatHints?: () => CompatHintsByProtocol
  loadPiAiModelHints?: (dataFiles: readonly string[]) => ModelHintsByProtocol
  resolveAsk?: () => AskServiceShape | undefined
  /** Test seam: override migration store creation. */
  storeFor?: (profileKey: string) => OfficialMigrationStore
  /** Test seam: override legacy store cleanup. */
  storeAccessor?: ModelsStoreAccessor
  fs?: MigrateFs
  patchIoFor?: (path: string) => PatchFileIo
  now?: () => number
  onCurrentProfileMigrated?: () => Promise<void> | void
  onCurrentProfileRolledBack?: () => Promise<void> | void
}

export interface MigrateCommandResult {
  kind: 'success' | 'error'
  text: string
}

const BACKUP_KEEP_COUNT = 3
const LABEL_MIGRATE = '执行迁移'
const LABEL_ROLLBACK = '确认回退'
const LABEL_CANCEL = '取消'

function formatStamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

let exclusiveSeq = 0
export function createDefaultMigrateFs(): MigrateFs {
  return {
    readFile: (path) => readFile(path, 'utf8'),
    writeFile: (path, data, mode) => (mode === undefined ? writeFile(path, data) : writeFile(path, data, { mode })),
    rename: (from, to) => rename(from, to),
    unlink: async (path) => { await unlink(path) },
    mkdir: async (path, options) => { await mkdir(path, options) },
    stat: async (path) => {
      const info = await statFd(path).catch(() => undefined)
      return info === undefined ? undefined : { mode: info.mode }
    },
    readdir: async (path) => readdir(path),
    writeFileExclusive: async (path, data, mode) => {
      let handle
      try {
        handle = await open(path, 'wx', mode)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw err
      }
      try {
        await handle.writeFile('dsh-model-sync: backup claim in progress\n')
      } finally {
        await handle.close().catch(() => {})
      }
      const tmp = `${path}.tmp-${process.pid}-${exclusiveSeq++}`
      try {
        await writeFile(tmp, data, mode === undefined ? undefined : { mode })
        await rename(tmp, path)
        return true
      } catch (err) {
        await unlink(tmp).catch(() => {})
        await unlink(path).catch(() => {})
        throw err
      }
    },
  }
}

export function createDefaultPatchIo(path: string): PatchFileIo {
  let seq = 0
  return {
    readText: () => readFileSync(path, 'utf8'),
    writeAtomic: async (text) => {
      seq += 1
      const tmp = `${path}.tmp-${process.pid}-${seq}`
      const mode = statSync(path).mode
      try {
        writeFileSync(tmp, text, mode !== undefined ? { mode } : undefined)
        await rename(tmp, path)
      } catch (err) {
        await unlink(tmp).catch(() => {})
        throw err
      }
    },
  }
}

async function createExclusiveBackup(
  fs: MigrateFs,
  sourcePath: string,
  stamp: string,
): Promise<{ backupPath: string; sourceText: string; mode?: number } | undefined> {
  const info = await fs.stat(sourcePath).catch(() => undefined)
  if (info === undefined) return undefined
  const sourceText = await fs.readFile(sourcePath)
  const dir = dirname(sourcePath)
  const base = basename(sourcePath)
  await fs.mkdir(dir, { recursive: true })
  const mode = info.mode & 0o777
  for (let attempt = 0; attempt < 100; attempt++) {
    const suffix = attempt === 0 ? stamp : `${stamp}-${attempt}`
    const candidate = join(dir, `${base}.bak.${suffix}`)
    const ok = await fs.writeFileExclusive(candidate, sourceText, mode)
    if (ok) {
      await pruneOldBackups(fs, dir, `${base}.bak.`, BACKUP_KEEP_COUNT)
      return { backupPath: candidate, sourceText, mode }
    }
  }
  throw new Error(`failed to claim unique backup path for ${sourcePath}`)
}

async function pruneOldBackups(
  fs: MigrateFs,
  dir: string,
  prefix: string,
  keepCount: number,
): Promise<void> {
  const entries = await fs.readdir(dir).catch(() => [] as string[])
  const matching = entries
    .filter((name) => name.startsWith(prefix) && /^\d{8}-\d{6}/.test(name.slice(prefix.length)))
    .sort((a, b) => b.localeCompare(a))
  for (const stale of matching.slice(keepCount)) {
    await fs.unlink(join(dir, stale)).catch(() => {})
  }
}

function storeForProfile(deps: OfficialMigrateDeps, profileKey: string): OfficialMigrationStore {
  if (deps.storeFor !== undefined) return deps.storeFor(profileKey)
  const accessor = deps.storeAccessor ?? loadModelsStore(deps.modelsStorePath)
  return createOfficialMigrationStore(accessor, profileKey, deps.adapter.id)
}

interface DefaultModelRewritePlan {
  currentProvider: string
  currentModel: string
  nextProvider: string
  nextModel: string
  previousConfig: Record<string, unknown>
}

function planDefaultModelRewrite(
  defaultModelUser: Record<string, unknown> | undefined,
  builtinProviderId: string,
  providers: readonly CustomProviderSpec[],
): DefaultModelRewritePlan | undefined {
  if (defaultModelUser === undefined) return undefined
  const currentProvider = defaultModelUser.provider
  const currentModel = defaultModelUser.model
  if (currentProvider !== builtinProviderId || typeof currentModel !== 'string' || currentModel.length === 0) {
    return undefined
  }
  const matchingProvider = providers.find((p) => p.models.some((m) => m.id === currentModel))
  const targetProvider = matchingProvider ?? providers[0]
  if (targetProvider === undefined || targetProvider.models.length === 0) return undefined
  const nextModel = matchingProvider !== undefined ? currentModel : targetProvider.models[0]!.id
  return {
    currentProvider: builtinProviderId,
    currentModel,
    nextProvider: targetProvider.routeId,
    nextModel,
    previousConfig: structuredClone(defaultModelUser),
  }
}

async function askSingleConfirmation(
  ask: AskServiceShape | undefined,
  questionId: string,
  question: string,
  header: string,
  confirmLabel: string,
  confirmFlag: boolean,
  invocation?: { agent?: unknown; signal?: AbortSignal },
): Promise<{ confirmed: true } | { confirmed: false; error: string }> {
  if (ask === undefined) {
    if (confirmFlag) return { confirmed: true }
    return {
      confirmed: false,
      error: 'Interactive confirmation channel is unavailable in this host. Run from an interactive UI, or pass `--confirm` explicitly after reviewing the status/preview.',
    }
  }
  let response
  try {
    response = await ask.ask({
      questions: [{
        id: questionId,
        question,
        header,
        options: [
          { label: confirmLabel },
          { label: LABEL_CANCEL },
        ],
        multiSelect: false,
      }],
      ...(invocation?.agent === undefined ? {} : { agent: invocation.agent }),
      ...(invocation?.signal === undefined ? {} : { signal: invocation.signal }),
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { confirmed: false, error: `Confirmation failed (${msg}); no settings were changed.` }
  }
  if (invocation?.signal?.aborted === true) {
    return { confirmed: false, error: 'Cancelled (signal aborted); no settings were changed.' }
  }
  const answer = (response?.answers ?? []).find((item) => item.id === questionId)
  const selected = answer?.selected ?? []
  const choseConfirm = selected.includes(confirmLabel)
  const choseCancel = selected.includes(LABEL_CANCEL)
  if (choseConfirm && !choseCancel) {
    return { confirmed: true }
  }
  if (choseConfirm && choseCancel) {
    return { confirmed: false, error: 'Confirmation answer was ambiguous; no settings were changed.' }
  }
  return { confirmed: false, error: 'Cancelled by user; no settings were changed.' }
}

interface PreparedTargetPlan {
  target: MigrateTargetProfile
  store: OfficialMigrationStore
  apiKeyEnv: string
  previousBuiltinSection: Record<string, unknown>
  previousManagedSections: Record<string, Record<string, unknown> | null>
  specs: CustomProviderSpec[]
  totalModels: number
  sessionHeaderApplied: boolean
  hostNativeSessionHeader: boolean
  warnings: string[]
  defaultModelRewrite?: DefaultModelRewritePlan
  otherRefs: PatchReferenceHit[]
  staleRoutesToUnset: string[]
}

async function resolveTargetProfiles(
  deps: OfficialMigrateDeps,
  allProfiles: boolean,
): Promise<{ ok: true; targets: MigrateTargetProfile[] } | { ok: false; error: string }> {
  const fs = deps.fs ?? createDefaultMigrateFs()
  const patchIoFor = deps.patchIoFor ?? createDefaultPatchIo
  const currentKey = deps.currentProfile.key
  if (currentKey === undefined) {
    return {
      ok: false,
      error: 'Cannot resolve current dsh profile identity. Launch inside a dsh profile before migrating.',
    }
  }

  const currentDir = deps.currentProfile.dir
  const currentPatchPath = currentDir !== undefined ? join(currentDir, 'cordis.patch.yml') : undefined
  const currentPatchText = currentPatchPath !== undefined
    ? await fs.readFile(currentPatchPath).catch(() => undefined)
    : undefined

  const currentTarget: MigrateTargetProfile = {
    profileKey: currentKey,
    profileDir: currentDir,
    isCurrent: true,
    settings: deps.currentSettings,
    patchPath: currentPatchPath,
    patchText: currentPatchText,
  }

  if (!allProfiles) return { ok: true, targets: [currentTarget] }

  const targets: MigrateTargetProfile[] = []
  const currentLlmDesc = deps.currentSettings?.describe().find((d) => d.ns === 'llm-pi-ai')
  const currentProviders = (currentLlmDesc?.user?.providers as Record<string, unknown> | undefined) ?? {}
  const currentAlreadyMigrated = (await storeForProfile(deps, currentKey).read()) !== undefined
  if (!currentAlreadyMigrated && currentProviders[deps.adapter.builtinProviderId] !== undefined) {
    targets.push(currentTarget)
  }

  const profilesRoot = deps.profilesDir ?? join(deps.home || resolveDshHome(), 'profiles')
  const dirs = await fs.readdir(profilesRoot).catch(() => [] as string[])
  for (const name of dirs.sort()) {
    const dir = join(profilesRoot, name)
    if (name === currentKey || (currentDir !== undefined && dir === currentDir)) continue
    const patchPath = join(dir, 'cordis.patch.yml')
    const info = await fs.stat(patchPath).catch(() => undefined)
    if (info === undefined) continue
    const patchText = await fs.readFile(patchPath).catch(() => undefined)
    if (patchText === undefined) continue
    const fileSettings = createFilePatchSettingsService(patchIoFor(patchPath))
    const llmDesc = fileSettings.describe().find((d) => d.ns === 'llm-pi-ai')
    const providers = (llmDesc?.user?.providers as Record<string, unknown> | undefined) ?? {}
    if (providers[deps.adapter.builtinProviderId] === undefined) continue
    const existingRecord = await storeForProfile(deps, name).read()
    if (existingRecord !== undefined) continue
    targets.push({
      profileKey: name,
      profileDir: dir,
      isCurrent: false,
      settings: fileSettings,
      patchPath,
      patchText,
    })
  }

  if (targets.length === 0) {
    const siblingNotes: string[] = []
    if (deps.adapter.siblingAdapterIds !== undefined) {
      for (const siblingId of deps.adapter.siblingAdapterIds) {
        const sibling = resolveOfficialAdapter(siblingId)
        if (sibling !== undefined) {
          siblingNotes.push(`\`/model-sync migrate ${sibling.aliases[0] ?? sibling.id} --all-profiles\``)
        }
      }
    }
    const suffix = siblingNotes.length > 0 ? ` If you use the sibling variant, try ${siblingNotes.join(' or ')}.` : ''
    return {
      ok: false,
      error: `No unmigrated profiles with \`providers.${deps.adapter.builtinProviderId}\` found.${suffix}`,
    }
  }
  return { ok: true, targets }
}

function findSiblingProviderHint(
  adapter: UpstreamProviderAdapter,
  providers: Record<string, unknown>,
  action: 'migrate' | 'status',
): string | undefined {
  if (adapter.siblingAdapterIds === undefined) return undefined
  for (const siblingId of adapter.siblingAdapterIds) {
    const sibling = resolveOfficialAdapter(siblingId)
    if (sibling === undefined) continue
    const siblingAlias = sibling.aliases[0] ?? sibling.id
    const hasBuiltin = providers[sibling.builtinProviderId] !== undefined
    const hasCustom = Object.values(sibling.defaultSlotRoutes).some((r) => providers[r] !== undefined)
    if (hasBuiltin) {
      return action === 'migrate'
        ? `Found existing Builtin Provider \`providers.${sibling.builtinProviderId}\` — did you mean \`/model-sync migrate ${siblingAlias}\`?`
        : `Hint: found \`providers.${sibling.builtinProviderId}\` in this profile — use \`/model-sync status ${siblingAlias}\` or \`/model-sync migrate ${siblingAlias}\`.`
    }
    if (hasCustom) {
      return action === 'migrate'
        ? `Found existing Managed Custom Provider for \`${sibling.id}\` — did you mean \`/model-sync ${siblingAlias}\`?`
        : `Hint: found Managed Custom Provider for \`${sibling.id}\` in this profile — use \`/model-sync status ${siblingAlias}\`.`
    }
  }
  return undefined
}

async function prepareProfilePlan(
  deps: OfficialMigrateDeps,
  target: MigrateTargetProfile,
): Promise<{ ok: true; plan: PreparedTargetPlan } | { ok: false; error: string }> {
  const { adapter, config } = deps
  const store = storeForProfile(deps, target.profileKey)
  const existing = await store.read()
  if (existing !== undefined) {
    const alias = adapter.aliases[0] ?? adapter.id
    return {
      ok: false,
      error: `[${target.profileKey}] ${adapter.id} is already migrated. Use \`/model-sync ${alias}\` to update or \`/model-sync rollback ${alias}\` to revert.`,
    }
  }

  if (target.settings === undefined) {
    return { ok: false, error: `[${target.profileKey}] settings service unavailable.` }
  }
  const descs = target.settings.describe()
  const llmDesc = descs.find((d) => d.ns === 'llm-pi-ai')
  const providers = (llmDesc?.user?.providers as Record<string, unknown> | undefined) ?? {}
  const rawBuiltin = providers[adapter.builtinProviderId]
  if (rawBuiltin === undefined || rawBuiltin === null || typeof rawBuiltin !== 'object' || Array.isArray(rawBuiltin)) {
    const siblingHint = findSiblingProviderHint(adapter, providers, 'migrate')
    const baseMsg = `[${target.profileKey}] No existing Builtin Provider \`providers.${adapter.builtinProviderId}\` found. Please configure \`${adapter.builtinProviderId}\` and its API key first; blank profiles cannot initialize via migrate.`
    return {
      ok: false,
      error: siblingHint !== undefined ? `${baseMsg} ${siblingHint}` : baseMsg,
    }
  }
  const previousBuiltinSection = structuredClone(rawBuiltin as Record<string, unknown>)
  const declaredKeyEnv = typeof previousBuiltinSection.apiKeyEnv === 'string' && previousBuiltinSection.apiKeyEnv.trim().length > 0
    ? previousBuiltinSection.apiKeyEnv.trim()
    : undefined

  const candidateRefs = declaredKeyEnv !== undefined
    ? [declaredKeyEnv, ...adapter.defaultKeyRefs]
    : adapter.defaultKeyRefs
  const resolved = await resolveCredentialByRefs(deps.credentialCtx, candidateRefs)
  if (resolved.value === undefined) {
    return {
      ok: false,
      error: `[${target.profileKey}] API key for \`${resolved.ref}\` is not configured. Please set the credential before running migrate.`,
    }
  }

  const fetched = await adapter.fetchAndPlan({
    apiKey: resolved.value,
    apiKeyEnv: resolved.ref,
    config,
    timeoutMs: deps.timeoutMs,
    fetchImpl: deps.fetchImpl,
    detectHostSessionHeader: deps.detectHostSessionHeader,
    loadPiAiCompatHints: deps.loadPiAiCompatHints,
    loadPiAiModelHints: deps.loadPiAiModelHints,
  })
  if (!fetched.ok || fetched.providers.length === 0) {
    return {
      ok: false,
      error: `[${target.profileKey}] Failed to fetch official ${adapter.displayName} models (${fetched.error?.message ?? 'empty listing'}); zero writes performed.`,
    }
  }

  const defaultModelDesc = descs.find((d) => d.ns === 'agent-default-model')
  const defaultModelRewrite = planDefaultModelRewrite(
    defaultModelDesc?.user as Record<string, unknown> | undefined,
    adapter.builtinProviderId,
    fetched.providers,
  )

  const otherRefs = target.patchText !== undefined
    ? scanPatchReferences(target.patchText, adapter.builtinProviderId)
    : []

  const previousManagedSections: Record<string, Record<string, unknown> | null> = {}
  for (const spec of fetched.providers) {
    const cur = providers[spec.routeId]
    previousManagedSections[spec.routeId] = cur !== undefined && cur !== null && typeof cur === 'object' && !Array.isArray(cur)
      ? structuredClone(cur as Record<string, unknown>)
      : null
  }

  const activeRouteIds = new Set(fetched.providers.map((p) => p.routeId))
  const staleRoutesToUnset: string[] = []
  for (const legacyRoute of [...adapter.legacyExtraRoutes, ...Object.values(config.routes)]) {
    if (legacyRoute === adapter.builtinProviderId || activeRouteIds.has(legacyRoute)) continue
    if (providers[legacyRoute] !== undefined) {
      staleRoutesToUnset.push(legacyRoute)
      previousManagedSections[legacyRoute] = providers[legacyRoute] !== null && typeof providers[legacyRoute] === 'object' && !Array.isArray(providers[legacyRoute])
        ? structuredClone(providers[legacyRoute] as Record<string, unknown>)
        : null
    }
  }

  return {
    ok: true,
    plan: {
      target,
      store,
      apiKeyEnv: resolved.ref,
      previousBuiltinSection,
      previousManagedSections,
      specs: fetched.providers,
      totalModels: fetched.totalModels,
      sessionHeaderApplied: fetched.sessionHeaderApplied,
      hostNativeSessionHeader: fetched.hostNativeSessionHeader,
      warnings: fetched.warnings,
      defaultModelRewrite,
      otherRefs,
      staleRoutesToUnset,
    },
  }
}

export async function runOfficialMigrate(
  deps: OfficialMigrateDeps,
  options: { allProfiles?: boolean; confirm?: boolean; skipConfirm?: boolean; agent?: unknown; signal?: AbortSignal } = {},
): Promise<MigrateCommandResult> {
  const fs = deps.fs ?? createDefaultMigrateFs()
  const targetsRes = await resolveTargetProfiles(deps, options.allProfiles === true)
  if (!targetsRes.ok) return { kind: 'error', text: targetsRes.error }

  const plans: PreparedTargetPlan[] = []
  for (const target of targetsRes.targets) {
    const res = await prepareProfilePlan(deps, target)
    if (!res.ok) return { kind: 'error', text: res.error }
    plans.push(res.plan)
  }

  // Build backups BEFORE asking confirmation (matching safe backup pattern)
  const stamp = formatStamp((deps.now ?? Date.now)())
  const backups: Array<{ originalPath: string; backupPath: string; sourceText: string; mode?: number }> = []
  for (const plan of plans) {
    if (plan.target.patchPath !== undefined) {
      const bak = await createExclusiveBackup(fs, plan.target.patchPath, stamp)
      if (bak !== undefined) backups.push({ originalPath: plan.target.patchPath, ...bak })
    }
  }
  const storeBak = await createExclusiveBackup(fs, deps.modelsStorePath, stamp)

  // Single confirmation gate
  const previewLines: string[] = [
    `迁移 ${deps.adapter.displayName} (${deps.adapter.builtinProviderId}) 到独立 Custom Providers：`,
  ]
  for (const plan of plans) {
    const slots = plan.specs.map((s) => `${s.routeId} (${s.api}, ${s.models.length} models)`).join(', ')
    previewLines.push(`• Profile "${plan.target.profileKey}":`)
    previewLines.push(`  - 提取 Key 引用: ${plan.apiKeyEnv}`)
    previewLines.push(`  - 删除 Builtin Provider: ${deps.adapter.builtinProviderId}`)
    previewLines.push(`  - 创建 Custom Providers: ${slots}`)
    if (plan.defaultModelRewrite !== undefined) {
      previewLines.push(
        `  - 改写默认模型: ${plan.defaultModelRewrite.currentProvider}/${plan.defaultModelRewrite.currentModel} → ${plan.defaultModelRewrite.nextProvider}/${plan.defaultModelRewrite.nextModel}`,
      )
    }
    if (plan.otherRefs.length > 0) {
      previewLines.push(`  - 提示其他配置引用 (${plan.otherRefs.length} 处需按需手工调整): ${plan.otherRefs.map((h) => `${h.entryId}:${h.value}`).join(', ')}`)
    }
  }
  if (backups.length > 0 || storeBak !== undefined) {
    const bakPaths = [...backups.map((b) => b.backupPath), ...(storeBak ? [storeBak.backupPath] : [])]
    previewLines.push(`• 备份文件: ${bakPaths.join(', ')}`)
  }
  previewLines.push(`• 迁移后将自动开启每 ${deps.config.intervalMinutes} 分钟同步一次官方最新模型（可通过 /model-sync rollback ${deps.adapter.aliases[0] ?? deps.adapter.id} 回退）。`)

  if (options.skipConfirm !== true) {
    const ask = deps.resolveAsk?.()
    const consent = await askSingleConfirmation(
      ask,
      'official-migrate-confirm',
      previewLines.join('\n'),
      `迁移 ${deps.adapter.displayName}`,
      LABEL_MIGRATE,
      options.confirm === true,
      { agent: options.agent, signal: options.signal },
    )
    if (!consent.confirmed) {
      return { kind: 'error', text: consent.error }
    }
  }

  // Apply writes; on failure, byte-restore backed up patch files & store
  const modifiedPatches: Array<{ originalPath: string; sourceText: string; mode?: number }> = []
  try {
    const accessor = deps.storeAccessor ?? loadModelsStore(deps.modelsStorePath)
    for (const plan of plans) {
      const settings = plan.target.settings!
      const descs = settings.describe()
      const llmDesc = descs.find((d) => d.ns === 'llm-pi-ai')
      if (llmDesc === undefined) throw new Error(`[${plan.target.profileKey}] llm-pi-ai namespace missing`)

      const ops: SettingsMutationOp[] = []
      for (const spec of plan.specs) {
        ops.push({ op: 'set', path: ['providers', spec.routeId], value: buildCustomProviderValue(spec) })
      }
      ops.push({ op: 'unset', path: ['providers', deps.adapter.builtinProviderId] })
      for (const stale of plan.staleRoutesToUnset) {
        ops.push({ op: 'unset', path: ['providers', stale] })
      }

      const patchBak = backups.find((b) => b.originalPath === plan.target.patchPath)
      if (patchBak !== undefined) modifiedPatches.push(patchBak)

      await settings.mutate('llm-pi-ai', ops, llmDesc.revision)

      if (plan.defaultModelRewrite !== undefined) {
        const dmDesc = settings.describe().find((d) => d.ns === 'agent-default-model')
        if (dmDesc !== undefined) {
          const dmOps: SettingsMutationOp[] = [
            { op: 'set', path: ['provider'], value: plan.defaultModelRewrite.nextProvider },
          ]
          if (plan.defaultModelRewrite.nextModel !== plan.defaultModelRewrite.currentModel) {
            dmOps.push({ op: 'set', path: ['model'], value: plan.defaultModelRewrite.nextModel })
          }
          await settings.mutate('agent-default-model', dmOps, dmDesc.revision)
        }
      }

      const record: OfficialMigrationRecord = {
        version: 2,
        adapterId: deps.adapter.id,
        profileKey: plan.target.profileKey,
        migratedAt: (deps.now ?? Date.now)(),
        apiKeyEnv: plan.apiKeyEnv,
        builtinProviderId: deps.adapter.builtinProviderId,
        managedRoutes: plan.specs.map((s) => s.routeId),
        previousBuiltinSection: plan.previousBuiltinSection,
        previousManagedSections: plan.previousManagedSections,
        ...(plan.defaultModelRewrite !== undefined
          ? { previousDefaultModel: plan.defaultModelRewrite.previousConfig, rewroteDefaultModel: true }
          : {}),
      }
      await plan.store.write(record)
      await createOfficialMigratePromptStore(accessor, plan.target.profileKey).clearDeclined(deps.adapter.id).catch(() => {})
      if (deps.adapter.id === 'opencode-go') {
        await cleanupLegacyGoStoreKeys(accessor, plan.target.profileKey, Object.values(deps.config.routes))
      }
    }

    if (plans.some((p) => p.target.isCurrent)) {
      await deps.onCurrentProfileMigrated?.()
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    for (const bak of modifiedPatches) {
      await fs.writeFile(bak.originalPath, bak.sourceText, bak.mode).catch(() => {})
    }
    if (storeBak !== undefined) {
      await fs.writeFile(deps.modelsStorePath, storeBak.sourceText, storeBak.mode).catch(() => {})
    }
    return {
      kind: 'error',
      text: `Migration failed (${msg}); modified files were restored from backup.`,
    }
  }

  const summaryLines = [
    `Migration succeeded for ${plans.length} profile(s):`,
    ...plans.map((p) => {
      const slots = p.specs.map((s) => `${s.routeId}(${s.models.length})`).join(', ')
      const dm = p.defaultModelRewrite !== undefined
        ? `; default-model -> ${p.defaultModelRewrite.nextProvider}/${p.defaultModelRewrite.nextModel}`
        : ''
      const refs = p.otherRefs.length > 0
        ? `; advisory refs remaining in other entries: ${p.otherRefs.map((h) => `${h.entryId}:${h.value}`).join(', ')}`
        : ''
      return `- ${p.target.profileKey}: deleted ${deps.adapter.builtinProviderId}, created [${slots}]${dm}${refs}`
    }),
  ]
  return { kind: 'success', text: summaryLines.join('\n') }
}

export async function runOfficialRollback(
  deps: OfficialMigrateDeps,
  options: { confirm?: boolean; agent?: unknown; signal?: AbortSignal } = {},
): Promise<MigrateCommandResult> {
  const fs = deps.fs ?? createDefaultMigrateFs()
  const profileKey = deps.currentProfile.key
  if (profileKey === undefined) {
    return { kind: 'error', text: 'Cannot resolve current dsh profile identity.' }
  }

  const store = storeForProfile(deps, profileKey)
  const record = await store.read()
  if (record === undefined) {
    return { kind: 'error', text: `[${profileKey}] No migration record found for ${deps.adapter.id}; nothing to roll back.` }
  }

  const settings = deps.currentSettings
  if (settings === undefined) {
    return { kind: 'error', text: `[${profileKey}] settings service unavailable.` }
  }

  const stamp = formatStamp((deps.now ?? Date.now)())
  const patchPath = deps.currentProfile.dir !== undefined ? join(deps.currentProfile.dir, 'cordis.patch.yml') : undefined
  const patchBak = patchPath !== undefined ? await createExclusiveBackup(fs, patchPath, stamp) : undefined
  const storeBak = await createExclusiveBackup(fs, deps.modelsStorePath, stamp)

  const previewLines = [
    `回退 ${deps.adapter.displayName} 迁移 (profile "${profileKey}")：`,
    `- 还原 Builtin Provider: ${record.builtinProviderId}`,
    `- 移除 Managed Custom Providers: ${record.managedRoutes.join(', ')}`,
    ...(record.rewroteDefaultModel && record.previousDefaultModel
      ? [`- 还原默认模型: ${String(record.previousDefaultModel.provider ?? '')}/${String(record.previousDefaultModel.model ?? '')}`]
      : []),
    ...(patchBak || storeBak
      ? [`- 备份路径: ${[patchBak?.backupPath, storeBak?.backupPath].filter(Boolean).join(', ')}`]
      : []),
  ]

  const consent = await askSingleConfirmation(
    deps.resolveAsk?.(),
    'official-rollback-confirm',
    previewLines.join('\n'),
    `回退 ${deps.adapter.displayName}`,
    LABEL_ROLLBACK,
    options.confirm === true,
    { agent: options.agent, signal: options.signal },
  )
  if (!consent.confirmed) return { kind: 'error', text: consent.error }

  try {
    const descs = settings.describe()
    const llmDesc = descs.find((d) => d.ns === 'llm-pi-ai')
    if (llmDesc === undefined) throw new Error('llm-pi-ai namespace missing')

    const ops: SettingsMutationOp[] = [
      { op: 'set', path: ['providers', record.builtinProviderId], value: record.previousBuiltinSection },
    ]
    const routesToClear = new Set([
      ...record.managedRoutes,
      ...Object.keys(record.previousManagedSections ?? {}),
    ])
    routesToClear.delete(record.builtinProviderId)
    for (const routeId of routesToClear) {
      const prev = record.previousManagedSections?.[routeId]
      if (prev !== undefined && prev !== null) {
        ops.push({ op: 'set', path: ['providers', routeId], value: prev })
      } else {
        ops.push({ op: 'unset', path: ['providers', routeId] })
      }
    }
    await settings.mutate('llm-pi-ai', ops, llmDesc.revision)

    if (record.rewroteDefaultModel && record.previousDefaultModel !== undefined) {
      const dmDesc = settings.describe().find((d) => d.ns === 'agent-default-model')
      if (dmDesc !== undefined) {
        const dmOps: SettingsMutationOp[] = []
        for (const [k, v] of Object.entries(record.previousDefaultModel)) {
          dmOps.push({ op: 'set', path: [k], value: v })
        }
        if (dmOps.length > 0) await settings.mutate('agent-default-model', dmOps, dmDesc.revision)
      }
    }

    await store.delete()
    await deps.onCurrentProfileRolledBack?.()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (patchBak !== undefined && patchPath !== undefined) {
      await fs.writeFile(patchPath, patchBak.sourceText, patchBak.mode).catch(() => {})
    }
    if (storeBak !== undefined) {
      await fs.writeFile(deps.modelsStorePath, storeBak.sourceText, storeBak.mode).catch(() => {})
    }
    return { kind: 'error', text: `Rollback failed (${msg}); files restored from backup.` }
  }

  return {
    kind: 'success',
    text: `[${profileKey}] Rolled back ${deps.adapter.id}: restored ${record.builtinProviderId}, removed [${record.managedRoutes.join(', ')}], stopped auto-sync.`,
  }
}

export async function runOfficialStatus(
  deps: OfficialMigrateDeps,
): Promise<MigrateCommandResult> {
  const { adapter, config } = deps
  const alias = adapter.aliases[0] ?? adapter.id
  const profileKey = deps.currentProfile.key
  const descs = deps.currentSettings?.describe() ?? []
  const llmDesc = descs.find((d) => d.ns === 'llm-pi-ai')
  const providers = (llmDesc?.user?.providers as Record<string, unknown> | undefined) ?? {}
  const record = profileKey !== undefined ? await storeForProfile(deps, profileKey).read() : undefined

  const lines: string[] = [
    `${adapter.displayName} (${adapter.id}) status:`,
    `- profile: ${profileKey ?? '(unknown)'}`,
    `- migration: ${record !== undefined ? `migrated (at ${new Date(record.migratedAt).toISOString()}, keyRef=${record.apiKeyEnv})` : 'not migrated'}`,
    `- auto-sync interval: ${config.intervalMinutes} min (0 = manual only)`,
  ]
  if (adapter.detectHostSessionHeader !== undefined) {
    const hostNative = (deps.detectHostSessionHeader ?? adapter.detectHostSessionHeader)()
    lines.push(`- sessionHeader: mode=${config.sessionHeader}, host-native=${hostNative ? 'yes' : 'no'}`)
  }

  const hasLegacyBuiltin = providers[adapter.builtinProviderId] !== undefined
  if (hasLegacyBuiltin) {
    const builtinModels = (providers[adapter.builtinProviderId] as { models?: unknown[] } | undefined)?.models
    lines.push(`- builtin ${adapter.builtinProviderId}: present (${Array.isArray(builtinModels) ? builtinModels.length : 'catalog'} models)`)
  } else {
    lines.push(`- builtin ${adapter.builtinProviderId}: absent`)
  }

  const slotRoutes = new Set([
    ...(record?.managedRoutes ?? []),
    ...Object.values(config.routes),
  ])
  for (const routeId of slotRoutes) {
    if (routeId === adapter.builtinProviderId) continue
    const section = providers[routeId] as { api?: string; models?: unknown[]; headers?: Record<string, string> } | undefined
    if (section !== undefined) {
      const count = Array.isArray(section.models) ? section.models.length : 0
      const headerNote = (adapter.detectHostSessionHeader !== undefined || section.headers !== undefined)
        ? `, static-headers=${section.headers ? 'yes' : 'no'}`
        : ''
      lines.push(`- custom ${routeId}: active (api=${section.api ?? '?'}, models=${count}${headerNote})`)
    }
  }

  const keyRefs = record !== undefined ? [record.apiKeyEnv, ...adapter.defaultKeyRefs] : adapter.defaultKeyRefs
  const resolved = await resolveCredentialByRefs(deps.credentialCtx, keyRefs)
  if (resolved.value === undefined) {
    lines.push(`- official API: skipped (${resolved.ref} not configured)`)
  } else {
    const fetched = await adapter.fetchAndPlan({
      apiKey: resolved.value,
      apiKeyEnv: resolved.ref,
      config,
      timeoutMs: deps.timeoutMs,
      fetchImpl: deps.fetchImpl,
      detectHostSessionHeader: deps.detectHostSessionHeader,
      loadPiAiCompatHints: deps.loadPiAiCompatHints,
      loadPiAiModelHints: deps.loadPiAiModelHints,
    })
    if (!fetched.ok) {
      lines.push(`- official API: error (${fetched.error?.message ?? 'unknown'})`)
    } else {
      const slotSummary = fetched.providers.map((p) => `${p.routeId}=${p.models.length}`).join(', ')
      lines.push(`- official API: ok (${fetched.totalModels} models → ${slotSummary})`)
    }
  }

  if (record === undefined) {
    if (hasLegacyBuiltin) {
      lines.push(`Hint: run \`/model-sync migrate ${alias}\` to detach into Managed Custom Providers.`)
    } else {
      const siblingHint = findSiblingProviderHint(adapter, providers, 'status')
      lines.push(
        siblingHint ?? `Hint: configure \`${adapter.builtinProviderId}\` in settings first, then run \`/model-sync migrate ${alias}\`.`,
      )
    }
  }

  return { kind: 'success', text: lines.join('\n') }
}

const PROMPT_CONSENT_ID = 'official-migrate-prompt-consent'
const PROMPT_SELECT_ID = 'official-migrate-prompt-select'
const LABEL_PROMPT_YES = '是，选择要迁移的 Provider'
const LABEL_PROMPT_NO = '否，暂不迁移（以后不再询问）'

export interface InteractiveMigratePromptOptions {
  profileKey: string | undefined
  settings: SettingsService | undefined
  ask: AskServiceShape | undefined
  adapters: readonly UpstreamProviderAdapter[]
  configFor: (adapter: UpstreamProviderAdapter) => OfficialAdapterConfig
  migrationStoreFor: (adapterId: string) => OfficialMigrationStore | undefined
  promptStore: OfficialMigratePromptStore | undefined
  migrateOne: (adapter: UpstreamProviderAdapter) => Promise<MigrateCommandResult>
  agent?: unknown
  signal?: AbortSignal
  now?: () => number
}

export interface InteractiveMigratePromptResult {
  prompted: boolean
  lines: string[]
  migratedAdapterIds: string[]
  declinedAdapterIds: string[]
}

/**
 * Interactive prompt run on bare `/model-sync`: detects supported Official Sync
 * providers configured as unmigrated Builtin Providers that the user has not
 * previously declined, asks Yes/No via `userQuestions`, persists No so `/model-sync`
 * stays silent next time, or presents a multi-select checklist to migrate selected
 * providers automatically.
 */
export async function runInteractiveMigratePrompt(
  options: InteractiveMigratePromptOptions,
): Promise<InteractiveMigratePromptResult> {
  const emptyResult: InteractiveMigratePromptResult = {
    prompted: false,
    lines: [],
    migratedAdapterIds: [],
    declinedAdapterIds: [],
  }
  if (
    options.profileKey === undefined
    || options.settings === undefined
    || options.ask === undefined
    || options.promptStore === undefined
  ) {
    return emptyResult
  }

  const llmDesc = options.settings.describe().find((d) => d.ns === 'llm-pi-ai')
  const providers = (llmDesc?.user?.providers as Record<string, unknown> | undefined) ?? {}
  const pref = await options.promptStore.read()

  const eligible: UpstreamProviderAdapter[] = []
  for (const adapter of options.adapters) {
    const rawBuiltin = providers[adapter.builtinProviderId]
    if (rawBuiltin === undefined || rawBuiltin === null || typeof rawBuiltin !== 'object' || Array.isArray(rawBuiltin)) {
      continue
    }
    const migrated = await options.migrationStoreFor(adapter.id)?.read().catch(() => undefined)
    if (migrated !== undefined) continue
    if (pref.declinedAdapters[adapter.id] !== undefined) continue
    eligible.push(adapter)
  }

  if (eligible.length === 0) {
    return emptyResult
  }

  const isAborted = (): boolean => options.signal?.aborted === true

  const askContext: Record<string, unknown> = {
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }

  const summaryNames = eligible.map((a) => `${a.displayName} (${a.id})`).join('、')
  let consentResp
  try {
    consentResp = await options.ask.ask({
      questions: [{
        id: PROMPT_CONSENT_ID,
        question: `检测到当前配置中以下官方模型 API 已受支持但尚未迁移：${summaryNames}。\n是否现在将它们迁移为独立 Custom Provider（改由官方 API 实时更新，不受宿主内置目录滞后限制）？`,
        header: '官方模型同步迁移',
        options: [
          {
            label: LABEL_PROMPT_YES,
            description: '下一步勾选需要迁移的 Provider 并自动执行迁移',
          },
          {
            label: LABEL_PROMPT_NO,
            description: '记住本次选择，下次运行 /model-sync 直接正常同步、不再提示',
          },
        ],
        multiSelect: false,
      }],
      ...askContext,
    })
  } catch {
    // Channel dismissed/unavailable/aborted: do NOT record decline; continue normal sync
    return { ...emptyResult, prompted: true }
  }

  if (isAborted()) {
    return { ...emptyResult, prompted: true }
  }

  const consentAnswer = (consentResp?.answers ?? []).find((item) => item.id === PROMPT_CONSENT_ID)
  const consentSelected = consentAnswer?.selected ?? []
  const choseYes = consentSelected.includes(LABEL_PROMPT_YES)
  const choseNo = consentSelected.includes(LABEL_PROMPT_NO)

  if (choseNo && !choseYes) {
    const ids = eligible.map((a) => a.id)
    await options.promptStore.markDeclined(ids, 'user-declined', options.now?.())
    return {
      prompted: true,
      lines: [
        `已记录：不再在 /model-sync 中提示迁移 [${ids.join(', ')}]（随时可手动运行 /model-sync migrate <provider>）。`,
      ],
      migratedAdapterIds: [],
      declinedAdapterIds: ids,
    }
  }

  if (!choseYes) {
    return { ...emptyResult, prompted: true }
  }

  let selectResp
  try {
    selectResp = await options.ask.ask({
      questions: [{
        id: PROMPT_SELECT_ID,
        question: '请勾选需要立即迁移的 Provider（将自动备份配置、创建独立 Custom Provider、删除原 Builtin Provider 并开启自动更新）：',
        header: '选择要迁移的 Provider',
        options: eligible.map((adapter) => {
          const routes = Object.values(options.configFor(adapter).routes).join(', ')
          return {
            label: adapter.id,
            description: `${adapter.displayName} → ${routes}`,
          }
        }),
        multiSelect: true,
      }],
      ...askContext,
    })
  } catch {
    return { ...emptyResult, prompted: true }
  }

  if (isAborted()) {
    return { ...emptyResult, prompted: true }
  }

  const selectAnswer = (selectResp?.answers ?? []).find((item) => item.id === PROMPT_SELECT_ID)
  const selectedIds = selectAnswer?.selected ?? []
  const chosen = eligible.filter((a) => selectedIds.includes(a.id))
  const unchecked = eligible.filter((a) => !selectedIds.includes(a.id))

  if (chosen.length === 0) {
    return { ...emptyResult, prompted: true }
  }

  const lines: string[] = []
  const migratedAdapterIds: string[] = []
  const declinedAdapterIds: string[] = []

  for (const adapter of chosen) {
    try {
      const res = await options.migrateOne(adapter)
      if (res.text.trim().length > 0) lines.push(res.text)
      if (res.kind === 'success') {
        migratedAdapterIds.push(adapter.id)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lines.push(`migrate ${adapter.id} failed: ${msg}`)
    }
  }

  if (unchecked.length > 0) {
    const uncheckedIds = unchecked.map((a) => a.id)
    await options.promptStore.markDeclined(uncheckedIds, 'unchecked', options.now?.())
    declinedAdapterIds.push(...uncheckedIds)
  }

  return {
    prompted: true,
    lines,
    migratedAdapterIds,
    declinedAdapterIds,
  }
}

const PICKER_QUESTION_ID = 'official-migrate-picker'

export interface InteractiveMigratePickerOptions {
  adapters: readonly UpstreamProviderAdapter[]
  depsFor: (adapter: UpstreamProviderAdapter) => OfficialMigrateDeps
  allProfiles?: boolean
  ask: AskServiceShape | undefined
  agent?: unknown
  signal?: AbortSignal
}

/**
 * Interactive picker for bare `/model-sync migrate` (with no `<provider>` arg):
 * discovers all configured, unmigrated Official Sync Builtin Providers
 * (ignoring any prior bare-sync decline), opens a `multiSelect` checklist via
 * `userQuestions`, and migrates the checked providers without asking a second
 * confirmation.
 */
export async function runInteractiveMigratePicker(
  options: InteractiveMigratePickerOptions,
): Promise<MigrateCommandResult> {
  if (options.ask === undefined) {
    const supported = options.adapters.map((a) => `${a.id} / ${a.aliases[0] ?? a.id}`).join(', ')
    return {
      kind: 'error',
      text: `usage: /model-sync migrate <provider> [--all-profiles] [--confirm] (supported: ${supported})`,
    }
  }

  const allProfiles = options.allProfiles === true
  const eligible: Array<{
    adapter: UpstreamProviderAdapter
    deps: OfficialMigrateDeps
    profileKeys: string[]
  }> = []
  const alreadyMigrated: string[] = []

  for (const adapter of options.adapters) {
    const deps = options.depsFor(adapter)
    if (allProfiles) {
      const targetsRes = await resolveTargetProfiles(deps, true)
      if (targetsRes.ok && targetsRes.targets.length > 0) {
        eligible.push({
          adapter,
          deps,
          profileKeys: targetsRes.targets.map((t) => t.profileKey),
        })
      }
      continue
    }

    const currentKey = deps.currentProfile.key
    if (currentKey === undefined) {
      return {
        kind: 'error',
        text: 'Cannot resolve current dsh profile identity. Launch inside a dsh profile before migrating.',
      }
    }
    const existing = await storeForProfile(deps, currentKey).read().catch(() => undefined)
    if (existing !== undefined) {
      alreadyMigrated.push(adapter.id)
      continue
    }
    const llmDesc = deps.currentSettings?.describe().find((d) => d.ns === 'llm-pi-ai')
    const providers = (llmDesc?.user?.providers as Record<string, unknown> | undefined) ?? {}
    const rawBuiltin = providers[adapter.builtinProviderId]
    if (rawBuiltin !== undefined && rawBuiltin !== null && typeof rawBuiltin === 'object' && !Array.isArray(rawBuiltin)) {
      eligible.push({
        adapter,
        deps,
        profileKeys: [currentKey],
      })
    }
  }

  if (eligible.length === 0) {
    const supportedIds = options.adapters.map((a) => a.builtinProviderId).join(', ')
    const migratedNote = alreadyMigrated.length > 0
      ? ` Already migrated: ${alreadyMigrated.join(', ')}.`
      : ''
    const scope = allProfiles ? 'across your profiles' : 'in the current profile'
    return {
      kind: 'error',
      text: `No unmigrated supported Builtin Providers found ${scope} (supported: ${supportedIds}).${migratedNote}`,
    }
  }

  const isAborted = (): boolean => options.signal?.aborted === true
  const askContext: Record<string, unknown> = {
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }

  let response
  try {
    response = await options.ask.ask({
      questions: [{
        id: PICKER_QUESTION_ID,
        question: '请选择需要迁移为独立 Custom Provider 的项（将自动备份配置、删除原 Builtin Provider 并开启自动更新）：',
        header: '选择要迁移的 Provider',
        options: eligible.map(({ adapter, deps, profileKeys }) => {
          const routes = Object.values(deps.config.routes).join(', ')
          const scopeNote = allProfiles ? ` (${profileKeys.length} profile(s): ${profileKeys.join(', ')})` : ''
          return {
            label: adapter.id,
            description: `${adapter.displayName} → ${routes}${scopeNote}`,
          }
        }),
        multiSelect: true,
      }],
      ...askContext,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      kind: 'error',
      text: /cancel|abort/i.test(msg)
        ? 'Cancelled by user; no settings were changed.'
        : `Migration selection failed (${msg}); no settings were changed.`,
    }
  }

  if (isAborted()) {
    return { kind: 'error', text: 'Cancelled (signal aborted); no settings were changed.' }
  }

  const answer = (response?.answers ?? []).find((item) => item.id === PICKER_QUESTION_ID)
  const selectedIds = answer?.selected ?? []
  const chosen = eligible.filter((item) => selectedIds.includes(item.adapter.id))

  if (chosen.length === 0) {
    return { kind: 'error', text: 'Cancelled by user (no providers selected); no settings were changed.' }
  }

  const lines: string[] = []
  let anySuccess = false
  let anyError = false
  for (const item of chosen) {
    try {
      const res = await runOfficialMigrate(item.deps, {
        allProfiles,
        skipConfirm: true,
        agent: options.agent,
        signal: options.signal,
      })
      lines.push(res.text)
      if (res.kind === 'success') anySuccess = true
      else anyError = true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lines.push(`migrate ${item.adapter.id} failed: ${msg}`)
      anyError = true
    }
  }

  return {
    kind: anySuccess || !anyError ? 'success' : 'error',
    text: lines.join('\n'),
  }
}
