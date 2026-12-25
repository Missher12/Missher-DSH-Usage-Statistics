/** Pure aggregation across privacy-minimal per-session rows. */

import type {
  SessionUsageRow,
  UsageActivityDay,
  UsageFeature,
  UsageInsightsSnapshot,
  UsageTokenBuckets,
} from './types.ts'
import { sessionCalendar } from './fold.ts'

/** Inputs that date one immutable aggregate cut. */
export interface AggregateUsageOptions {
  now: number
  timeZone: string
  omittedSessions?: number
}

interface DayTotals {
  humanMessages: number
  tokens: number
  toolCalls: number
}

/** Merged statistics before calendar display, rankings and null handling. */
export interface UsageTotals {
  tokens: UsageTokenBuckets
  validUsageSamples: number
  incompleteUsageSamples: number
  completedTurnCount: number
  longestSessionMs: number
  days: ReadonlyMap<string, DayTotals>
  hourlyTokens: number[]
  models: ReadonlyMap<string, number>
  reasoningEfforts: ReadonlyMap<string, number>
  skills: ReadonlyMap<string, number>
  tools: ReadonlyMap<string, number>
}

/** Parse a canonical date key onto the UTC calendar arithmetic plane. */
function dayNumber(date: string): number {
  const separator = date.indexOf('-')
  return Math.floor(Date.UTC(
    Number(date.slice(0, separator)),
    Number(date.slice(separator + 1, separator + 3)) - 1,
    Number(date.slice(separator + 4)),
  ) / 86_400_000)
}

/** Format a UTC calendar day number as a canonical date key. */
function dateFromDayNumber(value: number): string {
  return new Date(value * 86_400_000).toISOString().slice(0, 10)
}

/** Add one named count map into the aggregate. */
function mergeCounts(target: Map<string, number>, values: Record<string, number>): void {
  for (const name in values) {
    if (Object.hasOwn(values, name)) target.set(name, (target.get(name) ?? 0) + values[name]!)
  }
}

/** Resolve a deterministic most-used key. */
function mostUsed(values: ReadonlyMap<string, number>): string | null {
  let name: string | null = null
  let count = -1
  for (const [key, value] of values) {
    if (name === null || value > count || (value === count && key.localeCompare(name) < 0)) {
      name = key
      count = value
    }
  }
  return name
}

/** Longest consecutive run across canonical local date keys. */
function longestStreak(active: ReadonlySet<string>): number {
  const days = [...active].map(dayNumber).sort((left, right) => left - right)
  let longest = 0
  let current = 0
  let previous: number | undefined
  for (const day of days) {
    current = previous !== undefined && day === previous + 1 ? current + 1 : 1
    longest = Math.max(longest, current)
    previous = day
  }
  return longest
}

/** Current consecutive run ending today, or yesterday when today is quiet. */
function currentStreak(active: ReadonlySet<string>, today: string, todayNumber: number): number {
  let cursor = active.has(today) ? todayNumber : todayNumber - 1
  let count = 0
  while (active.has(grid?.dates[cursor - grid.start] ?? dateFromDayNumber(cursor))) {
    count += 1
    cursor -= 1
  }
  return count
}

/** Stable logarithmic level that preserves equal-value equality. */
function intensity(value: number, maximum: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || maximum <= 0) return 0
  const level = Math.ceil(4 * Math.log1p(value) / Math.log1p(maximum))
  return Math.max(1, Math.min(4, level)) as 1 | 2 | 3 | 4
}

/**
 * Aggregate all durable session rows into one bounded Settings snapshot.
 * @param rows - Privacy-minimal rows derived from durable sessions.
 * @param options - Time-zone, clock, and omission facts for this immutable cut.
 * @returns One bounded all-history usage snapshot for the Settings UI.
 */
