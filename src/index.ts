/** Rebuildable all-history usage index and read-only Settings Remote. */

import { Context, Service } from '@deepseek-ai/cordis'
import zc from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistence, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { DomainFacility, DomainGlobal, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { TypertRemoteService, Remote } from '@deepseek-ai/dsh-typert-protocol'
import { requireHostCapability, SESSION_PERSISTENCE_CAPABILITY, STORAGE_DOMAIN_CAPABILITY, type CapabilityContext } from './capabilities.ts'
import { aggregateUsageRows } from './aggregate.ts'
import { createSessionUsageFold, sessionCalendar } from './fold.ts'
import { loadRustUsageAggregator } from './rust-aggregate.ts'
import { usageInsightsDomainSpec } from './spec.ts'
import type { SessionUsageRow, UsageInsightsSnapshot } from './types.ts'

export { aggregateUsageRows } from './aggregate.ts'
export { foldSessionUsage } from './fold.ts'
export { usageInsightsDomainSpec } from './spec.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    usageStatistics: UsageStatistics
  }
}

/** Optional deterministic date-zone override; production follows the system zone. */
export interface Config {
  /** IANA zone used for calendar aggregation; defaults to the system zone. */
  timeZone?: string
  /** Total refresh budget before pending Session inspections are cancelled. */
  refreshTimeoutMs?: number
}

/** Validate the optional IANA time-zone override. */
export const Config: zc<Config> = zc.object({
  timeZone: zc.string(),
  refreshTimeoutMs: zc.number(),
})

const DEFAULT_REFRESH_TIMEOUT_MS = 12_000
const MIN_REFRESH_TIMEOUT_MS = 10
const MAX_REFRESH_TIMEOUT_MS = 60_000
// Keep another inspection moving when two reads are waiting on the Host.
const SESSION_READ_CONCURRENCY = 3
// Bound the backlog while the statistics page is closed.
const MAX_LIVE_TAIL_EVENTS = 512
const MIN_BATCH_FOR_ROW_UPDATE = 32
const MAX_ROW_UPDATES = 16

const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const countRecordSchema = z.record(z.string(), countSchema)
const daySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  humanMessages: countSchema,
  tokens: countSchema,
  toolCalls: countSchema,
}).strict()
const tokenSchema = z.object({
  uncachedInput: countSchema,
  output: countSchema,
  cacheRead: countSchema,
  cacheWrite: countSchema,
}).strict()
const rowSchema: z.ZodType<SessionUsageRow> = z.object({
  sessionId: z.string(),
  createdAt: countSchema,
  timeZone: z.string(),
  lastSeq: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
  tokens: tokenSchema,
  totalTokens: countSchema,
  validUsageSamples: countSchema,
  incompleteUsageSamples: countSchema,
  completedTurnDurationMs: countSchema,
  completedTurnCount: countSchema,
  daily: z.array(daySchema),
  hourly: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    hour: z.number().int().min(0).max(23),
    tokens: countSchema,
  }).strict()),
  models: countRecordSchema,
  reasoningEfforts: countRecordSchema,
  skills: countRecordSchema,
  tools: countRecordSchema,
}).strict()

// Older rows can omit a finished attempt followed by a second settlement.
const CACHE_ROW_VERSION = 6
const cacheRecordSchema = z.object({
  schemaVersion: z.literal(CACHE_ROW_VERSION),
  revision: z.string(),
  createdAt: countSchema,
  timeZone: z.string(),
  row: rowSchema,
}).strict()

type CacheRecord = z.infer<typeof cacheRecordSchema>

interface RefreshResult {
  row?: SessionUsageRow
  cache?: CacheRecord
  fromBatch?: boolean
}

interface LiveCacheRecord {
  record: CacheRecord
  tail?: {
    session: Session
    fold: ReturnType<typeof createSessionUsageFold>
    events: SessionEvent[]
  }
}

