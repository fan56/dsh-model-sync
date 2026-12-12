// Plan C (settings-seam): pi.dev remote-catalog fetch and persistent cache.

/**
 * pi.dev remote-catalog fetch and persistent cache.
 *
 * Ported from the dsh-llm-pi-ai patch (hunk 1: withRemoteCatalog / modelsStore /
 * parseRemoteCatalog / remoteModels). The original patch overlays pi.dev's model
 * listing on top of the static catalog in memory; Plan C instead fetches and
 * caches so translate.ts can produce the settings write target.
 *
 * @module dsh-model-sync/remote-catalog
 */

import { createHash, randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'

// ---------------------------------------------------------------------------
// Constants (ported from docs-dsh-llm-pi-ai.patch:35-36)
// ---------------------------------------------------------------------------

/** Base URL for pi.dev model catalog API. */
export const REMOTE_CATALOG_BASE_URL = 'https://pi.dev'

/**
 * Env override for the catalog base URL (`DSH_*` family, like DSH_HOME /
 * DSH_CLOSURE_DIR). Points the pi.dev catalog fetch at a local stub or a
 * mirror; when unset the plugin config's `catalogBaseUrl` (itself defaulting
 * to REMOTE_CATALOG_BASE_URL) and finally REMOTE_CATALOG_BASE_URL apply, so
 * an unconfigured environment behaves exactly as before.
 */
export const REMOTE_CATALOG_BASE_URL_ENV = 'DSH_CATALOG_BASE_URL'

/**
 * A configured base URL is usable only when it parses as an absolute URL with
 * an explicit http/https scheme. A scheme-less value like `localhost:3000`
 * (the natural typo) does not throw on its own — it parses as a non-special
 * `localhost:` scheme — but it cannot resolve the relative
 * `/api/models/providers/<route>` path, so letting it through would make
 * `fetchRemoteCatalog`'s `new URL(...)` throw synchronously outside its try
 * block, aborting the whole sync round and bypassing the per-route
 * "keeping last-good" degradation. Such values are therefore treated exactly
 * like "not configured" and fall through to the next precedence tier.
 */
function isUsableHttpBaseUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Resolve the effective catalog base URL. Precedence: env
 * (REMOTE_CATALOG_BASE_URL_ENV) > the caller-supplied config value >
 * REMOTE_CATALOG_BASE_URL. Blank/whitespace values are treated as unset so a
 * stub in `DSH_CATALOG_BASE_URL=""` cannot silently detach production from
 * pi.dev. Invalid values — unparseable garbage or a scheme-less host:port
 * like `localhost:3000` — are likewise treated as unset and degrade to the
 * next tier within this env > config > default order, never synchronously
 * throwing; values that were previously legal (absolute http/https URLs)
 * resolve byte-identically as before.
 */
export function resolveRemoteCatalogBaseUrl(configured?: string): string {
  const rawEnv = process.env[REMOTE_CATALOG_BASE_URL_ENV]
  const fromEnv = typeof rawEnv === 'string' ? rawEnv.trim() : ''
  if (fromEnv.length > 0 && isUsableHttpBaseUrl(fromEnv)) return fromEnv
  const trimmed = typeof configured === 'string' ? configured.trim() : ''
  if (trimmed.length > 0 && isUsableHttpBaseUrl(trimmed)) return trimmed
  return REMOTE_CATALOG_BASE_URL
}

/** Minimum interval between revalidation requests per provider. */
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000

/** Path to the persistent per-provider cache. */
export const MODELS_STORE_PATH = join(homedir(), '.dsh', 'models-store.json')

/**
 * `code` of the error `restoreRawDocument` throws when the in-lock re-verify
 * (round 3) finds the current document's sha256 different from the caller's
 * expected baseline — another writer changed the store between the caller's
 * pre-lock check and this restore. Callers match on `code` (not instanceof)
 * so the failure can degrade to a "concurrent modification, not restored"
 * outcome instead of a generic restore failure.
 */
export const STORE_RESTORE_SHA_MISMATCH = 'STORE_RESTORE_SHA_MISMATCH'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Shape of a single model entry from pi.dev's /api/models/providers/<route>. */
export interface RemoteCatalogEntry {
  id: string
  name: string
  api: string
  provider: string
  baseUrl: string
  reasoning: boolean
  input: string[]
  cost?: Record<string, number>
  contextWindow?: number
  maxTokens?: number
  compat?: {
    supportsStore?: boolean
    supportsDeveloperRole?: boolean
    maxTokensField?: string
    thinkingFormat?: string
    supportsReasoningEffort?: boolean
    zaiToolStream?: boolean
    requiresReasoningContentOnAssistantMessages?: boolean
    sessionAffinityFormat?: string
    supportsLongCacheRetention?: boolean
  }
  thinkingLevelMap?: Record<string, string | null>
  [key: string]: unknown
}

/** Per-provider cache entry persisted to ~/.dsh/models-store.json. */
export interface ModelsStoreEntry {
  models: RemoteCatalogEntry[]
  checkedAt: number
  lastModified: number
  etag?: string
  /**
   * User `modelOverrides` folded out of settings and unset there (the dsh
   * llm-pi-ai validation refuses a models list beside non-empty
   * modelOverrides). Replayed into the translated target on every later
   * round so the user's values survive. The catalog refresh must NOT carry
   * this field forward from its own snapshot — the queue-internal seed
   * merge keeps whatever overrides the route currently holds, so a
   * concurrent round's stage cannot be clobbered by a fetch write (C1 fix).
   */
  overrides?: Record<string, Record<string, unknown>>
}

/**
 * Patch surface for `update()`. The fetch side typically only names
 * fetch-owned fields (`models` / `checkedAt` / `lastModified` / `etag`),
 * but `overrides` is part of the type so the same seed formula works for
 * callers that need to patch out-of-band fields too (and so TS doesn't
 * reject `patch.overrides` in the seed). The merge is a field-level seed
 * inside the accessor's write queue: concurrent stages (the writer's
 * `persistOverridesToStore`, a sibling route's fetch, etc.) see a
 * consistent read-modify-write and never overwrite each other's
 * out-of-band fields. The seed also guarantees the entry shape invariant
 * — every persisted entry carries models (default []), checkedAt (default
 * Date.now()), lastModified (default 0), etag, and overrides — so a
 * subsequent read never sees an incomplete shape (B1 fix).
 */
export type ModelsStoreEntryPatch = Partial<
  Pick<ModelsStoreEntry, 'models' | 'checkedAt' | 'lastModified' | 'etag' | 'overrides'>
>

/** Top-level shape of ~/.dsh/models-store.json. */
export interface ModelsStore {
  [route: string]: ModelsStoreEntry
}

// ---------------------------------------------------------------------------
// Fetch result
// ---------------------------------------------------------------------------

export interface FetchRemoteCatalogResult {
  /** Filtered entries from pi.dev (only entries whose api is in the route). */
  entries: RemoteCatalogEntry[]
  /** Whether the ETag/304 path was used (body unchanged). */
  fromCache: boolean
  /** Error message if the fetch failed; entries will be from last-good cache. */
  error?: string
}

// ---------------------------------------------------------------------------
// parseRemoteCatalog (ported from docs-dsh-llm-pi-ai.patch:48-59)
// ---------------------------------------------------------------------------

/**
 * Normalize pi.dev's response shape into a flat entry array.
 * pi.dev may return: a plain array, `{ models: [...] }`, or an object of arrays.
 */
export function parseRemoteCatalog(
  providerId: string,
  value: unknown,
): RemoteCatalogEntry[] {
  const entries: unknown[] = Array.isArray(value)
    ? value
    : typeof value === 'object' && value !== null && 'models' in value && Array.isArray((value as Record<string, unknown>).models)
      ? ((value as Record<string, unknown>).models as unknown[])
      : typeof value === 'object' && value !== null
        ? Object.values(value as Record<string, unknown>)
        : []
  if (entries.length === 0) {
    throw new Error(`Invalid model catalog for provider "${providerId}"`)
  }
  return entries
    .filter((entry): entry is Record<string, unknown> => {
      if (typeof entry !== 'object' || entry === null || !('id' in entry)) return false
      // I-11: validate typeof id and api are strings (not just present)
      if (typeof (entry as Record<string, unknown>).id !== 'string') return false
      if (!('api' in entry) || typeof (entry as Record<string, unknown>).api !== 'string') return false
      return true
    })
    .map((model) => ({ ...model, provider: providerId }) as unknown as RemoteCatalogEntry)
}

// ---------------------------------------------------------------------------
// Models store persistence (ported from docs-dsh-llm-pi-ai.patch:67-96)
// ---------------------------------------------------------------------------

let modelsStoreCache: ModelsStoreAccessor | undefined

// --- Cross-process write guard (B1 / R-14; D2/D3 hardening) -----------------
//
// The promise queue below serializes writes WITHIN one process only. Two dsh
// processes (two profiles sharing models-store.json) still race: both read the
// whole document, both rewrite it, and the last rename wins — silently dropping
// the other profile's newly written ledger key. Key namespacing alone cannot
// prevent that whole-document last-writer-wins loss.
//
// Guard the read-modify-write+rename critical section with a single lock file
// created by atomic exclusive `open(..., 'wx')`. The lock lives in the OS temp
// dir (name hashed from the absolute store path) so two processes derive the
// same file and no transient file is ever created under ~/.dsh. It is held
// only for the few ms of one write and removed in `finally`.
//
// Lock files carry an owner stamp { pid, nonce, createdAt }. A lock is only
// broken as stale when ALL three hold: its recorded age exceeds
// LOCK_STALE_MS, its owner PID is *conclusively* gone (kill(pid, 0) -> ESRCH;
// EPERM / any other outcome is indeterminate and conservatively keeps the
// lock), and a re-read immediately before deletion still shows the same
// nonce (compare-and-delete, so a lock replaced mid-check is never removed).
// A lock with NO parseable stamp is the crash window between `open(wx)` and
// the stamp write: it has no owner to validate, so it is only reclaimed once
// its FILE mtime is older than LOCK_STALE_MS and its raw bytes are unchanged
// at delete time — otherwise it keeps the lock (fail-closed). A lock that
// cannot be acquired within LOCK_WAIT_MS is a hard failure:
// StoreLockTimeoutError is thrown and the write does NOT run (fail-closed),
// because a bypass would reintroduce the whole-document last-writer-wins loss
// this guard exists to prevent. The store bytes are untouched on timeout.
const LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 2_000
const LOCK_RETRY_MS = 8

/** Payload written into the lock file so a stale break can validate ownership. */
interface LockOwner {
  pid: number
  nonce: string
  createdAt: number
}

/**
 * Fail-closed error for a cross-process lock that stayed contended past
 * LOCK_WAIT_MS. `name` and `code` distinguish it from an ordinary store write
 * failure (corrupt JSON, EIO, ...) so callers can tell "retry / someone else
 * is holding the lock" from "the store itself is broken".
 */
export class StoreLockTimeoutError extends Error {
  readonly code = 'DSH_STORE_LOCK_TIMEOUT'
  readonly lockPath: string
  readonly waitMs: number

  constructor(lockPath: string, waitMs: number) {
    super(
      `Timed out after ${waitMs}ms waiting for the models-store lock (${lockPath}). ` +
      'The store was NOT modified. Retry the operation; if it keeps failing, check other running dsh processes for a stalled sync round holding the lock. ' +
      `A lock left by a crashed process is broken automatically once it is older than ${LOCK_STALE_MS}ms and its owner PID is no longer alive.`,
    )
    this.name = 'StoreLockTimeoutError'
    this.lockPath = lockPath
    this.waitMs = waitMs
  }
}

/**
 * Structural check for a store lock timeout. Uses `code`/`name` rather than
 * `instanceof` so a timeout that was re-wrapped (or crossed a module boundary)
 * is still recognized and its actionable message is not degraded to a generic
 * failure.
 */
function isStoreLockTimeout(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const value = err as { code?: unknown; name?: unknown }
  return value.code === 'DSH_STORE_LOCK_TIMEOUT' || value.name === 'StoreLockTimeoutError'
}

function lockPathFor(path: string): string {
  return join(tmpdir(), `${createHash('sha256').update(path).digest('hex')}.dsh-store.lock`)
}

function parseLockOwner(raw: string): LockOwner | undefined {
  try {
    const value = JSON.parse(raw) as Partial<LockOwner>
    if (
      typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0
      && typeof value.nonce === 'string' && value.nonce.length > 0
      && typeof value.createdAt === 'number' && Number.isFinite(value.createdAt)
    ) {
      return { pid: value.pid, nonce: value.nonce, createdAt: value.createdAt }
    }
  } catch {
    // Empty (just-created, not yet stamped), half-written or foreign file —
    // ownership cannot be determined, so the lock must not be broken.
  }
  return undefined
}

/** True only when signal probe conclusively reports the owner process is gone. */
function isLockOwnerDead(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false // process exists (or at least can be signalled): keep the lock
  } catch (err: unknown) {
    // ESRCH is the only "definitely gone" answer. EPERM means the process
    // exists but belongs to another user; anything else is indeterminate.
    // Both must be treated conservatively as "alive/unknown" — never break.
    return (err as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

/**
 * Test-only seam (never set by dsh or the plugin): widens the gap between the
 * two owner reads so a behavioral test can swap the lock file in between and
 * prove compare-and-delete refuses to remove a replacement. Zero in normal
 * operation, so production timing is unchanged.
 */
function lockBreakVerifyDelayMs(): number {
  const raw = process.env.DSH_LOCK_BREAK_VERIFY_DELAY_MS
  if (raw === undefined || raw === '') return 0
  const ms = Number(raw)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

type BreakOutcome = 'broken' | 'kept' | 'mismatch'

/** Attempt an owner-validated stale break. Never deletes a lock it cannot prove is stale. */
async function tryBreakStaleLock(lockPath: string, now: number): Promise<BreakOutcome> {
  let raw: string
  try {
    raw = await readFile(lockPath, 'utf8')
  } catch {
    return 'kept' // vanished or unreadable between EEXIST and read — retry later
  }
  const owner = parseLockOwner(raw)

  if (owner !== undefined) {
    // Stamped lock: age comes from the stamp, not mtime (mtime can be touched).
    // (1) age
    if (!(now - owner.createdAt > LOCK_STALE_MS)) return 'kept'
    // (2) ownership: only a conclusive ESRCH is enough to break the lock.
    if (!isLockOwnerDead(owner.pid)) return 'kept'
  } else {
    // Unstamped / empty / half-written / foreign lock (N3): the crash window
    // between `open(wx)` and the stamp write leaves a file with no owner to
    // validate. Use the file's mtime as the age evidence and require it to be
    // over LOCK_STALE_MS. Combine with the byte-compare at delete time below:
    // if a real owner stamped the file in the meantime, its bytes changed and
    // we abandon. A fresh unstamped lock keeps waiting (fail-closed).
    let mtimeMs: number
    try {
      mtimeMs = (await stat(lockPath)).mtimeMs
    } catch {
      return 'kept'
    }
    if (!Number.isFinite(mtimeMs) || !(now - mtimeMs > LOCK_STALE_MS)) return 'kept'
  }

  const delay = lockBreakVerifyDelayMs()
  if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay))

  // (3) compare-and-delete: re-read by path and require byte-identical content.
  // For stamped locks this subsumes the nonce check (the nonce is part of the
  // bytes); for unstamped locks it proves nobody claimed the file meanwhile.
  // A replaced lock is never removed — just keep waiting (fail closed at the
  // deadline).
  let second: string
  try {
    second = await readFile(lockPath, 'utf8')
  } catch {
    return 'kept'
  }
  if (second !== raw) return 'mismatch'
  try {
    await rm(lockPath, { force: true })
    return 'broken'
  } catch {
    return 'kept'
  }
}

async function withCrossProcessLock(path: string, task: () => Promise<void>): Promise<void> {
  const lockPath = lockPathFor(path)
  const deadline = Date.now() + LOCK_WAIT_MS
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    for (;;) {
      try {
        handle = await open(lockPath, 'wx')
        // Stamp ownership right after the exclusive create. A concurrent
        // contender that sees the file before the stamp cannot parse an owner
        // and will conservatively refuse to break it.
        await handle.writeFile(JSON.stringify({
          pid: process.pid,
          nonce: randomUUID(),
          createdAt: Date.now(),
        } satisfies LockOwner), 'utf8')
        break
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        // Ignore the outcome: 'mismatch' and 'kept' both mean "still held".
        await tryBreakStaleLock(lockPath, Date.now())
        if (Date.now() >= deadline) throw new StoreLockTimeoutError(lockPath, LOCK_WAIT_MS)
        await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
      }
    }
    await task()
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {})
      await rm(lockPath, { force: true }).catch(() => {})
    }
  }
}

