/** Pure fold from one immutable session inspection to privacy-minimal usage facts. */

import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session/types'
import type { SessionUsageRow, UsageDay, UsageHour, UsageTokenBuckets } from './types.ts'

// A refresh often folds many sessions in the same zone. Keep one immutable
// formatter, never the session data. A live fold retains its own zone on a switch.
let lastCalendar: { zone: string; formatter: Intl.DateTimeFormat } | undefined

export function sessionCalendar(zone: string) {
  if (lastCalendar?.zone !== zone) {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', hourCycle: 'h23',
    })
    lastCalendar = { zone, formatter }
  }
  const { formatter } = lastCalendar
  // Zone transitions occur on whole seconds. Cache only the last projected
  // second of this fold, including for interleaved out-of-order events.
  let previous: { second: number; date: string; hour: number } | undefined
  return (time: number) => {
    const second = Math.floor(new Date(time).getTime() / 1000)
    if (previous?.second === second) return previous
    // Common ICU output, with the parts API for other locale layouts and
    // non-four-digit years. Both paths use the same zone-aware formatter.
    const text = formatter.format(time)
    if (text.length === 14 && text[2] === '/' && text[5] === '/' && text[10] === ',' && text[11] === ' ') {
      const date = text.slice(6, 10) + '-' + text.slice(0, 2) + '-' + text.slice(3, 5)
      previous = { second, date, hour: Number(text.slice(12)) }
      return previous
    }
    const parts = formatter.formatToParts(time)
    const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)!.value
    previous = { second, date: `${value('year')}-${value('month')}-${value('day')}`, hour: Number(value('hour')) }
    return previous
  }
}

interface UsageSample {
  readonly buckets: UsageTokenBuckets
  readonly date: string
  readonly hour: number
}

interface DayAccumulator {
  humanMessages: number
  toolCalls: number
}

const zeroTokens = (): UsageTokenBuckets => ({
  uncachedInput: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

/** Whether a provider count is exact enough to join persisted aggregates. */
function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Parse four disjoint provider buckets, rejecting the entire unsafe sample. */
function tokenBuckets(value: unknown): UsageTokenBuckets | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const usage = value as Record<string, unknown>
  const uncachedInput = usage.inputTokens
  const output = usage.outputTokens
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  if (!validCount(uncachedInput) || !validCount(output) || !validCount(cacheRead) || !validCount(cacheWrite)) return
  return { uncachedInput, output, cacheRead, cacheWrite }
}

/** Add one count into a deterministic name counter. */
function increment(map: Map<string, number>, name: string): void {
  if (name.length === 0) return
  map.set(name, (map.get(name) ?? 0) + 1)
}

/** Materialize a sorted plain record for JSON storage and stable tests. */
function recordOf(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map].sort(([left], [right]) => left.localeCompare(right)))
}

/** Return the mutable accumulator for one local day. */
function dayOf(days: Map<string, DayAccumulator>, date: string): DayAccumulator {
  let day = days.get(date)
  if (day === undefined) {
    day = { humanMessages: 0, toolCalls: 0 }
    days.set(date, day)
  }
  return day
}

/** Read the final usage sample without expanding compact text and reasoning runs. */
function usageOf(event: Extract<SessionEvent, { type: 'assistant/message' | 'assistant/attempt' }>): { usage?: unknown } | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) {
    return event.data
  }
  for (let index = event.data.stream.length - 1; index >= 0; index -= 1) {
    const record = event.data.stream[index]
    if (record?.type === 'chunk' && record.chunk.type === 'usage') {
      return record.chunk
    }
  }
  return undefined
}

/** Extract a skill name without retaining or returning the raw arguments. */
function skillNameFromArguments(argumentsJson: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const name = (parsed as Record<string, unknown>).name
    return typeof name === 'string' && name.length > 0 ? name : undefined
  } catch {
    return undefined
  }
}

/** Add two non-negative safe integers, or decline an unsafe aggregate. */
function safeSum(left: number, right: number): number | undefined {
  const sum = left + right
  return Number.isSafeInteger(sum) ? sum : undefined
}

/**
 * Fold one session's owned event suffix into a derived usage row.
 * @param header - Immutable session identity and persisted prefix facts.
 * @param events - Ordered durable events belonging to the session.
 * @param timeZone - IANA zone used for local calendar aggregation.
 * @param inheritedEventCount - Exact fork-inherited prefix length owned by persistence.
 * @returns Privacy-minimal usage facts for this session revision.
 */
export function foldSessionUsage(
  header: SessionHeader,
  events: readonly SessionEvent[],
  timeZone: string,
  inheritedEventCount = 0,
): SessionUsageRow {
  const fold = createSessionUsageFold(header, timeZone, inheritedEventCount)
  fold.append(events)
  return fold.snapshot()
}

