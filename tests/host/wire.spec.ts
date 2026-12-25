import {describe, expect, it} from 'vitest'
import {validateTypertManifest} from '@deepseek-ai/dsh-typert-loader'
import {TYPERT} from '../../src/typert.ts'
import {TYPERT_REMOTE} from '../../src/wire.ts'
import {aggregateUsageRows} from '../../src/aggregate.ts'

describe('independent statistics Remote', () => {
  it('is accepted by the actual Host loader and shares the Client invocation', () => {
    const parsed = validateTypertManifest('@missher/dsh-usage-statistics', TYPERT)
    expect(parsed.invocations).toEqual(TYPERT_REMOTE.descriptors)
    expect(parsed.invocations?.[0]?.namespace).toBe('usageStatistics')
  })

  it('carries the full empty-state result and strips unrelated data from the wire', () => {
    const snapshot = aggregateUsageRows([], {now: Date.now(), timeZone: 'UTC', omittedSessions: 0})
    const codec = TYPERT_REMOTE.descriptors[0].result.create()
    expect(codec.parse({...snapshot, messageBody: 'not part of a statistics response'})).toEqual(snapshot)
    expect(() => codec.parse({...snapshot, activity: 'invalid'})).toThrow()
  })
})

it('rejects invalid dates, broken hour vectors and non-finite counts on the wire', () => {
  const snapshot = aggregateUsageRows([], { now: Date.now(), timeZone: 'UTC' })
  const codec = TYPERT_REMOTE.descriptors[0].result.create()
  for (const hourly of [
    { ...snapshot.hourly, date: 'incorrect' },
    { ...snapshot.hourly, tokens: Array(23).fill(0) },
    { ...snapshot.hourly, tokens: Array(25).fill(0) },
    { ...snapshot.hourly, tokens: Array(24).fill(-1) },
    { ...snapshot.hourly, tokens: Array(24).fill(Infinity) },
  ]) expect(() => codec.parse({ ...snapshot, hourly })).toThrow()
})