/** Match one cache record to the exact durable identity and calendar zone. */
function matches(record: CacheRecord, snapshot: SessionPersistenceSnapshot, timeZone: string): boolean {
  return record.revision === String(snapshot.revision)
    && record.createdAt === snapshot.header.createdAt
    && record.timeZone === timeZone
    && record.row.sessionId === String(snapshot.header.id)
    && record.row.createdAt === record.createdAt
    && record.row.timeZone === timeZone
}

function matchingRow(
  raw: unknown,
  snapshot: SessionPersistenceSnapshot,
  timeZone: string,
  parsed?: WeakMap<object, CacheRecord>,
): SessionUsageRow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  let record = parsed?.get(raw)
  if (!record) {
    const cached = cacheRecordSchema.safeParse(raw)
    if (!cached.success) return undefined
    record = cached.data
    parsed?.set(raw, record)
  }
  return matches(record, snapshot, timeZone) ? record.row : undefined
}

/** Remote-only service exposing an immutable bounded usage snapshot. */
export class UsageStatistics extends TypertRemoteService {
  static inject = ['storageDomain', 'sessionPersistence']
  static Config = Config

  private readonly lifetime = new AbortController()
  private table?: KvTable<SessionId, unknown>
  private batch!: DomainGlobal<unknown>
  private cachedRows = new Map<string, unknown>()
  // Batch entries are immutable for one service lifetime. Replacements have
  // new identities. Keep only validated copies, never memoize legacy table reads.
  private readonly parsedBatch = new WeakMap<object, CacheRecord>()
  private refreshInFlight: Promise<UsageInsightsSnapshot> | undefined
  // One invalidation counter per dirty session; no retained clean generations.
  private readonly dirty = new Map<string, number>()
  private readonly liveRows = new Map<string, LiveCacheRecord>()
  private readonly refreshTimeoutMs: number
  /** undefined means lazy load; null disables the reducer after a runtime failure. */
  private rustAggregate?: typeof aggregateUsageRows | null
  /** Admitted Host interface, resolved once per service lifetime. */
  private sessionPersistence!: SessionPersistence

  constructor(ctx: Context, public config: Config = {}) {
    super(ctx, 'usageStatistics')
    if (config.timeZone !== undefined) sessionCalendar(config.timeZone)
    const refreshTimeoutMs = config.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS
    if (!Number.isInteger(refreshTimeoutMs)
      || refreshTimeoutMs < MIN_REFRESH_TIMEOUT_MS
      || refreshTimeoutMs > MAX_REFRESH_TIMEOUT_MS) {
      throw new TypeError('usage insights: refreshTimeoutMs is out of range')
    }
    this.refreshTimeoutMs = refreshTimeoutMs
    ctx.on('session/event', (session: Session, event: SessionEvent) => {
      const id = String(session.id)
      this.invalidate(id)
      const cached = this.liveRows.get(id)
      const tail = cached?.tail
      if (cached && tail?.session === session && event.seq === cached.record.row.lastSeq + 1 + tail.events.length
        && tail.events.length < MAX_LIVE_TAIL_EVENTS) {
        tail.events.push(event)
      } else {
        this.liveRows.delete(id)
      }
    })
    ctx.on('session/disposed', (session: Session) => {
      const id = String(session.id)
      // Disposal during a pending read must not reset its generation to zero.
      if (this.refreshInFlight) this.invalidate(id)
      else this.dirty.delete(id)
      this.liveRows.delete(id)
    })
  }

  private invalidate(id: string): void {
    this.dirty.set(id, (this.dirty.get(id) ?? 0) + 1)
  }