/** Keep a fold at a known prefix so subsequent committed events can extend it. */
export function createSessionUsageFold(header: SessionHeader, timeZone: string, inheritedEventCount: number) {
  // Constructing the formatter validates the time zone even for an empty log.
  const calendar = sessionCalendar(timeZone)
  void calendar(header.createdAt)
  const days = new Map<string, DayAccumulator>()
  const skills = new Map<string, number>()
  const tools = new Map<string, number>()
  const samples = new Map<string, UsageSample>()
  const routes = new Map<string, { model?: string; reasoningEffort?: string }>()
  // Replacing a previously counted key can affect overflow decisions for
  // every later sample. In that case replay in original insertion order.
  let pending: Map<string, UsageSample> | undefined
  let tokens = zeroTokens()
  let totalTokens = 0
  let validUsageSamples = 0
  const dailyTokens = new Map<string, number>()
  const hours = new Map<string, UsageHour>()
  const attempts = new Map<string, number>()
  const openTurns = new Map<number, number>()
  let route: { model?: string; reasoningEffort?: string } = {}
  let completedTurnDurationMs = 0
  let completedTurnCount = 0
  let invalidSamples = 0
  let lastSeq = -1

  function append(events: readonly SessionEvent[]): void {
    for (const item of events) {
      lastSeq = item.seq
      if (item.seq < inheritedEventCount) continue
      const type = item.type as string
      const data = item.data as unknown as Record<string, unknown>

      if (item.type === 'user/message') {
        const source = item.data.source as { kind?: string; name?: string }
        if (source.kind === 'user') dayOf(days, calendar(item.time).date).humanMessages += 1
        if (source.kind === 'skill-invocation' && typeof source.name === 'string') increment(skills, source.name)
      } else if (item.type === 'request/header') {
        const config = item.data.header.config
        route = { model: `${config.provider}/${config.model}`, reasoningEffort: config.reasoningEffort }
      } else if (item.type === 'turn/start') {
        openTurns.set(item.data.turn, item.time)
      } else if (item.type === 'turn/end') {
        const startedAt = openTurns.get(item.data.turn)
        openTurns.delete(item.data.turn)
        if (startedAt !== undefined && item.time >= startedAt) {
          const duration = safeSum(completedTurnDurationMs, item.time - startedAt)
          if (duration !== undefined) {
            completedTurnDurationMs = duration
            completedTurnCount += 1
          }
        }
      }

      if (type === 'tool/call' || type === 'tool/ptc-dispatch-start' || type === 'tool/code-dispatch-start') {
        const name = data.name
        if (typeof name === 'string' && name.length > 0) {
          increment(tools, name)
          dayOf(days, calendar(item.time).date).toolCalls += 1
          if (type === 'tool/call' && name === 'skill' && typeof data.arguments === 'string') {
            const skillName = skillNameFromArguments(data.arguments)
            if (skillName !== undefined) increment(skills, skillName)
          }
        }
      }

      if (type === 'llm/retry-started') {
        const stepKey = `${String(data.turn)}:${String(data.step)}`
        attempts.set(stepKey, (attempts.get(stepKey) ?? 0) + 1)
        continue
      }
      if (item.type !== 'assistant/message' && item.type !== 'assistant/attempt') continue
      const stepKey = `${item.data.turn}:${item.data.step}`
      const key = `${stepKey}:${attempts.get(stepKey) ?? 0}`
      const observed = usageOf(item)
      if (observed !== undefined) {
        const buckets = tokenBuckets(observed.usage)
        if (!buckets) {
          invalidSamples += 1
          continue
        }
        const { date, hour } = calendar(item.time)
        const sample = { buckets, date, hour }
        if (pending && samples.has(key) && !pending.has(key)) pending = undefined
        samples.set(key, sample)
        pending?.set(key, sample)
        // A settled attempt with a finish chunk is a separate billed call,
        // even if the next call on this step has no retry-started event.
        if (item.type === 'assistant/attempt'
          && item.data.stream.some(record => record?.type === 'chunk' && record.chunk.type === 'finish')) {
          attempts.set(stepKey, (attempts.get(stepKey) ?? 0) + 1)
        }
      } else if (item.type !== 'assistant/message') continue
      routes.set(key, route)
    }
  }

  function snapshot(): SessionUsageRow {
    if (!pending) {
      dailyTokens.clear()
      hours.clear()
      tokens = zeroTokens()
      totalTokens = validUsageSamples = 0
    }
    for (const { buckets, date, hour } of (pending ?? samples).values()) {
      const { uncachedInput, output, cacheRead, cacheWrite } = buckets
      // Validated buckets are non-negative integers. A safe grand total also
      // bounds each individual bucket, date and hour.
      const amount = uncachedInput + output + cacheRead + cacheWrite
      const next = safeSum(totalTokens, amount)
      if (next === undefined) continue
      totalTokens = next
      validUsageSamples += 1
      tokens.uncachedInput += uncachedInput
      tokens.output += output
      tokens.cacheRead += cacheRead
      tokens.cacheWrite += cacheWrite
      dailyTokens.set(date, (dailyTokens.get(date) ?? 0) + amount)
      const key = `${date}:${hour}`
      const previous = hours.get(key)
      if (previous) previous.tokens += amount
      else hours.set(key, { date, hour, tokens: amount })
    }
    pending = new Map()
    const models = new Map<string, number>()
    const reasoningEfforts = new Map<string, number>()
    for (const route of routes.values()) {
      if (route.model !== undefined) increment(models, route.model)
      if (route.reasoningEffort !== undefined) increment(reasoningEfforts, route.reasoningEffort)
    }

    const daily: UsageDay[] = [...new Set([...days.keys(), ...dailyTokens.keys()])]
      .sort((a, b) => a.localeCompare(b))
      .map(date => {
        const day = days.get(date)
        return { date, humanMessages: day?.humanMessages ?? 0, tokens: dailyTokens.get(date) ?? 0, toolCalls: day?.toolCalls ?? 0 }
      })

    return {
      sessionId: header.id,
      createdAt: header.createdAt,
      timeZone,
      lastSeq,
      tokens: { ...tokens },
      totalTokens,
      incompleteUsageSamples: invalidSamples + (samples.size - validUsageSamples),
      validUsageSamples,
      completedTurnDurationMs,
      completedTurnCount,
      daily,
      hourly: Array.from(hours.values(), hour => ({ ...hour })).sort((a, b) => a.date.localeCompare(b.date) || a.hour - b.hour),
      models: recordOf(models),
      reasoningEfforts: recordOf(reasoningEfforts),
      skills: recordOf(skills),
      tools: recordOf(tools),
    }
  }

  return { append, snapshot }
}
