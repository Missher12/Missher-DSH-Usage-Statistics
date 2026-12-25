/** Host-side adapter for the bounded numeric input of the Rust/WASM reducer. */

import { readFileSync } from 'node:fs'
import { usageSnapshot, type aggregateUsageRows, type UsageTotals } from './aggregate.ts'
import { sessionCalendar } from './fold.ts'
import type { SessionUsageRow } from './types.ts'

interface UsageExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory
  usage_abi_version(): number
  usage_input_capacity(): number
  usage_input_buffer(): number
  usage_merge(length: number): void
  usage_result_buffer(): number
}

// See rust/src/lib.rs for the matching record layouts. Use Float64 throughout
// so sequential addition produces the same numbers as the TypeScript reducer.
const ROW = 0
const DAY = 1
const HOUR = 2
const NAMED_COUNT = 3
const SUMMARY_FIELDS = 8
const HOURS_PER_DAY = 24
const DAY_FIELDS = 3

/** Load once per service. A fresh instance scopes its buffers to each snapshot. */
export function loadRustUsageAggregator(): typeof aggregateUsageRows {
  const bytes = readFileSync(new URL('../lib/usage-aggregate.wasm', import.meta.url))
  const module = new WebAssembly.Module(new Uint8Array(bytes))
  return (rows, options) => {
    const today = sessionCalendar(options.timeZone)(options.now).date
    const wasm = new WebAssembly.Instance(module).exports as UsageExports
    if (wasm.usage_abi_version() !== 1) throw new Error('unsupported usage aggregation ABI')
    return usageSnapshot(mergeRows(wasm, rows, today), rows.length, today, options)
  }
}

function mergeRows(wasm: UsageExports, rows: readonly SessionUsageRow[], today: string): UsageTotals {
  const inputCapacity = wasm.usage_input_capacity()
  const inputAddress = wasm.usage_input_buffer()
  let input = new Float64Array(wasm.memory.buffer, inputAddress, inputCapacity)
  let offset = 0
  const dates = new Map<string, number>()
  const models = new Map<string, number>()
  const efforts = new Map<string, number>()
  const skills = new Map<string, number>()
  const tools = new Map<string, number>()
  let nameCount = 0

  function reserve(size: number): void {
    if (offset + size <= inputCapacity) return
    wasm.usage_merge(offset)
    offset = 0
    // Rust can grow linear memory when it encounters new days or names.
    if (input.buffer !== wasm.memory.buffer) {
      input = new Float64Array(wasm.memory.buffer, inputAddress, inputCapacity)
    }
  }

  function addNames(ids: Map<string, number>, values: Record<string, number>): void {
    for (const name in values) {
      if (!Object.hasOwn(values, name)) continue
      let id = ids.get(name)
      if (id === undefined) {
        id = nameCount++
        ids.set(name, id)
      }
      reserve(3)
      input[offset++] = NAMED_COUNT
      input[offset++] = id
      input[offset++] = values[name]!
    }
  }

  for (const row of rows) {
    reserve(1 + SUMMARY_FIELDS)
    input[offset++] = ROW
    input[offset++] = row.tokens.uncachedInput
    input[offset++] = row.tokens.output
    input[offset++] = row.tokens.cacheRead
    input[offset++] = row.tokens.cacheWrite
    input[offset++] = row.validUsageSamples
    input[offset++] = row.incompleteUsageSamples
    input[offset++] = row.completedTurnCount
    input[offset++] = row.completedTurnDurationMs

    for (const day of row.daily) {
      let id = dates.get(day.date)
      if (id === undefined) {
        id = dates.size
        dates.set(day.date, id)
      }
      reserve(1 + 1 + DAY_FIELDS)
      input[offset++] = DAY
      input[offset++] = id
      input[offset++] = day.humanMessages
      input[offset++] = day.tokens
      input[offset++] = day.toolCalls
    }
    for (const hour of row.hourly) {
      if (hour.date !== today) continue
      reserve(3)
      input[offset++] = HOUR
      input[offset++] = hour.hour
      input[offset++] = hour.tokens
    }

    addNames(models, row.models)
    addNames(efforts, row.reasoningEfforts)
    addNames(skills, row.skills)
    addNames(tools, row.tools)
  }
  if (offset > 0) wasm.usage_merge(offset)

  const daysStart = SUMMARY_FIELDS + HOURS_PER_DAY
  const namesStart = daysStart + dates.size * DAY_FIELDS
  const resultAddress = wasm.usage_result_buffer()
  const result = new Float64Array(wasm.memory.buffer, resultAddress, namesStart + nameCount)
  // IDs are no longer needed. Preserve Map insertion order for stable locale ties.
  for (const ids of [models, efforts, skills, tools]) {
    for (const [name, id] of ids) ids.set(name, result[namesStart + id]!)
  }
  return {
    tokens: { uncachedInput: result[0]!, output: result[1]!, cacheRead: result[2]!, cacheWrite: result[3]! },
    validUsageSamples: result[4]!,
    incompleteUsageSamples: result[5]!,
    completedTurnCount: result[6]!,
    longestSessionMs: result[7]!,
    hourlyTokens: Array.from(result.subarray(SUMMARY_FIELDS, daysStart)),
    days: new Map(Array.from(dates, ([date, id]) => {
      const start = daysStart + id * DAY_FIELDS
      return [date, { humanMessages: result[start]!, tokens: result[start + 1]!, toolCalls: result[start + 2]! }]
    })),
    models, reasoningEfforts: efforts, skills, tools,
  }
}