  /** Open the cache domain for the lifetime of this service. */
  protected async [Service.init](): Promise<void> {
    // Judge the Host by the interfaces this plugin calls, never by its version.
    const capabilities = this.ctx as unknown as CapabilityContext
    const storageDomain = requireHostCapability<DomainFacility>(capabilities, STORAGE_DOMAIN_CAPABILITY)
    this.sessionPersistence = requireHostCapability<SessionPersistence>(capabilities, SESSION_PERSISTENCE_CAPABILITY)
    const domain = await storageDomain.open(usageInsightsDomainSpec)
    this.ctx.effect(() => async () => {
      this.lifetime.abort()
      await this.refreshInFlight?.catch(() => {})
      await domain.close()
    }, 'usage-statistics: finish reads before closing the cache')
    this.table = domain.table('sessions')
    this.batch = domain.global
    const saved = this.batch.get()
    if (typeof saved === 'object' && saved !== null && !Array.isArray(saved)) {
      this.cachedRows = new Map(Object.entries(saved))
    }
  }

  /**
   * Read one current all-history snapshot, sharing concurrent refresh work.
   * @returns The locally derived usage snapshot after any required cache refresh.
   */
  @Remote('snapshot')
  snapshot(): Promise<UsageInsightsSnapshot> {
    if (this.refreshInFlight !== undefined) return this.refreshInFlight
    const refresh = this.refresh()
    this.refreshInFlight = refresh
    const clearRefresh = (): void => { this.refreshInFlight = undefined }
    void refresh.then(clearRefresh, clearRefresh)
    return refresh
  }