export function aggregateUsageRows(
  rows: readonly SessionUsageRow[],
  options: AggregateUsageOptions,
): UsageInsightsSnapshot {
  const today = sessionCalendar(options.timeZone)(options.now).date
  const days = new Map<string, DayTotals>()
  const hourlyTokens = Array<number>(24).fill(0)
  const models = new Map<string, number>()
  const efforts = new Map<string, number>()
  const skills = new Map<string, number>()
  const tools = new Map<string, number>()
  let uncachedInput = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let validUsageSamples = 0
  let incompleteUsageSamples = 0
  let completedTurnCount = 0
  let longestSessionMs = 0

  for (const row of rows) {
    uncachedInput += row.tokens.uncachedInput
    output += row.tokens.output
    cacheRead += row.tokens.cacheRead
    cacheWrite += row.tokens.cacheWrite
    validUsageSamples += row.validUsageSamples
    incompleteUsageSamples += row.incompleteUsageSamples
    completedTurnCount += row.completedTurnCount
    longestSessionMs = Math.max(longestSessionMs, row.completedTurnDurationMs)
    mergeCounts(models, row.models)
    mergeCounts(efforts, row.reasoningEfforts)
    mergeCounts(skills, row.skills)
    mergeCounts(tools, row.tools)
    for (const hour of row.hourly) {
      if (hour.date === today) hourlyTokens[hour.hour]! += hour.tokens
    }
    for (const day of row.daily) {
      const total = days.get(day.date) ?? { humanMessages: 0, tokens: 0, toolCalls: 0 }
      total.humanMessages += day.humanMessages
      total.tokens += day.tokens
      total.toolCalls += day.toolCalls
      days.set(day.date, total)
    }
  }

  return usageSnapshot({
    tokens: { uncachedInput, output, cacheRead, cacheWrite },
    validUsageSamples, incompleteUsageSamples, completedTurnCount, longestSessionMs,
    days, hourlyTokens, models, reasoningEfforts: efforts, skills, tools,
  }, rows.length, today, options)
}

// Reuse only the 53 week grid labels. All values are rebuilt from this cut.
let grid: { start: number; dates: string[] } | undefined

/** Keep date arithmetic, display levels and locale-sensitive tie breaks shared. */
export function usageSnapshot(
  totals: UsageTotals,
  sessionCount: number,
  today: string,
  options: AggregateUsageOptions,
): UsageInsightsSnapshot {
  const { days, models, reasoningEfforts, skills, tools, validUsageSamples } = totals
  const { uncachedInput, output, cacheRead, cacheWrite } = totals.tokens
  const humanDays = new Set<string>()
  let peakDailyTokens = 0
  for (const [date, day] of days) {
    if (day.humanMessages > 0) humanDays.add(date)
    peakDailyTokens = Math.max(peakDailyTokens, day.tokens)
  }
  const totalTokens = validUsageSamples === 0
    ? null
    : uncachedInput + output + cacheRead + cacheWrite
  const promptTokens = uncachedInput + cacheRead + cacheWrite
  const cacheHitRate = validUsageSamples === 0 || promptTokens === 0 ? null : cacheRead / promptTokens

  const todayNumber = dayNumber(today)
  const sundayOffset = new Date(todayNumber * 86_400_000).getUTCDay()
  const start = todayNumber - sundayOffset - 52 * 7
  if (grid?.start !== start) {
    grid = { start, dates: Array.from({ length: 371 }, (_, i) => dateFromDayNumber(start + i)) }
  }
  const weight = (day: DayTotals) => Math.max(day.tokens, day.humanMessages + day.toolCalls > 0 ? 1 : 0)
  let maximum = 0
  const empty = { humanMessages: 0, tokens: 0, toolCalls: 0 }
  const activity: UsageActivityDay[] = grid.dates.map(date => {
    const day = days.get(date) ?? empty
    maximum = Math.max(maximum, weight(day))
    return { date, ...day, level: 0 }
  })
  for (const day of activity) day.level = intensity(weight(day), maximum)

  const features: UsageFeature[] = [
    ...[...skills].map(([name, count]) => ({ kind: 'skill' as const, name, count })),
    ...[...tools].map(([name, count]) => ({ kind: 'tool' as const, name, count })),
  ].sort((left, right) =>
    right.count - left.count
    || left.kind.localeCompare(right.kind)
    || left.name.localeCompare(right.name))
    .slice(0, 5)

  return {
    generatedAt: options.now,
    timeZone: options.timeZone,
    sessionCount,
    omittedSessions: options.omittedSessions ?? 0,
    incompleteUsageSamples: totals.incompleteUsageSamples,
    summary: {
      totalTokens,
      peakDailyTokens: validUsageSamples === 0 ? null : peakDailyTokens,
      longestSessionMs: totals.completedTurnCount === 0 ? null : totals.longestSessionMs,
      currentStreakDays: currentStreak(humanDays, today, todayNumber),
      longestStreakDays: longestStreak(humanDays),
    },
    insights: {
      cacheHitRate,
      mostUsedModel: mostUsed(models),
      mostUsedReasoningEffort: mostUsed(reasoningEfforts),
      uniqueSkills: skills.size,
      totalToolCalls: [...tools.values()].reduce((sum, count) => sum + count, 0),
      chatDays: humanDays.size,
    },
    activity,
    hourly: { date: today, tokens: totals.hourlyTokens },
    features,
  }
}