/**
 * Serialized read/write accessor for ~/.dsh/models-store.json.
 *
 * Every mutation method funnels through the same promise queue so
 * concurrent updates serialize cleanly. `update` / `updateOverrides` use
 * a queue-internal field-level seed (B1 fix) that gives every persisted
 * entry the unconditional shape { models, checkedAt, lastModified, etag,
 * overrides } — patch missing → fall through to current → fall back to a
 * per-field default. The `write` method is the legacy whole-entry
 * replacement path (kept for tests / seeders); production callers prefer
 * the targeted merge so concurrent stages (the writer's
 * `persistOverridesToStore`, a sibling route's fetch, etc.) never
 * overwrite each other's out-of-band fields.
 */
export interface ModelsStoreAccessor {
  read(providerId?: string): Promise<ModelsStoreEntry | undefined>
  /**
   * Whole-entry replacement. Still available for tests / seeders; production
   * code paths prefer the targeted `update` / `updateOverrides` so the queue
   * can preserve out-of-band fields.
   */
  write(providerId: string, entry: ModelsStoreEntry): Promise<void>
  /**
   * Field-level seed merge: the route's current entry is re-read inside
   * the write queue (so it sees every prior queue task's committed
   * state), the patch's fields override the current's where present, and
   * missing fields fall back to per-field defaults (models: [],
   * checkedAt: Date.now(), lastModified: 0, etag: undefined, overrides:
   * undefined). The result is an unconditional entry shape — a
   * subsequent read never sees an incomplete `{overrides}-only` entry.
   * Used by `fetchRemoteCatalog` for every status path.
   */
  update(providerId: string, patch: ModelsStoreEntryPatch): Promise<void>
  /**
   * Replace the route's `overrides` field only; the same field-level
   * seed as `update` guarantees the rest of the entry (models /
   * checkedAt / lastModified / etag) lands with sensible defaults when
   * the route is new / the doc is corrupt, or is preserved verbatim
   * from the current entry otherwise. Used by `persistOverridesToStore`
   * so its stage survives a concurrent fetch write.
   */
  updateOverrides(
    providerId: string,
    overrides: Record<string, Record<string, unknown>>,
  ): Promise<void>
  delete(providerId: string): Promise<void>
  /**
   * Read an opaque top-level slot of the same document. The opencode-go
   * ownership ledger stores its entries under keys shaped
   * `<profileKey>#<route>#<keyFingerprint>` (B1); unscoped callers still use
   * `<route>#<keyFingerprint>` (design §6.1 / ADR-004). These opaque keys never
   * collide with a provider route id. Raw reads stay strict — an unreadable
   * file throws, so callers can decide whether to fail closed or degrade to
   * "no ledger" (store loss degrades to never-delete).
   *
   * The VALUE is returned verbatim (unstructured): `undefined` means the key is
   * absent, while a present primitive/null slot is returned as-is so callers
   * can detect and clean raw-type corruption instead of silently losing it.
   */
  readRaw(key: string): Promise<unknown>
  /** Queue-serialized replacement of one opaque slot (atomic temp+rename). */
  writeRaw(key: string, value: Record<string, unknown>): Promise<void>
  /** Queue-serialized removal of one opaque slot. */
  deleteRaw(key: string): Promise<void>
  /**
   * Whole-document BYTE restore (migrate-go rollback): under the SAME promise
   * queue + cross-process lock as every other mutation, atomically replace the
   * document with the EXACT bytes given (sibling temp file + rename). Unlike a
   * per-key rebuild this preserves the backup's key order verbatim and is
   * transactional — a failure mid-restore leaves the previous document intact.
   * The text is written as-is, no re-serialization. When `expectedCurrentSha`
   * is given, the CURRENT document is re-hashed INSIDE the queue + lock and
   * the restore refuses (throws, `code: STORE_RESTORE_SHA_MISMATCH`) when it
   * differs — a caller's pre-lock check cannot cover the check→write window,
   * so the baseline is re-verified at the write site itself (round 3). A
   * failed stage/rename cleans the `<pid>.restore-tmp` staging file it
   * created.
   */
  restoreRawDocument(text: string, expectedCurrentSha?: string): Promise<void>
  /**
   * All top-level keys currently in the document, for legacy-key detection and
   * journal enumeration. An unreadable store THROWS (never an empty list): a
   * caller that would silently treat [] as "no journals / no legacy keys" must
   * surface the enumeration failure instead.
   */
  listRawKeys(): Promise<string[]>
}

