import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session/types'
import { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from './helpers/memory-backend.ts'
import UsageStatistics, { type Config } from '../../src/index.ts'

interface StoredLog {
  header: SessionHeader
  inheritedEventCount: number
  events: SessionEvent[]
  revision: string
  error?: Error
  readError?: Error
  onInspect?: () => void
  onRead?: () => void
  onClose?: () => void
  waitForAbort?: boolean
}

const contexts: Context[] = []

function durableRows(pool: MemoryMediaPool): Map<string, unknown> {
  const medium = pool.media.get('missher_usage_statistics')
  return new Map([
    ...medium?.tables.get('sessions') ?? [],
    ...Object.entries(medium?.global ?? {}),
  ])
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const userEvent = (seq: number, date: string): SessionEvent => ({
  seq: SessionSeq(seq),
  surfaceOp: 'append',
  time: Date.parse(date),
  type: 'user/message',
  data: createUserMessage({ content: [], source: { kind: 'user' } }),
})

function stored(id: string, revision: string, events: SessionEvent[]): StoredLog {
  return {
    header: {
      version: 4,
      id: id as SessionId,
      createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      isSeeded: false,
    },
    inheritedEventCount: 0,
    events,
    revision,
  }
}

async function harness(
  initial: StoredLog[],
  pool = new MemoryMediaPool(),
  config: Config = { timeZone: 'UTC' },
  liveIds: ReadonlySet<string> = new Set(),
  liveSessions: ReadonlyMap<string, Session> = new Map(),
) {
  const logs = new Map(initial.map(log => [String(log.header.id), log]))
  const persistence = {
    stat: vi.fn(async (id: SessionId) => {
      const log = logs.get(String(id))
      return log === undefined ? undefined : { header: log.header, revision: SessionPersistenceRevision(log.revision) }
    }),
    list: vi.fn(async (_options?: { signal?: AbortSignal }) => [...logs.values()].map(log => ({
      header: structuredClone(log.header),
      revision: SessionPersistenceRevision(log.revision),
    }))),
    open: vi.fn(async (id: SessionId, _access: 'read', options?: { signal?: AbortSignal }) => {
      const signal = options?.signal
      signal?.throwIfAborted()
      const log = logs.get(String(id))
      if (log === undefined) throw new Error(`missing ${id}`)
      if (log.error !== undefined) throw log.error
      if (log.waitForAbort === true) {
        await new Promise<never>((_resolve, reject) => {
          const abort = (): void => {
            reject(new Error('inspection aborted'))
          }
          if (signal?.aborted === true) abort()
          else signal?.addEventListener('abort', abort, { once: true })
        })
      }
      log.onInspect?.()
      return {
        header: structuredClone(log.header),
        inheritedEventCount: log.inheritedEventCount,
        read: async () => {
          log.onRead?.()
          if (log.readError !== undefined) throw log.readError
          return { events: structuredClone(log.events), eventState: 'detached' }
        },
        close: vi.fn(async () => { log.onClose?.() }),
      }
    }),
  }
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  ctx.provide('sessionPersistence', persistence as never)
  ctx.provide('sessions', {
    get: (id: SessionId) => liveSessions.get(String(id)) ?? (liveIds.has(String(id)) ? ({ id } as Session) : undefined),
  } as never)
  await ctx.plugin(UsageStatistics, config)
  const gateway = ctx.get('usageStatistics') as UsageStatistics
  return { ctx, gateway, logs, persistence, pool }
}

describe('UsageStatistics', () => {
  it('cancels a pending inspection when the plugin is disposed', async () => {
    const stuck = stored('stuck-during-unload', 'r1', [])
    stuck.waitForAbort = true
    const { ctx, gateway, persistence } = await harness([stuck])
    const pending = gateway.snapshot()
    await vi.waitFor(() => { expect(persistence.open).toHaveBeenCalledTimes(1) })
    const signal = persistence.open.mock.calls[0]?.[2]?.signal
    await ctx.fiber.dispose()
    expect(signal?.aborted).toBe(true)
    await expect(pending).resolves.toMatchObject({ omittedSessions: 1 })
  })

  it('keeps an already opened snapshot coherent if the catalog entry disappears during the read', async () => {
    const entry = stored('removed-after-open', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const { gateway, logs, persistence } = await harness([entry])
    entry.onInspect = () => { logs.delete(String(entry.header.id)) }
    await expect(gateway.snapshot()).resolves.toMatchObject({ sessionCount: 1, omittedSessions: 0 })
    expect(persistence.stat).toHaveBeenCalledWith(entry.header.id, expect.anything())
    await expect(gateway.snapshot()).resolves.toMatchObject({ sessionCount: 0 })
  })

  it('shares refresh work and reuses unchanged durable revisions', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const { gateway, persistence } = await harness([
      stored('one', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')]),
    ])

    const [first, joined] = await Promise.all([gateway.snapshot(), gateway.snapshot()])

    expect(first).toEqual(joined)
    expect(persistence.list).toHaveBeenCalledTimes(1)
    expect(persistence.open).toHaveBeenCalledTimes(1)

    await gateway.snapshot()
    expect(persistence.list).toHaveBeenCalledTimes(2)
    expect(persistence.open).toHaveBeenCalledTimes(1)
  })

  it('invalidates a warmed batch on events, revision, identity and time zone changes', async () => {
    vi.setSystemTime(new Date('2026-08-18T18:00:00Z'))
    const log = stored('one', 'r1', [userEvent(0, '2026-08-17T23:59:59.999Z')])
    const { ctx, gateway, persistence } = await harness([log])
    const warm = async (messages: number, reads: number) => {
      for (let i = 0; i < 3; i++) {
        const result = await gateway.snapshot()
        expect(result.activity.reduce((n, day) => n + day.humanMessages, 0)).toBe(messages)
      }
      expect(persistence.open).toHaveBeenCalledTimes(reads)
    }
    await warm(1, 1)
    log.events.push(userEvent(1, '2026-08-18T00:00:00Z'))
    ctx.emit('session/event', { id: log.header.id } as Session, log.events[1]!)
    await warm(2, 2)
    log.revision = 'r2'
    log.events = [userEvent(0, '2026-08-18T17:00:00Z')]
    await warm(1, 3)
    log.header = { ...log.header, createdAt: log.header.createdAt + 1 }
    await warm(1, 4)
    gateway.config.timeZone = 'Asia/Shanghai'
    await warm(1, 5)
    expect((await gateway.snapshot()).activity.find(d => d.date === '2026-08-19')?.humanMessages).toBe(1)
  })

  it('revalidates a persisted batch on restart and rejects a malformed hour', async () => {
    const log = stored('one', 'r1', [userEvent(0, '2026-08-17T12:00:00Z')])
    const { gateway, pool } = await harness([log])
    await gateway.snapshot()
    await gateway.snapshot()
    const reopened = await harness([log], pool)
    await reopened.gateway.snapshot()
    expect(reopened.persistence.open).not.toHaveBeenCalled()
    const record = durableRows(pool).get('one') as { row: { hourly: unknown[] } }
    record.row.hourly = [{ date: '2026-08-17', hour: 24, tokens: 100 }]
    const rebuilt = await harness([log], pool)
    expect((await rebuilt.gateway.snapshot()).hourly.tokens).toEqual(Array(24).fill(0))
    expect(rebuilt.persistence.open).toHaveBeenCalledTimes(1)
  })

  it('publishes a cold refresh in one durable cache write and skips warm writes', async () => {
    const { ctx, gateway } = await harness([
      stored('one', 'r1', [userEvent(0, '2026-08-16T12:00:00.000Z')]),
      stored('two', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')]),
      stored('three', 'r1', [userEvent(0, '2026-08-18T12:00:00.000Z')]),
    ])
    const writes = vi.fn()
    ctx.on('domain/changed', change => {
      if (change.domain === 'missher_usage_statistics' && change.operation === 'put') writes()
    })

    await expect(gateway.snapshot()).resolves.toMatchObject({ sessionCount: 3, omittedSessions: 0 })
    expect(writes).toHaveBeenCalledTimes(1)
    await gateway.snapshot()
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('reuses the generation published during open and survives a gateway restart', async () => {
    const migrated = stored('migrated', 'v0', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    migrated.onInspect = () => { migrated.revision = 'v2' }
    const { gateway, persistence, pool } = await harness([migrated])
    await gateway.snapshot()
    await gateway.snapshot()
    expect(persistence.open).toHaveBeenCalledTimes(1)
    const restarted = await harness([migrated], pool)
    expect((await restarted.gateway.snapshot()).sessionCount).toBe(1)
    expect(restarted.persistence.open).not.toHaveBeenCalled()
  })

  it('invalidates a read raced by a foreign append after the revision observation', async () => {
    const changed = stored('changed', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    changed.onRead = () => { changed.revision = 'r2' }
    const { gateway, persistence } = await harness([changed])
    await gateway.snapshot()
    await gateway.snapshot()
    expect(persistence.open).toHaveBeenCalledTimes(2)
  })

  it('closes the read handle when decoding fails and retries after repair', async () => {
    const bad = stored('bad-read', 'r1', [])
    const close = vi.fn()
    bad.onClose = close
    bad.readError = new Error('corrupt body')
    const { gateway, persistence } = await harness([bad])
    expect((await gateway.snapshot()).omittedSessions).toBe(1)
    expect(close).toHaveBeenCalledTimes(1)
    delete bad.readError
    expect((await gateway.snapshot()).omittedSessions).toBe(0)
    expect(persistence.open).toHaveBeenCalledTimes(2)
  })

  it('memoizes a live Session only in process memory and invalidates it on the next event', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const active = stored('active', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const liveIds = new Set(['active'])
    const { ctx, gateway, logs, persistence, pool } = await harness(
      [active],
      new MemoryMediaPool(),
      { timeZone: 'UTC' },
      liveIds,
    )

    await gateway.snapshot()
    await gateway.snapshot()

    expect(persistence.open).toHaveBeenCalledTimes(1)
    expect([...durableRows(pool).keys()]).toEqual([])

    active.events.push(userEvent(1, '2026-08-18T12:00:00.000Z'))
    ctx.emit('session/event', { id: active.header.id } as Session, active.events.at(-1) as SessionEvent)

    expect((await gateway.snapshot()).summary.currentStreakDays).toBe(2)
    await gateway.snapshot()
    expect(persistence.open).toHaveBeenCalledTimes(2)

    liveIds.delete('active')
    logs.delete('active')
    expect((await gateway.snapshot()).sessionCount).toBe(0)
  })

  it('folds only newly appended live events after one stored inspection', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const active = stored('live-delta', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const live = {
      header: active.header, inheritedEventCount: 0, get seq() { return active.events.length },
      id: active.header.id,
    } as unknown as Session
    const { ctx, gateway, persistence, pool } = await harness(
      [active], new MemoryMediaPool(), { timeZone: 'UTC' }, new Set(), new Map([['live-delta', live]]),
    )

    expect((await gateway.snapshot()).sessionCount).toBe(1)
    await gateway.snapshot()
    const event = userEvent(1, '2026-08-18T12:00:00.000Z')
    active.events.push(event)
    ctx.emit('session/event', live, event)
    const refreshed = await gateway.snapshot()
    expect(refreshed.summary.currentStreakDays).toBe(2)
    expect(persistence.open).toHaveBeenCalledTimes(1)
    expect([...durableRows(pool).keys()]).toEqual([])
  })

  it('drops process-local state when a live Session is disposed', async () => {
    const active = stored('disposed', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const liveIds = new Set(['disposed'])
    const { ctx, gateway, persistence, pool } = await harness(
      [active],
      new MemoryMediaPool(),
      { timeZone: 'UTC' },
      liveIds,
    )

    await gateway.snapshot()
    liveIds.delete('disposed')
    ctx.emit('session/disposed', { id: active.header.id } as Session)
    await gateway.snapshot()

    expect(persistence.open).toHaveBeenCalledTimes(2)
    expect([...durableRows(pool).keys()]).toEqual(['disposed'])
  })

  it('keeps a Session that becomes live during inspection out of durable cache', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const transitioning = stored('transitioning', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const liveIds = new Set<string>()
    transitioning.onInspect = () => { liveIds.add('transitioning') }
    const { gateway, persistence, pool } = await harness(
      [transitioning],
      new MemoryMediaPool(),
      { timeZone: 'UTC' },
      liveIds,
    )

    await gateway.snapshot()
    await gateway.snapshot()

    expect(persistence.open).toHaveBeenCalledTimes(1)
    expect([...durableRows(pool).keys()]).toEqual([])
  })

  it('does not cache an inspection raced by a newer Session event', async () => {
    const racing = stored('racing', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const fixture = await harness([racing])
    racing.onInspect = () => {
      delete racing.onInspect
      fixture.ctx.emit('session/event', { id: racing.header.id } as Session, racing.events[0] as SessionEvent)
    }

    await fixture.gateway.snapshot()
    expect([...durableRows(fixture.pool).keys()]).toEqual([])

    await fixture.gateway.snapshot()
    expect(fixture.persistence.open).toHaveBeenCalledTimes(2)
    expect([...durableRows(fixture.pool).keys()]).toEqual(['racing'])
  })

  it('rebuilds changed rows and removes cache rows for deleted sessions', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const { gateway, logs, persistence, pool } = await harness([
      stored('one', 'r1', [userEvent(0, '2026-08-16T12:00:00.000Z')]),
      stored('two', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')]),
    ])
    await gateway.snapshot()

    const changed = logs.get('one')
    if (changed === undefined) throw new Error('missing fixture')
    changed.revision = 'r2'
    changed.events.push(userEvent(1, '2026-08-17T12:00:00.000Z'))
    logs.delete('two')

    const snapshot = await gateway.snapshot()

    expect(snapshot.sessionCount).toBe(1)
    expect(snapshot.summary.currentStreakDays).toBe(2)
    expect(persistence.open).toHaveBeenCalledTimes(3)
    expect([...durableRows(pool).keys()]).toEqual(['one'])
  })

  it('omits a failed session while keeping successful history available', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const good = stored('good', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const bad = stored('bad', 'r1', [])
    bad.error = new Error('corrupt fixture')
    const { gateway } = await harness([good, bad])

    const snapshot = await gateway.snapshot()

    expect(snapshot.sessionCount).toBe(1)
    expect(snapshot.omittedSessions).toBe(1)
    expect(snapshot.summary.currentStreakDays).toBe(1)
  })

  it('aborts a stuck session inspection and clears the refresh for retry', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const good = stored('good', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const stuck = stored('stuck', 'r1', [])
    stuck.waitForAbort = true
    const { gateway, persistence } = await harness(
      [good, stuck],
      new MemoryMediaPool(),
      { timeZone: 'UTC', refreshTimeoutMs: 25 },
    )

    const first = gateway.snapshot()
    await vi.advanceTimersByTimeAsync(25)
    await expect(first).resolves.toMatchObject({ sessionCount: 1, omittedSessions: 1 })
    expect(persistence.list.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal)
    expect(persistence.open.mock.calls.find(call => String(call[0]) === 'stuck')?.[2]?.signal).toBeInstanceOf(AbortSignal)

    stuck.waitForAbort = false
    await expect(gateway.snapshot()).resolves.toMatchObject({ sessionCount: 2, omittedSessions: 0 })
    expect(persistence.list).toHaveBeenCalledTimes(2)
  })

  it('keeps reading later sessions when two opens wait for the same deadline', async () => {
    vi.useFakeTimers()
    const slowA = stored('slow-a', 'r1', [])
    const slowB = stored('slow-b', 'r1', [])
    slowA.waitForAbort = true
    slowB.waitForAbort = true
    const { gateway, persistence } = await harness([
      slowA,
      slowB,
      stored('ready-a', 'r1', []),
      stored('ready-b', 'r1', []),
    ], new MemoryMediaPool(), { timeZone: 'UTC', refreshTimeoutMs: 25 })

    const first = gateway.snapshot()
    await vi.advanceTimersByTimeAsync(25)
    await expect(first).resolves.toMatchObject({ sessionCount: 2, omittedSessions: 2 })

    slowA.waitForAbort = false
    slowB.waitForAbort = false
    persistence.open.mockClear()
    await expect(gateway.snapshot()).resolves.toMatchObject({ sessionCount: 4, omittedSessions: 0 })
    expect(persistence.open.mock.calls.map(([id]) => id)).toEqual(['slow-a', 'slow-b'])
  })

  it.each([9, 10.5, 60_001])('rejects an unsafe refresh timeout of %s milliseconds', async (refreshTimeoutMs) => {
    await expect(harness([], new MemoryMediaPool(), { timeZone: 'UTC', refreshTimeoutMs }))
      .rejects.toThrow('usage insights: refreshTimeoutMs is out of range')
  })

  it('discards a malformed cached row and rebuilds it from the log', async () => {
    vi.setSystemTime(new Date('2026-08-18T12:00:00.000Z'))
    const pool = new MemoryMediaPool()
    pool.versions.set('missher_usage_statistics', 1)
    pool.media.set('missher_usage_statistics', {
      global: null,
      tables: new Map([['sessions', new Map([['one', { secretPrompt: 'must-not-survive' }]])]]),
    })
    const { gateway, persistence } = await harness([
      stored('one', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')]),
    ], pool)

    const snapshot = await gateway.snapshot()

    expect(snapshot.sessionCount).toBe(1)
    expect(persistence.open).toHaveBeenCalledTimes(1)
    const rebuilt = durableRows(pool).get('one')
    expect(rebuilt).toMatchObject({ schemaVersion: 6 })
    expect(rebuilt).not.toHaveProperty('secretPrompt')
    expect(pool.media.get('missher_usage_statistics')?.tables.get('sessions')?.has('one')).toBe(false)
  })

  it('uses the system zone by default and clears a rejected refresh for retry', async () => {
    const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const { gateway, persistence } = await harness([], new MemoryMediaPool(), {})
    expect((await gateway.snapshot()).timeZone).toBe(systemZone)

    persistence.list.mockRejectedValueOnce(new Error('temporary read failure'))
    await expect(gateway.snapshot()).rejects.toThrow('temporary read failure')
    await expect(gateway.snapshot()).resolves.toMatchObject({ sessionCount: 0 })
    await expect(harness([], new MemoryMediaPool(), { timeZone: 'Not/A-Time-Zone' })).rejects.toThrow()
  })

  it('keeps snapshots available and rereads after an uncommitted batch', async () => {
    const firstLog = stored('one', 'r1', [userEvent(0, '2026-08-17T12:00:00.000Z')])
    const fixture = await harness([firstLog])
    fixture.pool.failNextWrites = 1
    expect((await fixture.gateway.snapshot()).sessionCount).toBe(1)
    expect(durableRows(fixture.pool).size).toBe(0)

    await fixture.gateway.snapshot()
    expect(fixture.persistence.open).toHaveBeenCalledTimes(2)
    expect([...durableRows(fixture.pool).keys()]).toEqual(['one'])

    firstLog.revision = 'r2'
    fixture.pool.failNextWrites = 1
    expect((await fixture.gateway.snapshot()).sessionCount).toBe(1)
    expect(durableRows(fixture.pool).get('one')).toMatchObject({ revision: 'r1' })
    await fixture.gateway.snapshot()
    expect(durableRows(fixture.pool).get('one')).toMatchObject({ revision: 'r2' })
  })

  it('retries legacy cleanup after the replacement batch has committed', async () => {
    const pool = new MemoryMediaPool()
    const legacyRows = new Map([['one', { schemaVersion: 4 }]])
    pool.media.set('missher_usage_statistics', { global: null, tables: new Map([['sessions', legacyRows]]) })
    const { ctx, gateway, persistence } = await harness([stored('one', 'r1', [])], pool)
    const unlisten = ctx.on('domain/changed', change => {
      if (change.domain === 'missher_usage_statistics' && change.table === '' && change.operation === 'put') {
        pool.failNextWrites = 1
      }
    })
    expect((await gateway.snapshot()).sessionCount).toBe(1)
    expect(legacyRows.has('one')).toBe(true)
    unlisten()

    expect((await gateway.snapshot()).sessionCount).toBe(1)
    expect(persistence.open).toHaveBeenCalledTimes(1)
    expect(legacyRows.has('one')).toBe(false)
    expect(durableRows(pool).get('one')).toMatchObject({ schemaVersion: 6, revision: 'r1' })
  })
})

it('rechecks a warmed row dirtied while all three readers await other revisions', async () => {
  const readers = ['a', 'b', 'c'].map(id => stored(id, 'r1', []))
  const target = stored('target', 'same', [])
  const { ctx, gateway, persistence } = await harness([...readers, stored('unchanged', 'r1', []), target])
  await gateway.snapshot()
  await gateway.snapshot()
  persistence.open.mockClear()
  for (const log of readers) log.revision = 'r2'
  readers[0]!.onRead = () => {
    const event = userEvent(0, '2026-08-18T00:00:00Z')
    target.events.push(event)
    ctx.emit('session/event', { id: target.header.id } as Session, event)
  }
  expect((await gateway.snapshot()).insights.chatDays).toBe(1)
  expect(persistence.open.mock.calls.map(call => call[0])).toEqual(['a', 'b', 'c', 'target'])
  await gateway.snapshot()
  expect(persistence.open).toHaveBeenCalledTimes(4)
})

describe('derived cache isolation and recovery', () => {
  const first = () => userEvent(0, '2026-08-17T12:00:00Z')
  const next = () => userEvent(1, '2026-08-18T12:00:00Z')
  const many = () => Array.from({ length: 40 }, (_, i) => stored('test-' + i, 'r1', [first()]))

  it.each(['sessionId', 'createdAt', 'timeZone'])('rejects a cached row with a mismatched inner %s', async field => {
    const log = stored('one', 'r1', [first()])
    const { gateway, pool } = await harness([log])
    await gateway.snapshot()
    const record = durableRows(pool).get('one') as { row: Record<string, unknown> }
    record.row[field] = field === 'createdAt' ? 123 : 'other'
    const reopened = await harness([log], pool)
    expect((await reopened.gateway.snapshot()).sessionCount).toBe(1)
    expect(reopened.persistence.open).toHaveBeenCalledTimes(1)
  })

  it('does not publish a read interrupted by both an append and a disposal', async () => {
    const log = stored('race', 'r1', [first()])
    const { ctx, gateway, pool } = await harness([log])
    log.onClose = () => {
      delete log.onClose
      log.events.push(next())
      const live = { id: log.header.id } as Session
      ctx.emit('session/event', live, log.events[1]!)
      ctx.emit('session/disposed', live)
    }
    await gateway.snapshot()
    expect(durableRows(pool).size).toBe(0)
    expect((await gateway.snapshot()).insights.chatDays).toBe(2)
  })

  it('refolds a malformed tail from storage and drops partially applied state', async () => {
    const log = stored('live', 'r1', [first()])
    const live = { id: log.header.id, header: log.header, seq: 1, inheritedEventCount: 0 }
    const { ctx, gateway, persistence } = await harness([log], undefined, undefined, undefined,
      new Map([['live', live as unknown as Session]]))
    await gateway.snapshot()
    log.events.push(next())
    live.seq++
    ctx.emit('session/event', live as unknown as Session, { ...next(), time: NaN })
    const result = await gateway.snapshot()
    expect(result.omittedSessions).toBe(0)
    expect(result.insights.chatDays).toBe(2)
    expect(persistence.open).toHaveBeenCalledTimes(2)
  })

  it('uses one durable row across restarts, retries a failed write and cleans deleted sessions', async () => {
    const logs = many()
    const log = logs[0]!
    const { gateway, pool, persistence } = await harness(logs)
    await gateway.snapshot()
    const media = pool.media.get('missher_usage_statistics')!
    const batch = media.global
    persistence.open.mockClear()
    log.revision = 'r2'
    log.events.push(next())
    pool.failNextWrites = 1
    expect((await gateway.snapshot()).insights.chatDays).toBe(2)
    expect(media.tables.get('sessions')?.has('test-0')).toBeFalsy()
    expect((await gateway.snapshot()).insights.chatDays).toBe(2)
    expect(persistence.open).toHaveBeenCalledTimes(2)
    expect(media.global).toBe(batch)
    expect(media.tables.get('sessions')!.get('test-0')).toMatchObject({ revision: 'r2' })
    const reopened = await harness(logs, pool)
    expect((await reopened.gateway.snapshot()).insights.chatDays).toBe(2)
    expect(reopened.persistence.open).not.toHaveBeenCalled()
    reopened.logs.delete('test-0')
    expect((await reopened.gateway.snapshot()).insights.chatDays).toBe(1)
    expect(durableRows(pool).has('test-0')).toBe(false)
  })

  it('keeps two competing revisions in the global batch when changing multiple sessions', async () => {
    const logs = many()
    const { gateway, pool } = await harness(logs)
    await gateway.snapshot()
    logs[0]!.revision = 'r2'
    await gateway.snapshot()
    for (const log of logs.slice(0, 2)) {
      log.revision = 'r3'
      log.events.push(next())
    }
    await gateway.snapshot()
    for (const log of logs.slice(0, 2)) {
      expect(durableRows(pool).get(String(log.header.id))).toMatchObject({ revision: 'r3' })
      expect(pool.media.get('missher_usage_statistics')!.tables.get('sessions')?.has(log.header.id)).toBeFalsy()
    }
  })
})

it('never revives an invalidated same-revision row after a cache write fails', async () => {
  const log = stored('fixed-revision', 'r1', [userEvent(0, '2026-08-17T00:00:00Z')])
  const { gateway, pool, ctx, persistence } = await harness([log])
  expect((await gateway.snapshot()).insights.chatDays).toBe(1)
  const event = userEvent(1, '2026-08-18T00:00:00Z')
  log.events.push(event)
  ctx.emit('session/event', { id: log.header.id } as Session, event)
  pool.failNextWrites = 1
  for (let i = 0; i < 3; i++) expect((await gateway.snapshot()).insights.chatDays).toBe(2)
  expect(persistence.open).toHaveBeenCalledTimes(3)
})

it('bounds the extra session rows and reopens all revisions without rereading unchanged history', async () => {
  const logs = Array.from({ length: 48 }, (_, i) => stored('s' + i, 'r1', []))
  const { gateway, pool } = await harness(logs)
  await gateway.snapshot()
  for (const log of logs.slice(0, 20)) {
    log.revision = 'r2'
    log.events.push(userEvent(0, '2026-08-16T00:00:00Z'))
    await gateway.snapshot()
  }
  expect(pool.media.get('missher_usage_statistics')!.tables.get('sessions')!.size).toBeLessThanOrEqual(16)
  const reopened = await harness(logs, pool)
  const result = await reopened.gateway.snapshot()
  expect(result.insights.chatDays).toBe(1)
  expect(reopened.persistence.open).not.toHaveBeenCalled()
})

it('rebuilds a v5 row once even with unchanged session identity and revision', async () => {
  const log = stored('one', 'r1', [userEvent(0, '2026-08-17T12:00:00Z')])
  const { gateway, pool } = await harness([log])
  await gateway.snapshot()
  const old = durableRows(pool).get('one') as { schemaVersion: number }
  old.schemaVersion = 5
  const reopened = await harness([log], pool)
  await reopened.gateway.snapshot()
  expect(reopened.persistence.open).toHaveBeenCalledTimes(1)
  expect(durableRows(pool).get('one')).toMatchObject({ schemaVersion: 6 })
  const warm = await harness([log], pool)
  await warm.gateway.snapshot()
  expect(warm.persistence.open).not.toHaveBeenCalled()
})