  /** Revision-aware rebuild followed by bounded pure aggregation. */
  private async refresh(): Promise<UsageInsightsSnapshot> {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error('usage insights: refresh deadline exceeded'))
    }, this.refreshTimeoutMs)
    timer.unref()
    try {
      return await this.refreshWithin(AbortSignal.any([controller.signal, this.lifetime.signal]))
    } finally {
      clearTimeout(timer)
    }
  }

  /** Refresh work sharing one cancellation deadline across all durable reads. */
  private async refreshWithin(signal: AbortSignal): Promise<UsageInsightsSnapshot> {
    const timeZone = this.config.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    // Validate now so a bad override fails before any cache write.
    sessionCalendar(timeZone)
    const snapshots = await this.sessionPersistence.list({ signal })
    const table = this.requireTable()
    const listedIds = new Set<string>()
    for (const snapshot of snapshots) listedIds.add(String(snapshot.header.id))
    for (const id of this.liveRows.keys()) {
      if (!listedIds.has(id)) this.liveRows.delete(id)
    }
    for (const id of this.dirty.keys()) {
      if (!listedIds.has(id)) this.dirty.delete(id)
    }
    const legacyIds = new Set(table.keys())
    const staleLegacy = [...legacyIds].filter(id => !listedIds.has(String(id)))
    let nextCache: Map<string, unknown> | undefined
    for (const id of this.cachedRows.keys()) {
      if (!listedIds.has(id)) (nextCache ??= new Map(this.cachedRows)).delete(id)
    }

    // Consume validated inactive rows synchronously. After any awaited read,
    // recheck the next session against the current event and live-session state.
    const { cachedRows, parsedBatch, liveRows, dirty } = this
    const results = new Array<RefreshResult>(snapshots.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < snapshots.length) {
        const index = cursor++
        const snapshot = snapshots[index]!
        const id = String(snapshot.header.id)
        const row = !liveRows.has(id) && !dirty.has(id)
          ? matchingRow(cachedRows.get(id), snapshot, timeZone, parsedBatch)
          : undefined
        results[index] = row ? { row, fromBatch: true } : await this.rowFor(snapshot, timeZone, signal)
      }
    }
    await Promise.all(Array.from({ length: Math.min(snapshots.length, SESSION_READ_CONCURRENCY) }, worker))
    const rows: SessionUsageRow[] = []
    // A single revision in a large batch can use the existing per-session
    // table. Keep the global snapshot intact for compatible rollback.
    let single: CacheRecord | undefined
    const replacedLegacy: SessionId[] = []
    let omittedSessions = 0
    for (const result of results) {
      if (result.row === undefined) {
        omittedSessions += 1
        continue
      }
      rows.push(result.row)
      const id = result.row.sessionId as SessionId
      if (result.cache !== undefined) {
        if (single) {
          nextCache = new Map(cachedRows)
          nextCache.set(single.row.sessionId, single)
          single = undefined
        }
        if (nextCache) nextCache.set(id, result.cache)
        else single = result.cache
        if (legacyIds.has(id)) replacedLegacy.push(id)
      } else if (result.fromBatch && legacyIds.has(id)) {
        // A previous refresh might have published the replacement but failed cleanup.
        staleLegacy.push(id)
      }
    }
    let rowPublished = false
    if (single) {
      const id = single.row.sessionId as SessionId
      const raw = cachedRows.get(id)
      const base = typeof raw === 'object' && raw !== null ? parsedBatch.get(raw) : undefined
      // Never let a still-matching global value shadow a correction. Bound the
      // number of extra rows, and retain the batch-only path on older Hosts.
      if (base && base.row.sessionId === id && base.createdAt === single.createdAt
        && base.row.createdAt === base.createdAt && base.row.timeZone === base.timeZone
        && base.timeZone === timeZone && base.revision !== single.revision
        && cachedRows.size >= MIN_BATCH_FOR_ROW_UPDATE
        && (legacyIds.size < MAX_ROW_UPDATES || legacyIds.has(id))
        && typeof table.put === 'function') {
        try {
          await table.put(id, single)
          rowPublished = true
        } catch (error) {
          this.ctx.logger.warn(`usage insights: session cache write failed: ${String(error)}`)
        }
      } else {
        nextCache = new Map(cachedRows)
        nextCache.set(id, single)
      }
    }
    const batchPublished = nextCache !== undefined && await this.publishCache(nextCache)
    if ((nextCache || single) && !batchPublished && !rowPublished) {
      // An event may precede the visible revision change. Never serve an older
      // matching row after a failed write, even if its revision is unchanged.
      for (const { cache } of results) {
        if (!cache) continue
        this.invalidate(cache.row.sessionId)
      }
    }
    await this.deleteLegacyRows(batchPublished ? staleLegacy.concat(replacedLegacy) : staleLegacy)

    const options = { now: Date.now(), timeZone, omittedSessions }
    if (this.rustAggregate !== null) {
      try {
        this.rustAggregate ??= loadRustUsageAggregator()
        return this.rustAggregate(rows, options)
      } catch (error) {
        this.rustAggregate = null
        this.ctx.logger.warn(`usage insights: falling back to TypeScript aggregation: ${String(error)}`)
      }
    }
    return aggregateUsageRows(rows, options)
  }

  /** Reuse one exact cache row or inspect and refold only this session. */
  private async rowFor(
    snapshot: SessionPersistenceSnapshot,
    timeZone: string,
    signal: AbortSignal,
  ): Promise<RefreshResult> {
    const id = String(snapshot.header.id)
    const generation = this.dirty.get(id)
    const sessions = this.ctx.get('sessions') as { get(id: SessionId): Session | undefined } | undefined
    const live = sessions?.get(snapshot.header.id)
    const liveCached = this.liveRows.get(id)
    const tail = liveCached?.tail
    if (live && liveCached && tail?.session === live && liveCached.record.timeZone === timeZone
      && liveCached.record.createdAt === snapshot.header.createdAt
      && live.seq === liveCached.record.row.lastSeq + 1 + tail.events.length) {
      try {
        if (tail.events.length) {
          tail.fold.append(tail.events)
          liveCached.record = { ...liveCached.record, row: tail.fold.snapshot() }
          tail.events.length = 0
        }
        this.dirty.delete(id)
        return { row: liveCached.record.row }
      } catch {
        // A partial append cannot be replayed into the same fold. Inspect the
        // authoritative log instead; failure there omits only this session.
        this.liveRows.delete(id)
      }
    }
    if (live && tail === undefined
      && liveCached
      && matches(liveCached.record, snapshot, timeZone)
      && !this.dirty.has(id)) {
      return { row: liveCached.record.row }
    }
    if (!this.dirty.has(id) && tail === undefined) {
      if (liveCached) {
        const batched = matchingRow(this.cachedRows.get(id), snapshot, timeZone, this.parsedBatch)
        if (batched !== undefined) return { row: batched, fromBatch: true }
      }
      const legacy = matchingRow(this.requireTable().get(snapshot.header.id), snapshot, timeZone)
      if (legacy !== undefined) return { row: legacy }
    }
    if (signal.aborted) return {}

    try {
      const handle = await this.sessionPersistence.open(snapshot.header.id, 'read', { signal })
      let row: SessionUsageRow
      let revision: string
      const inheritedEventCount = handle.inheritedEventCount
      let fold: ReturnType<typeof createSessionUsageFold>
      try {
        fold = createSessionUsageFold(handle.header, timeZone, inheritedEventCount)
        // The list already supplies a revision for current artifacts. Historical
        // formats may transition during open, so observe those again before reading.
        const observation = snapshot as SessionPersistenceSnapshot & { formatStatus?: string }
        const current = observation.formatStatus === 'current'
          ? snapshot
          : await this.sessionPersistence.stat(snapshot.header.id, { signal })
        revision = String(current?.revision ?? snapshot.revision)
        fold.append((await handle.read(0, undefined, { signal })).events)
        row = fold.snapshot()
      } finally {
        await handle.close()
      }
      const record: CacheRecord = {
        schemaVersion: CACHE_ROW_VERSION,
        revision,
        createdAt: handle.header.createdAt,
        timeZone,
        row,
      }
      // A Session event racing the inspection leaves this result useful for
      // the current response but ineligible for either cache. The next refresh
      // sees the newer generation and inspects again.
      if (this.dirty.get(id) !== generation) return { row }
      this.dirty.delete(id)
      const currentSession = sessions?.get(snapshot.header.id)
      if (currentSession !== undefined) {
        // Extend only a complete prefix of this exact live Session. The host's
        // committed event notifications supply the tail without another disk read.
        const currentTail = live === currentSession && live.seq === row.lastSeq + 1
          && live.inheritedEventCount === inheritedEventCount && live.header?.createdAt === record.createdAt
          ? { session: live, fold, events: [] }
          : undefined
        this.liveRows.set(id, { record, tail: currentTail })
        return { row }
      }
      this.liveRows.delete(id)
      return {
        row,
        cache: record,
      }
    } catch (error) {
      if (signal.aborted) return {}
      this.ctx.logger.warn(`usage insights: omitted session "${snapshot.header.id}": ${String(error)}`)
      return {}
    }
  }

  /** Publish the new rows and deletions at the Host's durable write boundary. */
  private async publishCache(rows: Map<string, unknown>): Promise<boolean> {
    try {
      await this.batch.set(Object.fromEntries(rows))
      this.cachedRows = rows
      return true
    } catch (error) {
      this.ctx.logger.warn(`usage insights: cache batch write failed: ${String(error)}`)
      return false
    }
  }

  /** After a successful replacement, discard the superseded legacy rows. */
  private async deleteLegacyRows(ids: readonly SessionId[]): Promise<void> {
    if (ids.length === 0) return
    const table = this.requireTable() as KvTable<SessionId, unknown> & {
      deleteMany?(keys: readonly SessionId[]): Promise<number>
    }
    try {
      if (typeof table.deleteMany === 'function') {
        await table.deleteMany(ids)
      } else {
        const results = await Promise.allSettled(ids.map(id => table.delete(id)))
        const failure = results.find(result => result.status === 'rejected')
        if (failure?.status === 'rejected') throw failure.reason
      }
    } catch (error) {
      this.ctx.logger.warn(`usage insights: legacy cache cleanup failed: ${String(error)}`)
    }
  }

  private requireTable(): KvTable<SessionId, unknown> {
    /* v8 ignore next -- Service.init opens the domain before injection */
    if (this.table === undefined) throw new Error('usage insights is not initialized')
    return this.table
  }
}

export default UsageStatistics
