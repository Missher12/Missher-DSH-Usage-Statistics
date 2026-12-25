import { describe, expect, it } from 'vitest'
import { aggregateUsageRows as aggregateInTypeScript } from '../../src/aggregate.ts'
import { loadRustUsageAggregator } from '../../src/rust-aggregate.ts'
import type { SessionUsageRow } from '../../src/types.ts'

const row = (overrides: Partial<SessionUsageRow> = {}): SessionUsageRow => ({
  sessionId: 'row-1',
  createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
  timeZone: 'Asia/Shanghai',
  lastSeq: 10,
  tokens: { uncachedInput: 100, output: 200, cacheRead: 300, cacheWrite: 400 },
  totalTokens: 1_000,
  validUsageSamples: 1,
  incompleteUsageSamples: 0,
  completedTurnDurationMs: 5_000,
  completedTurnCount: 1,
  daily: [],
  hourly: [],
  models: {},
  reasoningEfforts: {},
  skills: {},
  tools: {},
  ...overrides,
})

describe.each([
  ['TypeScript', aggregateInTypeScript],
  ['Rust / WASM', loadRustUsageAggregator()],
] as const)('usage aggregation in %s', (_engine, aggregateUsageRows) => {
  it('aggregates all-time metrics, calendar streaks, insights, and top features', () => {
    const snapshot = aggregateUsageRows([
      row({
        daily: [
          { date: '2026-08-14', humanMessages: 1, tokens: 100, toolCalls: 1 },
          { date: '2026-08-16', humanMessages: 1, tokens: 200, toolCalls: 2 },
          { date: '2026-08-17', humanMessages: 1, tokens: 300, toolCalls: 1 },
        ],
        models: { 'deepseek/deepseek-v4-flash': 3 },
        reasoningEfforts: { max: 3 },
        skills: { preview: 3, playwright: 2 },
        tools: { bash: 4, skill: 2 },
      }),
      row({
        sessionId: 'row-2',
        tokens: { uncachedInput: 50, output: 50, cacheRead: 100, cacheWrite: 0 },
        totalTokens: 200,
        completedTurnDurationMs: 12_000,
        daily: [
          { date: '2026-08-17', humanMessages: 1, tokens: 50, toolCalls: 1 },
        ],
        models: { 'deepseek/deepseek-chat': 1 },
        reasoningEfforts: { high: 1 },
        skills: { preview: 1 },
        tools: { read_file: 1 },
      }),
    ], {
      now: Date.parse('2026-08-18T04:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
      omittedSessions: 2,
    })

    expect(snapshot.summary).toEqual({
      totalTokens: 1_200,
      peakDailyTokens: 350,
      longestSessionMs: 12_000,
      currentStreakDays: 2,
      longestStreakDays: 2,
    })
    expect(snapshot.insights).toEqual({
      cacheHitRate: 400 / 950,
      mostUsedModel: 'deepseek/deepseek-v4-flash',
      mostUsedReasoningEffort: 'max',
      uniqueSkills: 2,
      totalToolCalls: 7,
      chatDays: 3,
    })
    expect(snapshot.features.slice(0, 4)).toEqual([
      { kind: 'skill', name: 'preview', count: 4 },
      { kind: 'tool', name: 'bash', count: 4 },
      { kind: 'skill', name: 'playwright', count: 2 },
      { kind: 'tool', name: 'skill', count: 2 },
    ])
    expect(snapshot.sessionCount).toBe(2)
    expect(snapshot.omittedSessions).toBe(2)
    expect(snapshot.incompleteUsageSamples).toBe(0)
  })

  it('returns an exact 53-by-7 visible range and stable token intensity', () => {
    const snapshot = aggregateUsageRows([row({
      daily: [
        { date: '2025-08-17', humanMessages: 1, tokens: 99, toolCalls: 0 },
        { date: '2025-08-14', humanMessages: 1, tokens: 1, toolCalls: 0 },
        { date: '2026-08-18', humanMessages: 1, tokens: 100, toolCalls: 0 },
      ],
    })], {
      now: Date.parse('2026-08-18T04:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
    })

    expect(snapshot.activity).toHaveLength(371)
    expect(snapshot.activity[0]?.date).toBe('2025-08-17')
    expect(snapshot.activity.at(-1)?.date).toBe('2026-08-22')
    expect(snapshot.activity.find(day => day.date === '2025-08-17')?.level).toBeGreaterThan(0)
    expect(snapshot.activity.find(day => day.date === '2026-08-18')?.level).toBe(4)
    expect(snapshot.activity.filter(day => day.level === 0)).toHaveLength(369)
  })

  it('keeps token and duration metrics unavailable when no authoritative sample exists', () => {
    const snapshot = aggregateUsageRows([row({
      tokens: { uncachedInput: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      totalTokens: 0,
      validUsageSamples: 0,
      incompleteUsageSamples: 2,
      completedTurnDurationMs: 0,
      completedTurnCount: 0,
    })], {
      now: Date.parse('2026-08-18T04:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
    })

    expect(snapshot.summary.totalTokens).toBeNull()
    expect(snapshot.summary.peakDailyTokens).toBeNull()
    expect(snapshot.summary.longestSessionMs).toBeNull()
    expect(snapshot.insights.cacheHitRate).toBeNull()
    expect(snapshot.incompleteUsageSamples).toBe(2)
  })

  it('uses deterministic tie breaks, activity-only intensity, and option defaults', () => {
    const snapshot = aggregateUsageRows([row({
      daily: [
        { date: '2026-08-17', humanMessages: 0, tokens: 0, toolCalls: 0 },
        { date: '2026-08-18', humanMessages: 0, tokens: 0, toolCalls: 1 },
      ],
      models: { zeta: 2, alpha: 2 },
      reasoningEfforts: { low: 1, high: 1 },
      skills: { same: 1 },
      tools: { same: 1, zeta: 1, alpha: 1 },
    })], {
      now: Date.parse('2026-08-18T04:00:00.000Z'),
      timeZone: 'Asia/Shanghai',
    })

    expect(snapshot.omittedSessions).toBe(0)
    expect(snapshot.insights.mostUsedModel).toBe('alpha')
    expect(snapshot.insights.mostUsedReasoningEffort).toBe('high')
    expect(snapshot.activity.find(day => day.date === '2026-08-18')?.level).toBe(4)
    expect(snapshot.features.slice(0, 4)).toEqual([
      { kind: 'skill', name: 'same', count: 1 },
      { kind: 'tool', name: 'alpha', count: 1 },
      { kind: 'tool', name: 'same', count: 1 },
      { kind: 'tool', name: 'zeta', count: 1 },
    ])
  })
  it('merges sessions into exactly 24 hours of today in the configured zone, without older days', () => {
    const rows = [row({ hourly: [
      { date: '2026-10-02', hour: 23, tokens: 999 },
      { date: '2026-10-03', hour: 0, tokens: 100 },
      { date: '2026-10-03', hour: 7, tokens: 200 },
    ] }), row({ hourly: [{ date: '2026-10-03', hour: 7, tokens: 300 }] })]
    const result = aggregateUsageRows(rows, { now: Date.parse('2026-10-02T23:30:00Z'), timeZone: 'Asia/Shanghai' })
    expect(result.hourly.date).toBe('2026-10-03')
    expect(result.hourly.tokens).toHaveLength(24)
    expect(result.hourly.tokens[0]).toBe(100)
    expect(result.hourly.tokens[7]).toBe(500)
    expect(result.hourly.tokens.reduce((a, b) => a + b, 0)).toBe(600)
    const next = aggregateUsageRows(rows, { now: Date.parse('2026-10-03T16:00:00Z'), timeZone: 'Asia/Shanghai' })
    expect(next.hourly.date).toBe('2026-10-04')
    expect(next.hourly.tokens).toEqual(Array(24).fill(0))
  })

  it('keeps every count across batch boundaries and starts the next snapshot empty', () => {
    const date = '2026-11-01'
    const options = { now: Date.parse('2026-11-01T09:55:00Z'), timeZone: 'America/Los_Angeles' }
    const rows = Array.from({ length: 900 }, (_, index) => row({
      sessionId: `batch-${index}`,
      hourly: [
        { date, hour: 1, tokens: 400 },
        { date: '2026-10-31', hour: 23, tokens: 500 },
        { date, hour: 1, tokens: 100 },
      ],
      daily: [
        { date, humanMessages: 1, tokens: 500, toolCalls: 2 },
        { date: '2026-10-31', humanMessages: 0, tokens: 500, toolCalls: 0 },
      ],
      incompleteUsageSamples: 1,
      models: { ['é']: 1, ['e\u0301']: 1 },
      reasoningEfforts: { max: 1 },
      skills: { ['constructor']: 1 },
      tools: { ['constructor']: 1, ['__proto__']: 1 },
    }))

    const snapshot = aggregateUsageRows(rows, options)
    expect(snapshot.summary.totalTokens).toBe(900_000)
    expect(snapshot.summary.peakDailyTokens).toBe(450_000)
    expect(snapshot.hourly.tokens[1]).toBe(450_000)
    expect(snapshot.insights).toEqual({
      cacheHitRate: 300 / 800,
      mostUsedModel: 'é',
      mostUsedReasoningEffort: 'max',
      uniqueSkills: 1,
      totalToolCalls: 1_800,
      chatDays: 1,
    })
    expect(snapshot.features).toEqual([
      { kind: 'skill', name: 'constructor', count: 900 },
      ...['__proto__', 'constructor'].sort((a, b) => a.localeCompare(b))
        .map(name => ({ kind: 'tool', name, count: 900 })),
    ])
    expect(snapshot.incompleteUsageSamples).toBe(900)
    expect(aggregateUsageRows([], options).summary.totalTokens).toBeNull()
    expect(aggregateUsageRows([], options).hourly.tokens).toEqual(Array(24).fill(0))
  })

  it('preserves the accumulation order when a total exceeds the safe integer range', () => {
    const date = '2026-08-18'
    const rows = [Number.MAX_SAFE_INTEGER, 1, 1].map(uncachedInput => row({
      tokens: { uncachedInput, output: 0, cacheRead: 0, cacheWrite: 0 },
      totalTokens: uncachedInput,
      daily: [{ date, humanMessages: 0, tokens: uncachedInput, toolCalls: 0 }],
      hourly: [{ date, hour: 4, tokens: uncachedInput }],
    }))
    const snapshot = aggregateUsageRows(rows, { now: Date.parse(date + 'T04:00:00Z'), timeZone: 'UTC' })
    const rounded = Number.MAX_SAFE_INTEGER + 1
    expect(snapshot.summary.totalTokens).toBe(rounded)
    expect(snapshot.summary.peakDailyTokens).toBe(rounded)
    expect(snapshot.hourly.tokens[4]).toBe(rounded)
  })
})

it('rebuilds grid values on each snapshot and changes labels at the local Sunday boundary', () => {
  const now = Date.parse('2026-03-07T16:00:00Z')
  const days = [{ date: '2026-03-07', tokens: 17, humanMessages: 1, toolCalls: 0 }]
  for (const aggregate of [aggregateInTypeScript, loadRustUsageAggregator()]) {
    const snapshot = (timeZone: string, daily = days) => aggregate([row({ daily })], { now, timeZone })
    const utc = snapshot('UTC')
    expect(utc.activity.at(-1)).toMatchObject({ date: '2026-03-07', tokens: 17, level: 4 })
    utc.activity[370]!.date = 'changed'
    expect(snapshot('UTC', []).activity.at(-1)).toMatchObject({ date: '2026-03-07', tokens: 0, level: 0 })
    expect(snapshot('Asia/Shanghai').activity.at(-1)!.date).toBe('2026-03-14')
    expect(snapshot('UTC').activity.at(-1)!.date).toBe('2026-03-07')
  }
})