/**
 * Get (or create) the singleton models-store accessor.
 * Each read parses the file fresh; writes are serialized through a promise queue
 * to avoid clobbering concurrent writes.
 *
 * @param storePath  Optional override for the store file path (defaults to ~/.dsh/models-store.json).
 */
export function loadModelsStore(storePath?: string): ModelsStoreAccessor {
  const effectivePath = storePath ?? MODELS_STORE_PATH

  // Only cache when using the default path (singleton); custom paths always create fresh accessors
  if (storePath === undefined && modelsStoreCache !== undefined) return modelsStoreCache

  const readDoc = async (): Promise<ModelsStore> => {
    try {
      return JSON.parse(await readFile(effectivePath, 'utf8')) as ModelsStore
    } catch (err: unknown) {
      // ENOENT is a normal first run — the store has never been written.
      // Anything else (SyntaxError on a corrupted file, EACCES on a
      // permission-denied read, EIO on storage failure) bubbles up so the
      // writer fails closed: treating an unreadable store as empty would
      // let a later replay write the raw pi.dev target into settings and
      // clobber user-folded values (the v0.1.5 data-loss shape). The
      // failure propagates to the writer which skips the round and keeps
      // settings.models — the authoritative, already-landed source —
      // untouched.
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {}
      }
      throw err
    }
  }

  const writeDoc = async (doc: ModelsStore): Promise<void> => {
    await mkdir(dirname(effectivePath), { recursive: true })
    // Atomic write: stage to a sibling temp file then rename(2) into place.
    // rename(2) is atomic on POSIX, so a concurrent reader either sees the
    // pre-rename doc or the post-rename doc — never a half-written file.
    // JSON.stringify without spaces keeps the existing wire format (the
    // reader is strict on the parse side; legacy stores carry no
    // whitespace). A fresh write also *heals* a previously-corrupt store:
    // the first successful write after corruption replaces the bad file
    // atomically with a well-formed doc, so subsequent reads see the
    // expected shape.
    const tmpPath = `${effectivePath}.${process.pid}.tmp`
    await writeFile(tmpPath, JSON.stringify(doc))
    await rename(tmpPath, effectivePath)
  }

  let queue: Promise<void> = Promise.resolve()
  const enqueue = (task: () => Promise<void>): Promise<void> => {
    // In-process serialization (queue) + cross-process serialization (lock
    // file) around the same RMW+rename section. Reads stay outside both: the
    // atomic rename makes every read see a complete pre- or post-write doc.
    const guarded = (): Promise<void> => withCrossProcessLock(effectivePath, task)
    const next = queue.then(guarded, guarded)
    queue = next.catch(() => {})
    return next
  }

  const accessor: ModelsStoreAccessor = {
    read: async (providerId?: string): Promise<ModelsStoreEntry | undefined> => {
      const doc = await readDoc()
      return providerId === undefined ? undefined : doc[providerId]
    },
    write: (providerId: string, entry: ModelsStoreEntry): Promise<void> =>
      enqueue(async () => {
        // The read-modify-write pattern preserves concurrent routes'
        // entries; if the file is corrupt or unreadable, treat the doc as
        // empty and overwrite — the atomic writeDoc below replaces the
        // bad file with a fresh, well-formed doc carrying this route's
        // entry (and any other routes the caller writes later will
        // re-stamp theirs). The store reads path stays strict (readDoc
        // still throws) so the writer's fail-closed logic can react to
        // the actual error instead of seeing a fake empty doc.
        let doc: ModelsStore
        try {
          doc = await readDoc()
        } catch {
          doc = {}
        }
        doc[providerId] = entry
        await writeDoc(doc)
      }),
    update: (providerId: string, patch: ModelsStoreEntryPatch): Promise<void> =>
      enqueue(async () => {
        // Queue-internal read-modify-write: the read sees every prior
        // queue task's committed state. The merge is field-level seeded —
        // a field is taken from the patch when present, otherwise from
        // the current entry, otherwise from a per-field default. This
        // makes the entry shape unconditional: every persisted entry
        // carries models/checkedAt/lastModified/etag/overrides (the
        // last three may be undefined, but the first two always have
        // values). Field-level seed closes the C1 bug: a stage via
        // `updateOverrides` on an ENOENT/corrupt doc now lands an entry
        // shape the next round's fetch can consume (`stored.models` is
        // `[]`, never undefined) — the previous `{...current, ...patch}`
        // spread left the entry incomplete and crashed `fetchRemoteCatalog`
        // on the stale read.
        //
        // Fields outside the patch (notably `overrides`) survive any
        // concurrent stage of out-of-band data: patch field is undefined
        // → fall through to current → preserved. A stale pre-fetch
        // snapshot can no longer clobber an out-of-band stage because
        // the patch only names fields the call site intends to write.
        //
        // Read failure → treat the doc as empty and let the atomic
        // writeDoc heal the file (same self-heal contract as `write`).
        let doc: ModelsStore
        try {
          doc = await readDoc()
        } catch {
          doc = {}
        }
        const current = doc[providerId] ?? {}
        doc[providerId] = {
          models: patch.models ?? current.models ?? [],
          checkedAt: patch.checkedAt ?? current.checkedAt ?? Date.now(),
          lastModified: patch.lastModified ?? current.lastModified ?? 0,
          etag: patch.etag ?? current.etag,
          overrides: patch.overrides ?? current.overrides,
        }
        await writeDoc(doc)
      }),
    updateOverrides: (
      providerId: string,
      overrides: Record<string, Record<string, unknown>>,
    ): Promise<void> =>
      enqueue(async () => {
        // Queue-internal RMW: same field-level seed as `update`. The
        // patch is `{ overrides }`; the seed fills every other field
        // with a sensible default (models: [], checkedAt: Date.now(),
        // lastModified: 0, etag: undefined) when current is missing, and
        // preserves current's value when present. The result: an
        // overrides-only stage on an ENOENT / corrupt doc still produces
        // a well-formed entry the fetch side can consume, and an
        // overrides-only stage on a populated entry keeps the fetch's
        // models / etag / checkedAt intact. This is what the writer's
        // `persistOverridesToStore` calls — its previous read-then-write
        // raced the fetch side because the read ran outside the queue.
        let doc: ModelsStore
        try {
          doc = await readDoc()
        } catch {
          doc = {}
        }
        const current = doc[providerId] ?? {}
        doc[providerId] = {
          models: current.models ?? [],
          checkedAt: current.checkedAt ?? Date.now(),
          lastModified: current.lastModified ?? 0,
          etag: current.etag,
          overrides,
        }
        await writeDoc(doc)
      }),
    delete: (providerId: string): Promise<void> =>
      enqueue(async () => {
        let doc: ModelsStore
        try {
          doc = await readDoc()
        } catch {
          doc = {}
        }
        delete doc[providerId]
        await writeDoc(doc)
      }),
    // Opaque-slot API used by the go ownership ledger. It deliberately shares
    // the SAME queue and atomic writeDoc as the fetch cache: a ledger write and
    // a concurrent `update`/`updateOverrides` can never clobber each other's
    // slots in models-store.json. Keys carrying `#` are ledger entries, not
    // route ids, so `read(route)`/`update(route)` never see them.
    readRaw: async (key: string): Promise<unknown> => {
      // Return the slot verbatim. Only `undefined` (key absent, or a JSON doc
      // that never carried the key) means "no slot"; a present string/number/
      // null/array is surfaced so the journal store can warn + clean it under
      // its key-shape/profile safety check instead of silently degrading to
      // "no journal". Object-shape consumers still validate the type themselves.
      return (await readDoc())[key]
    },
    writeRaw: (key: string, value: Record<string, unknown>): Promise<void> =>
      enqueue(async () => {
        let doc: ModelsStore
        try {
          doc = await readDoc()
        } catch {
          // A corrupt/unreadable doc is replaced atomically by writeDoc below;
          // this is the same self-heal contract as `write`/`update`.
          doc = {}
        }
        ;(doc as unknown as Record<string, unknown>)[key] = value
        await writeDoc(doc)
      }),
    deleteRaw: (key: string): Promise<void> =>
      enqueue(async () => {
        let doc: ModelsStore
        try {
          doc = await readDoc()
        } catch {
          doc = {}
        }
        delete (doc as unknown as Record<string, unknown>)[key]
        await writeDoc(doc)
      }),
    restoreRawDocument: (text: string, expectedCurrentSha?: string): Promise<void> =>
      enqueue(async () => {
        // In-lock re-verify (round 3): the caller's pre-lock sha check cannot
        // cover the window between the check and this write, so the baseline
        // is re-hashed here under the SAME queue + cross-process lock as the
        // write itself. A missing file is a mismatch too (the store vanished
        // mid-run — nothing sane to restore onto).
        if (expectedCurrentSha !== undefined) {
          let current: string | undefined
          try {
            current = await readFile(effectivePath, 'utf8')
          } catch {
            current = undefined
          }
          const currentSha = current === undefined ? undefined : createHash('sha256').update(current).digest('hex')
          if (currentSha !== expectedCurrentSha) {
            throw Object.assign(
              new Error(
                `models-store changed since the post-write baseline was taken ` +
                `(expected sha ${expectedCurrentSha}, current ${currentSha ?? 'absent'}); restore refused`,
              ),
              { code: STORE_RESTORE_SHA_MISMATCH },
            )
          }
        }
        // Byte-exact whole-document replacement under the same lock every
        // other writer uses (migrate-go rollback). Same atomic tmp+rename
        // contract as writeDoc — a crash leaves either the pre-restore doc or
        // the restored backup, never a torn hybrid. A failed stage/rename
        // cleans the staging file this call created (round 3: no
        // `<pid>.restore-tmp` residue).
        await mkdir(dirname(effectivePath), { recursive: true })
        const tmpPath = `${effectivePath}.${process.pid}.restore-tmp`
        try {
          await writeFile(tmpPath, text)
          await rename(tmpPath, effectivePath)
        } catch (err) {
          await unlink(tmpPath).catch(() => {})
          throw err
        }
      }),
    listRawKeys: async (): Promise<string[]> => Object.keys(await readDoc()),
  }

  // Only cache the default-path accessor (singleton)
  if (storePath === undefined) {
    modelsStoreCache = accessor
  }
  return accessor
}

