import { describe, expect, it } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session/types'
import { createSessionUsageFold, foldSessionUsage } from '../../src/fold.ts'

const header = (overrides: Partial<SessionHeader> = {}): SessionHeader => ({
  version: 4,
  id: 'usage-test' as SessionHeader['id'],
  createdAt: Date.parse('2026-03-01T00:00:00.000Z'),
  isSeeded: false,
  ...overrides,
})

const event = <T extends SessionEvent['type']>(
  seq: number,
  time: string,
  type: T,
  data: Extract<SessionEvent, { type: T }>['data'],
): SessionEvent => ({
  seq: SessionSeq(seq),
  time: Date.parse(time),
  type,
  data,
} as SessionEvent)

const assistant = (turn: number, step: number, usage: {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}): SessionEvent => event(0, '2026-03-01T12:00:00.000Z', 'assistant/message', {
  turn,
  step,
  stream: [],
  usage,
  message: {
    id: `assistant-${turn}-${step}` as never,
    role: 'assistant',
    source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
    content: [],
  },
})

describe('foldSessionUsage', () => {
  it('keeps folds independent across zones, midnight, DST and reordered timestamps', () => {
    const ny = createSessionUsageFold(header(), 'America/New_York', 0)
    const ktm = createSessionUsageFold(header(), 'Asia/Kathmandu', 0)
    const times = ['2026-03-08T04:59:59.999Z', '2026-03-08T05:00:00Z',
      '2026-03-08T07:00:00Z', '2026-03-08T06:59:59.999Z', '2026-03-08T06:59:59.100Z']
    for (const [i, time] of times.entries()) {
      const ev = { ...assistant(i, 0, { inputTokens: 1, outputTokens: 1 }), time: Date.parse(time), seq: SessionSeq(i) }
      ny.append([ev])
      ktm.append([ev])
    }
    expect(ny.snapshot().hourly).toEqual([
      { date: '2026-03-07', hour: 23, tokens: 2 },
      { date: '2026-03-08', hour: 0, tokens: 2 },
      { date: '2026-03-08', hour: 1, tokens: 4 },
      { date: '2026-03-08', hour: 3, tokens: 2 },
    ])
    expect(ktm.snapshot().hourly).toEqual([
      { date: '2026-03-08', hour: 10, tokens: 4 },
      { date: '2026-03-08', hour: 12, tokens: 6 },
    ])
  })

  it('counts retry attempts separately and ignores non-usage stream chunks', () => {
    const events: SessionEvent[] = [assistant(1, 0, { inputTokens: 7, outputTokens: 3 })]
    for (const retry of [1, 2]) {
      events.push(event(retry * 2 - 1, '2026-03-01T12:00:00.000Z', 'llm/retry-started', {
        retryId: `retry-${retry}` as never, turn: 1, step: 0, retry,
      }))
      events.push({ ...assistant(1, 0, { inputTokens: 7, outputTokens: 3 }), seq: SessionSeq(retry * 2) })
    }
    events.push(event(5, '2026-03-01T12:00:00.000Z', 'assistant/attempt', {
      turn: 2, step: 0,
      stream: [{ type: 'chunk', time: 0, chunk: { type: 'text-delta', index: 0, text: 'unfinished' } }],
    }))
    const row = foldSessionUsage(header(), events, 'UTC')
    expect(row.totalTokens).toBe(30)
    expect(row.hourly).toEqual([{ date: '2026-03-01', hour: 12, tokens: 30 }])
    expect(row.validUsageSamples).toBe(3)
    expect(row.incompleteUsageSamples).toBe(0)
  })

  it('replaces repeated usage for one turn and step without double-counting reasoning', () => {
    const chunk = event(1, '2026-03-01T11:59:59.000Z', 'assistant/attempt', {
      turn: 1,
      step: 0,
      stream: [{ type: 'chunk', time: 0, chunk: {
        type: 'usage',
        usage: {
          inputTokens: 100,
          outputTokens: 40,
          cacheReadTokens: 300,
          cacheWriteTokens: 20,
          reasoningTokens: 30,
        },
      } }],
    })
    const final = { ...assistant(1, 0, {
      inputTokens: 120,
      outputTokens: 50,
      cacheReadTokens: 300,
      cacheWriteTokens: 30,
      reasoningTokens: 35,
    }), seq: SessionSeq(2) }

    const row = foldSessionUsage(header(), [chunk, final], 'UTC')

    expect(row.hourly).toEqual([{ date: '2026-03-01', hour: 12, tokens: 500 }])
    expect(row.tokens).toEqual({
      uncachedInput: 120,
      output: 50,
      cacheRead: 300,
      cacheWrite: 30,
    })
    expect(row.totalTokens).toBe(500)
    expect(row.daily).toEqual([{
      date: '2026-03-01',
      humanMessages: 0,
      tokens: 500,
      toolCalls: 0,
    }])
    expect(row.incompleteUsageSamples).toBe(0)
    expect(row.validUsageSamples).toBe(1)
  })

  it('omits unsafe provider usage instead of estimating it', () => {
    const invalid = assistant(1, 0, { inputTokens: -1, outputTokens: 2 })
    const fractional = { ...assistant(2, 0, { inputTokens: 1.5, outputTokens: 2 }), seq: SessionSeq(1) }
    const nonFinite = { ...assistant(3, 0, { inputTokens: Number.POSITIVE_INFINITY, outputTokens: 2 }), seq: SessionSeq(2) }

    const row = foldSessionUsage(header(), [invalid, fractional, nonFinite], 'UTC')

    expect(row.totalTokens).toBe(0)
    expect(row.daily).toEqual([])
    expect(row.incompleteUsageSamples).toBe(3)
    expect(row.validUsageSamples).toBe(0)
  })

  it('uses local calendar days and completed turn time only', () => {
    const events = [
      event(0, '2026-03-08T07:59:00.000Z', 'user/message', {
        id: 'user-1' as never,
        role: 'user',
        source: { kind: 'user' },
        content: [],
      }),
      event(1, '2026-03-08T08:00:00.000Z', 'turn/start', { turn: 1 }),
      event(2, '2026-03-08T08:00:05.500Z', 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(3, '2026-03-09T06:59:00.000Z', 'user/message', {
        id: 'user-2' as never,
        role: 'user',
        source: { kind: 'user' },
        content: [],
      }),
      event(4, '2026-03-09T07:00:00.000Z', 'turn/start', { turn: 2 }),
    ]

    const row = foldSessionUsage(header(), events, 'America/Los_Angeles')

    expect(row.daily.map(day => day.date)).toEqual(['2026-03-07', '2026-03-08'])
    expect(row.completedTurnDurationMs).toBe(5_500)
    expect(row.completedTurnCount).toBe(1)
  })

  it('counts human activity, model settings, direct and nested tools, and skills', () => {
    const ptcCall = {
      rootCallId: 'call-5',
      parentCallId: 'call-5',
      subCallId: 'call-5:ptc:1',
      name: 'list_files',
      arguments: {},
    }
    const events = [
      event(0, '2026-03-01T10:00:00.000Z', 'user/message', {
        id: 'human' as never,
        role: 'user',
        source: { kind: 'user' },
        content: [],
      }),
      event(1, '2026-03-01T10:00:01.000Z', 'user/message', {
        id: 'skill-injected',
        role: 'user',
        source: { kind: 'skill-invocation', name: 'preview', form: 'instructions' },
        content: [],
      } as never),
      event(2, '2026-03-01T10:00:02.000Z', 'request/header', {
        reason: 'initial',
        header: {
          config: {
            provider: 'deepseek',
            model: 'deepseek-v4-flash',
            reasoningEffort: 'max' as never,
          },
        },
      }),
      { ...assistant(1, 0, { inputTokens: 0, outputTokens: 0 }), seq: SessionSeq(3) },
      event(4, '2026-03-01T10:00:03.000Z', 'tool/call', {
        turn: 1,
        step: 0,
        callId: 'call-1' as never,
        name: 'skill',
        arguments: '{"name":"playwright"}',
      }),
      event(5, '2026-03-01T10:00:04.000Z', 'tool/call', {
        turn: 1,
        step: 0,
        callId: 'call-2' as never,
        name: 'bash',
        arguments: '{}',
      }),
      event(6, '2026-03-01T10:00:05.000Z', 'tool/code-dispatch-start' as never, {
        rootCallId: 'call-3',
        parentCallId: 'call-3',
        subCallId: 'call-3:code:0',
        name: 'read_file',
        arguments: { path: '/private/value' },
      } as never),
      event(7, '2026-03-01T10:00:06.000Z', 'tool/call', {
        turn: 1,
        step: 0,
        callId: 'call-4' as never,
        name: 'skill',
        arguments: '{not-json',
      }),
      event(8, '2026-03-01T10:00:07.000Z', 'tool/ptc-dispatch-start' as never, ptcCall as never),
      event(9, '2026-03-01T10:00:08.000Z', 'tool/ptc-dispatch' as never, {
        ...ptcCall, isError: false, content: [],
      } as never),
    ]

    const row = foldSessionUsage(header(), events, 'UTC')

    expect(row.daily).toEqual([{
      date: '2026-03-01',
      humanMessages: 1,
      tokens: 0,
      toolCalls: 5,
    }])
    expect(row.models).toEqual({ 'deepseek/deepseek-v4-flash': 1 })
    expect(row.reasoningEfforts).toEqual({ max: 1 })
    expect(row.skills).toEqual({ playwright: 1, preview: 1 })
    expect(row.tools).toEqual({ bash: 1, list_files: 1, read_file: 1, skill: 2 })
  })

  it('excludes the inherited fork prefix using the durable seed length', () => {
    const inherited = [
      event(0, '2026-02-01T10:00:00.000Z', 'user/message', {
        id: 'parent-user' as never, role: 'user', source: { kind: 'user' }, content: [],
      }),
      { ...assistant(1, 0, { inputTokens: 50, outputTokens: 10 }), seq: SessionSeq(1) },
    ]
    const own = [
      event(2, '2026-03-01T10:00:00.000Z', 'user/message', {
        id: 'child-user' as never, role: 'user', source: { kind: 'user' }, content: [],
      }),
      { ...assistant(2, 0, { inputTokens: 7, outputTokens: 3 }), seq: SessionSeq(3) },
    ]

    const row = foldSessionUsage(
      header({ parentSession: 'parent' as never, isSeeded: true }),
      [...inherited, ...own],
      'UTC',
      2,
    )

    expect(row.totalTokens).toBe(10)
    expect(row.daily).toEqual([{
      date: '2026-03-01',
      humanMessages: 1,
      tokens: 10,
      toolCalls: 0,
    }])
  })

  it('rejects malformed usage and unsafe aggregate totals without retaining payloads', () => {
    const malformed = (seq: number, turn: number, usage: unknown): SessionEvent => event(
      seq,
      '2026-03-01T12:00:00.000Z',
      'assistant/message',
      {
        turn,
        step: 0,
        usage,
        message: {
          id: `malformed-${turn}`,
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [],
        },
      } as never,
    )
    const events = [
      malformed(0, 0, null),
      malformed(1, 1, 5),
      malformed(2, 2, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }),
      malformed(3, 3, { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 }),
      malformed(4, 4, { inputTokens: 0, outputTokens: 1 }),
    ]

    const row = foldSessionUsage(header(), events, 'UTC')

    expect(row.totalTokens).toBe(Number.MAX_SAFE_INTEGER)
    expect(row.validUsageSamples).toBe(1)
    expect(row.incompleteUsageSamples).toBe(4)
    expect(row.daily[0]?.tokens).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('ignores empty names, malformed skill arguments, and incomplete turn pairs', () => {
    const events = [
      event(0, '2026-03-01T10:00:00.000Z', 'user/message', {
        id: 'empty-skill',
        role: 'user',
        source: { kind: 'skill-invocation', name: '', form: 'instructions' },
        content: [],
      } as never),
      ...['null', '5', '{"name":""}', '{"name":5}'].map((argumentsJson, index) => event(
        index + 1,
        '2026-03-01T10:00:01.000Z',
        'tool/call',
        { turn: 1, step: index, callId: `call-${index}`, name: 'skill', arguments: argumentsJson } as never,
      )),
      event(5, '2026-03-01T10:00:02.000Z', 'tool/call', {
        turn: 1, step: 5, callId: 'empty-tool', name: '', arguments: '{}',
      } as never),
      event(6, '2026-03-01T10:00:03.000Z', 'turn/end', { turn: 7, reason: { kind: 'completed' } }),
      event(7, '2026-03-01T10:00:05.000Z', 'turn/start', { turn: 8 }),
      event(8, '2026-03-01T10:00:04.000Z', 'turn/end', { turn: 8, reason: { kind: 'completed' } }),
      event(9, '2026-03-01T10:00:06.000Z', 'assistant/message', {
        stream: [],
        turn: 9,
        step: 0,
        message: {
          id: 'assistant-no-usage',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [],
        },
      } as never),
      event(10, '2026-03-01T10:00:07.000Z', 'request/header', {
        reason: 'initial',
        header: { config: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' } },
      } as never),
      event(11, '2026-03-01T10:00:08.000Z', 'assistant/message', {
        stream: [],
        turn: 10,
        step: 0,
        message: {
          id: 'assistant-routed-no-usage',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
          content: [],
        },
      } as never),
    ]

    const row = foldSessionUsage(header(), events, 'UTC')

    expect(row.skills).toEqual({})
    expect(row.tools).toEqual({ skill: 4 })
    expect(row.completedTurnCount).toBe(0)
    expect(row.models).toEqual({ 'deepseek/deepseek-chat': 1 })
    expect(row.reasoningEfforts).toEqual({ high: 1 })
  })

  it('handles an empty durable event suffix', () => {
    const row = foldSessionUsage(header(), [], 'UTC')

    expect(row.lastSeq).toBe(-1)
    expect(row.daily).toEqual([])
    expect(row.totalTokens).toBe(0)
  })

  it('does not publish a completed duration after safe-integer overflow', () => {
    const firstStart = { ...event(0, '2026-03-01T00:00:00.000Z', 'turn/start', { turn: 1 }), time: -4_000_000_000_000_000 }
    const firstEnd = { ...event(1, '2026-03-01T00:00:00.000Z', 'turn/end', {
      turn: 1, reason: { kind: 'completed' },
    }), time: 4_000_000_000_000_000 }
    const secondStart = { ...event(2, '2026-03-01T00:00:00.000Z', 'turn/start', { turn: 2 }), time: -4_000_000_000_000_000 }
    const secondEnd = { ...event(3, '2026-03-01T00:00:00.000Z', 'turn/end', {
      turn: 2, reason: { kind: 'completed' },
    }), time: 4_000_000_000_000_000 }

    const row = foldSessionUsage(header(), [firstStart, firstEnd, secondStart, secondEnd], 'UTC')

    expect(row.completedTurnDurationMs).toBe(8_000_000_000_000_000)
    expect(row.completedTurnCount).toBe(1)
  })
})


describe('hourly attribution', () => {
  it('keeps local-day boundaries, inherited events and invalid usage consistent with daily totals', () => {
    const times = ['2026-10-02T14:00:00Z', '2026-10-02T15:59:59Z', '2026-10-02T16:00:00Z', '2026-10-02T17:00:00Z']
    const events = times.map((time, i) => ({
      ...assistant(i, 0, { inputTokens: i === 3 ? -1 : 70, outputTokens: 30 }),
      seq: SessionSeq(i), time: Date.parse(time),
    }))
    const row = foldSessionUsage(header(), events, 'Asia/Shanghai', 1)
    expect(row.hourly).toEqual([
      { date: '2026-10-02', hour: 23, tokens: 100 },
      { date: '2026-10-03', hour: 0, tokens: 100 },
    ])
    expect(row.totalTokens).toBe(200)
    expect(row.incompleteUsageSamples).toBe(1)
    for (const day of row.daily) expect(row.hourly.filter(hour => hour.date === day.date).reduce((sum, hour) => sum + hour.tokens, 0)).toBe(day.tokens)
  })
})

describe('live fold snapshots', () => {
  const sample = (seq: number, turn: number, inputTokens: number, day = 1) => ({
    ...assistant(turn, 1, { inputTokens, outputTokens: 0 }),
    seq: SessionSeq(seq), time: Date.UTC(2026, 2, day, 6),
  })

  it('reconsiders later samples skipped for overflow when an older key moves to a new day', () => {
    const fold = createSessionUsageFold(header(), 'UTC', 0)
    const events = [sample(0, 1, Number.MAX_SAFE_INTEGER), sample(1, 2, 9)]
    fold.append(events)
    expect(fold.snapshot()).toMatchObject({ validUsageSamples: 1, incompleteUsageSamples: 1 })
    for (const ev of [sample(2, 1, 3, 2), sample(3, 3, 5), sample(4, 2, Number.MAX_SAFE_INTEGER)]) {
      fold.append([ev])
      events.push(ev)
      expect(fold.snapshot()).toEqual(foldSessionUsage(header(), events, 'UTC'))
    }
    expect(fold.snapshot().hourly).toEqual([
      { date: '2026-03-01', hour: 6, tokens: 5 },
      { date: '2026-03-02', hour: 6, tokens: 3 },
    ])
  })

  it('keeps previous results isolated and only counts the final valid value of a new key', () => {
    const fold = createSessionUsageFold(header(), 'UTC', 0)
    fold.append([sample(0, 1, 8)])
    const old = fold.snapshot()
    const copy = fold.snapshot()
    copy.hourly[0]!.tokens = copy.tokens.uncachedInput = 99
    fold.append([sample(1, 2, 2), sample(2, 2, 4), sample(3, 2, -1)])
    expect(fold.snapshot()).toMatchObject({
      hourly: [{ tokens: 12 }], tokens: { uncachedInput: 12 }, incompleteUsageSamples: 1,
    })
    expect(old).toMatchObject({ hourly: [{ tokens: 8 }], tokens: { uncachedInput: 8 } })
  })
})

it('does not reuse a valid calendar second beyond the JavaScript timestamp limit', () => {
  const limit = 8_640_000_000_000_000
  const fold = createSessionUsageFold(header({ createdAt: limit }), 'UTC', 0)
  expect(() => fold.append([{ ...assistant(1, 1, { inputTokens: 1, outputTokens: 0 }), time: limit + 1 }])).toThrow(RangeError)
})

it('keeps a finished attempt when the same step settles again without a retry event', () => {
  const first = event(0, '2026-03-01T23:59:59Z', 'assistant/attempt', {
    turn: 1, step: 0,
    stream: [
      { type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 } } },
      { type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: 'stop' } } },
    ],
  })
  const next = { ...assistant(1, 0, { inputTokens: 20, outputTokens: 5 }), seq: SessionSeq(1), time: Date.parse('2026-03-02T00:00:01Z') }
  const fold = createSessionUsageFold(header(), 'UTC', 0)
  fold.append([first])
  expect(fold.snapshot().totalTokens).toBe(16)
  fold.append([next])
  const row = fold.snapshot()
  expect(row.totalTokens).toBe(41)
  expect(row.validUsageSamples).toBe(2)
  expect(row.hourly).toEqual([{ date: '2026-03-01', hour: 23, tokens: 16 }, { date: '2026-03-02', hour: 0, tokens: 25 }])
  expect(row).toEqual(foldSessionUsage(header(), [first, next], 'UTC'))
})