/**
 * Reset the singleton accessor (for testing).
 */
export function resetModelsStoreCache(): void {
  modelsStoreCache = undefined
}

// ---------------------------------------------------------------------------
// fetchRemoteCatalog (adapted from docs-dsh-llm-pi-ai.patch:104-151)
// ---------------------------------------------------------------------------

/**
 * Fetch one route's model list from pi.dev with ETag/304 revalidation.
 *
 * Behavior mirrors the original withRemoteCatalog.refreshModels:
 * - 304 → refresh checkedAt only (everything else falls through to current via the seed)
 * - 404/501 → empty overlay, return empty
 * - transient failure → keep cached entries, return error message
 * - success → parse + store + return entries
 *
 * C1 fix (2026-09-04): the four write paths used to spread the route's
 * pre-fetch snapshot into the written entry — most notably re-attaching
 * `overrides: stored?.overrides` — which clobbered any out-of-band field
 * staged by a concurrent round (e.g. an overlapping auto-refresh whose
 * `persistOverridesToStore` ran between this round's `store.read(route)`
 * and `store.write(...)`). Every status path now calls
 * `effectiveStore.update(route, patch)` with a fetch-owned patch — the
 * queue-internal field-level seed re-reads the route's current entry
 * inside the queue and only overrides the fields the patch names
 * (`models` / `checkedAt` / `lastModified` / `etag`; the 304 path
 * narrows this to just `checkedAt`). Out-of-band fields — notably
 * `overrides`, plus anything a future caller stages — are preserved
 * verbatim because the seed only writes fields the patch actually
 * supplies. The pre-fetch `stored` snapshot stays in scope only for
 * conditional checks (304 ETag match, 4h throttle) and to seed the
 * fall-back models/lastModified/etag values on error paths — it never
 * participates in the write payload.
 *
 * B1 fix: the seed gives every persisted entry an unconditional shape
 * — models / checkedAt / lastModified / etag / overrides (the last
 * three may be undefined, but models is always an array and checkedAt
 * is always a number). A `updateOverrides` stage on an ENOENT / corrupt
 * doc now lands an entry the next round can consume; the previous
 * `{...current, ...patch}` spread left the entry incomplete
 * (`{overrides}-only`) and crashed `fetchRemoteCatalog` on the stale
 * read because `stored.models` was undefined.
 *
 * @param route  The provider route id (e.g. 'opencode-go')
 * @param timeout  Abort budget in ms (default 30s)
 * @param store  Optional override for the models-store accessor (testing)
 * @param options  Additional options (storePath, force, baseUrl)
 */
export async function fetchRemoteCatalog(
  route: string,
  timeout?: number,
  store?: ModelsStoreAccessor,
  options?: { storePath?: string; force?: boolean; baseUrl?: string },
): Promise<FetchRemoteCatalogResult> {
  const effectiveStore = store ?? loadModelsStore(options?.storePath)
  const stored = await effectiveStore.read(route)

  // I-5: throttle — return cached entries if checkedAt is within revalidation interval.
  // Optional chaining on `models` is defensive: the field-level seed (B1) always seeds
  // `models: []` at minimum, so a missing field here means a legacy entry written
  // before the seed landed — treat it as "no cached entries" rather than crashing.
  if (!options?.force && stored !== undefined && (stored.models?.length ?? 0) > 0) {
    const elapsed = Date.now() - stored.checkedAt
    if (elapsed >= 0 && elapsed < REMOTE_CATALOG_REFRESH_INTERVAL_MS) {
      return { entries: stored.models, fromCache: true }
    }
  }

  const url = new URL(
    `/api/models/providers/${encodeURIComponent(route)}`,
    resolveRemoteCatalogBaseUrl(options?.baseUrl),
  )
  const headers: Record<string, string> = { accept: 'application/json' }
  if (stored?.models?.length && stored.etag) {
    headers['if-none-match'] = stored.etag
  }

  const controller = new AbortController()
  const timer = timeout !== undefined
    ? setTimeout(() => controller.abort(), timeout)
    : undefined

  try {
    const response = await fetch(url, {
      headers,
      signal: controller.signal,
    })

    const checkedAt = Date.now()

    // 304: body unchanged, just refresh checkedAt. The patch is narrowed to
    // { checkedAt }: the seed merge preserves models / lastModified / etag /
    // overrides from the route's current entry, so re-naming them on a 304
    // is unnecessary (and previously risked a clobber if a concurrent round
    // had staged one of those fields between the snapshot read and the
    // write — N1).
    if (response.status === 304 && stored) {
      await effectiveStore.update(route, { checkedAt })
      return { entries: stored.models, fromCache: true }
    }

    // 404/501: provider not found on pi.dev; store empty overlay. The
    // patch omits `etag` (and `overrides`) so the seed preserves both
    // from the route's current entry — the next round's conditional
    // request still uses the cached etag, harmless if the resource is
    // truly gone (server replies 404/501 again) and useful if it comes
    // back (server replies 304). lastModified is zeroed so the catalog
    // metadata reflects "no known server-side last-mod time".
    if (response.status === 404 || response.status === 501) {
      await effectiveStore.update(route, {
        models: stored?.models ?? [],
        checkedAt,
        lastModified: 0,
      })
      return { entries: [], fromCache: false }
    }

    // Transient failure: keep cached entries, report error
    if (!response.ok) {
      await effectiveStore.update(route, {
        models: stored?.models ?? [],
        checkedAt,
        lastModified: stored?.lastModified ?? 0,
        etag: stored?.etag,
      })
      return {
        entries: stored?.models ?? [],
        fromCache: false,
        error: `Model catalog request failed for ${route}: ${response.status}`,
      }
    }

    // Success: parse and store
    const refreshed = parseRemoteCatalog(route, await response.json())
    const lastModified = Date.parse(response.headers.get('last-modified') ?? '')
    const etag = response.headers.get('etag') ?? undefined

    await effectiveStore.update(route, {
      models: refreshed,
      checkedAt,
      lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
      etag,
    })

    return { entries: refreshed, fromCache: false }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err)
    // A store lock timeout is not a fetch/network error. Keep its actionable
    // message (lock path + retry / check-other-processes guidance) verbatim so
    // callers can tell "retry later" from "the catalog request itself failed".
    if (isStoreLockTimeout(err)) {
      return {
        entries: stored?.models ?? [],
        fromCache: false,
        error: `store lock timeout while persisting ${route}: ${message}`,
      }
    }
    // On abort or network error, return cached entries
    return {
      entries: stored?.models ?? [],
      fromCache: false,
      error: `Fetch failed for ${route}: ${message}`,
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
