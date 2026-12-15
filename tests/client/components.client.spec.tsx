// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { UsageInsightsSnapshot } from '../../src/types.ts'
import { UsageInsightsSection } from '../../src/client/UsageInsightsSection.tsx'
import type { UsageInsightsSectionInjected, UsageInsightsSectionProps } from '../../src/client/UsageInsightsSection.tsx'
import { en, zh, type UsageInsightsLocaleKey } from '../../src/client/locales.ts'
import { setParticleColor } from '../../src/client/particle-color.ts'
import { readUsageSnapshot, resetUsageSnapshotForTest, writeUsageSnapshot } from '../../src/client/snapshot-cache.ts'

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  resetUsageSnapshotForTest()
  setParticleColor('')
})

const metricValue = (value: string) => (_: string, element: Element | null) =>
  element?.tagName === 'DD' && element.textContent === value

const t = ((key: UsageInsightsLocaleKey): string => en[key]) as UsageInsightsSectionProps['t']
const activity: UsageInsightsSnapshot['activity'] = Array.from({ length: 371 }, (_, index) => ({
  date: new Date(Date.UTC(2025, 7, 17 + index)).toISOString().slice(0, 10),
  humanMessages: index === 365 ? 1 : 0,
  tokens: index === 365 ? 1_000 : 0,
  toolCalls: 0,
  level: index === 365 ? 4 : 0,
}))
const SNAPSHOT: UsageInsightsSnapshot = {
  generatedAt: Date.parse('2026-08-18T00:00:00.000Z'),
  timeZone: 'Asia/Shanghai',
  sessionCount: 8,
  omittedSessions: 0,
  incompleteUsageSamples: 2,
  summary: {
    totalTokens: 96_500,
    peakDailyTokens: 15_700,
    longestSessionMs: 6 * 3_600_000 + 22 * 60_000,
    currentStreakDays: 22,
    longestStreakDays: 22,
  },
  insights: {
    cacheHitRate: 0.58,
    mostUsedModel: 'deepseek/deepseek-v4-flash',
    mostUsedReasoningEffort: 'max',
    uniqueSkills: 51,
    totalToolCalls: 959,
    chatDays: 373,
  },
  activity,
  hourly: { date: '2026-08-18', tokens: Array.from({ length: 24 }, (_, hour) => hour === 7 ? 12_345 : 0) },
  features: [
    { kind: 'skill', name: 'preview', count: 110 },
    { kind: 'tool', name: 'bash', count: 86 },
  ],
}

function props(
  load: UsageInsightsSectionInjected['load'],
  locale = 'en',
  translate: UsageInsightsSectionProps['t'] = t,
): UsageInsightsSectionProps {
  return { t: translate, locale, load } as UsageInsightsSectionProps
}

describe('UsageInsightsSection', () => {
  it('remembers a custom particle colour while keeping the same data and seven-row grid', async () => {
    const load = vi.fn().mockResolvedValue(SNAPSHOT)
    const first = render(<UsageInsightsSection {...props(load)} />)
    await screen.findByRole('button', { name: en.particleColor })
    const picker = screen.getByLabelText(en.customColor)
    const before = [...document.querySelectorAll('[data-level]')].map(cell => cell.getAttribute('data-level'))
    fireEvent.change(picker, { target: { value: '#1b9d80' } })
    expect(screen.getByRole('tabpanel').style.getPropertyValue('--usage-particle-color')).toBe('#1b9d80')
    expect([...document.querySelectorAll('[data-level]')].map(cell => cell.getAttribute('data-level'))).toEqual(before)
    expect(load).toHaveBeenCalledTimes(1)
    first.unmount()
    render(<UsageInsightsSection {...props(load)} />)
    expect((await screen.findByLabelText(en.customColor) as HTMLInputElement).value).toBe('#1b9d80')
    fireEvent.click(screen.getByRole('button', { name: en.particleColor }))
    fireEvent.click(screen.getByRole('radio', { name: en.themeColor }))
    expect(screen.getByRole('tabpanel').style.getPropertyValue('--usage-particle-color')).toContain('--dsw-alias-state-business-primary')
  })

  it('keeps the native page title visible across loading and ready states', async () => {
    const deferred = Promise.withResolvers<UsageInsightsSnapshot>()
    render(<UsageInsightsSection {...props(() => deferred.promise)} />)

    expect(screen.getByRole('heading', { name: en.section, level: 2 })).toBeTruthy()

    await act(async () => { deferred.resolve(SNAPSHOT); await deferred.promise })
    expect(screen.getByRole('heading', { name: en.section, level: 2 })).toBeTruthy()
  })

  it('ends a never-settling first-load skeleton and allows a successful retry', async () => {
    vi.useFakeTimers()
    const never = new Promise<UsageInsightsSnapshot>(() => {})
    const load = vi.fn<UsageInsightsSectionInjected['load']>()
      .mockReturnValueOnce(never)
      .mockResolvedValueOnce(SNAPSHOT)
    render(<UsageInsightsSection {...props(load)} />)

    expect(document.querySelector('[data-usage-skeleton]')).not.toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByRole('alert').textContent).toBe(en.error)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.retry }))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByText(metricValue('96.5K'))).toBeTruthy()
    expect(screen.getByText(en.partial.replace('{sessions}', '0').replace('{samples}', '2'))).toBeTruthy()
  })

  it('accepts the original response when it settles after the first-load timeout', async () => {
    vi.useFakeTimers()
    const deferred = Promise.withResolvers<UsageInsightsSnapshot>()
    render(<UsageInsightsSection {...props(() => deferred.promise)} />)

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByRole('alert').textContent).toBe(en.error)

    await act(async () => { deferred.resolve(SNAPSHOT); await deferred.promise })
    expect(screen.getByText(metricValue('96.5K'))).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('renders the five KPIs, partial notice, charts, insights, and ranked features', async () => {
    const deferred = Promise.withResolvers<UsageInsightsSnapshot>()
    const view = render(<UsageInsightsSection {...props(() => deferred.promise)} />)
    const skeleton = view.container.querySelector('[data-usage-skeleton]')
    expect(skeleton).not.toBeNull()
    expect(skeleton?.querySelectorAll('[data-usage-skeleton-metric]')).toHaveLength(5)
    expect(skeleton?.querySelectorAll('[data-usage-skeleton-tab]')).toHaveLength(3)
    expect(skeleton?.querySelectorAll('[data-usage-skeleton-day]')).toHaveLength(371)
    expect(skeleton?.querySelectorAll('[data-usage-skeleton-month]')).toHaveLength(12)
    expect(skeleton?.querySelectorAll('[data-usage-skeleton-detail]')).toHaveLength(2)
    expect(screen.queryByText(en.loading)).toBeNull()

    await act(async () => { deferred.resolve(SNAPSHOT) })

    const values = Array.from(view.container.querySelectorAll('dl:first-of-type > div > dd')).slice(0, 5)
    expect(values.map(cell => cell.textContent)).toEqual(['96.5K', '15.7K', '6h 22m', '22d', '22d'])
    expect(values.map(cell => cell.querySelector('em')?.textContent)).toEqual(['K', 'K', 'h', 'd', 'd'])
    expect(screen.getByRole('status').textContent).toContain('2 token records')
    expect(view.container.querySelectorAll('[data-activity-day]')).toHaveLength(371)
    expect(screen.getByText('58%')).toBeTruthy()
    expect(screen.getByText('deepseek/deepseek-v4-flash')).toBeTruthy()
    expect(screen.getByText('preview')).toBeTruthy()
    expect(screen.getByText(en.skillBadge)).toBeTruthy()
    expect(screen.getByText(en.toolBadge)).toBeTruthy()
  })

  it('reuses the last process-memory snapshot while a background refresh settles', async () => {
    const first = render(<UsageInsightsSection {...props(async () => SNAPSHOT)} />)
    await screen.findByText(metricValue('96.5K'))
    first.unmount()

    const refresh = Promise.withResolvers<UsageInsightsSnapshot>()
    const load = vi.fn(() => refresh.promise)
    const second = render(<UsageInsightsSection {...props(load)} />)
    expect(screen.getByText(metricValue('96.5K'))).toBeTruthy()
    expect(second.container.querySelector('section')?.getAttribute('aria-busy')).toBe('true')
    expect(second.container.querySelector('[data-usage-skeleton]')).toBeNull()

    await act(async () => { refresh.reject(new Error('private refresh detail')) })

    expect(screen.getByText(metricValue('96.5K'))).toBeTruthy()
    expect(second.container.querySelector('[data-usage-refresh-stale]')?.textContent).toContain(en.refreshFailed)
    expect(screen.queryByText('private refresh detail')).toBeNull()

    load.mockResolvedValueOnce({
      ...SNAPSHOT,
      summary: { ...SNAPSHOT.summary, totalTokens: 100_000 },
    })
    fireEvent.click(screen.getByRole('button', { name: en.retry }))
    expect(await screen.findByText(metricValue('100K'))).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('switches chart views with click and keyboard navigation', async () => {
    const view = render(<UsageInsightsSection {...props(async () => SNAPSHOT)} />)
    const daily = await screen.findByRole('tab', { name: en.daily })
    const weekly = screen.getByRole('tab', { name: en.weekly })
    const cumulative = screen.getByRole('tab', { name: en.cumulative })
    expect(daily.getAttribute('aria-selected')).toBe('true')

    fireEvent.click(weekly)
    expect(weekly.getAttribute('aria-selected')).toBe('true')
    const weeklyParticles = view.container.querySelectorAll('[data-particle-mode="weekly"]')
    expect(weeklyParticles).toHaveLength(371)
    expect(weeklyParticles[365]?.getAttribute('data-display-tokens')).toBe('1000')

    fireEvent.keyDown(weekly, { key: 'ArrowRight' })
    expect(cumulative.getAttribute('aria-selected')).toBe('true')
    const cumulativeParticles = view.container.querySelectorAll('[data-particle-mode="cumulative"]')
    expect(cumulativeParticles).toHaveLength(371)
    expect(cumulativeParticles[365]?.getAttribute('data-display-tokens')).toBe('96500')
    expect(view.container.querySelector('[data-cumulative-chart]')).toBeNull()

    fireEvent.keyDown(cumulative, { key: 'Home' })
    expect(daily.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(daily, { key: 'ArrowLeft' })
    expect(cumulative.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(cumulative, { key: 'End' })
    expect(cumulative.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(cumulative, { key: 'Space' })
    expect(cumulative.getAttribute('aria-selected')).toBe('true')
  })

  it('shows scope-specific Chinese copy in the visible particle tooltip', async () => {
    const translate = ((key: UsageInsightsLocaleKey): string => zh[key]) as UsageInsightsSectionProps['t']
    const tooltipSnapshot = { ...SNAPSHOT, summary: { ...SNAPSHOT.summary, totalTokens: 1_000 } }
    const view = render(<UsageInsightsSection {...props(async () => tooltipSnapshot, 'zh-CN', translate)} />)
    await screen.findByRole('tab', { name: zh.daily })
    const particle = (): Element => {
      const found = view.container.querySelector('[data-activity-day="2026-08-17"]')
      if (found === null) throw new Error('missing 2026-08-17 particle')
      return found
    }

    fireEvent.mouseEnter(particle())
    expect(screen.getByRole('tooltip').textContent).toBe('8月17日 使用了 1000 个 Token')

    fireEvent.click(screen.getByRole('tab', { name: zh.weekly }))
    fireEvent.mouseEnter(particle())
    expect(screen.getByRole('tooltip').textContent).toBe('2026年8月16日 当周使用了 1000 个 Token')

    fireEvent.click(screen.getByRole('tab', { name: zh.cumulative }))
    fireEvent.mouseEnter(particle())
    expect(screen.getByRole('tooltip').textContent).toBe('截至 2026年8月16日 当周累计使用 1000 个 Token')
  })

  it('positions particle tooltips at each edge and clears them on exit', async () => {
    const view = render(<UsageInsightsSection {...props(async () => SNAPSHOT)} />)
    await screen.findByRole('tab', { name: en.daily })
    const particles = view.container.querySelectorAll('[data-activity-day]')

    fireEvent.mouseEnter(particles[0] as Element)
    expect(screen.getByRole('tooltip').getAttribute('data-edge')).toBe('left')
    fireEvent.mouseEnter(particles[180] as Element)
    expect(screen.getByRole('tooltip').getAttribute('data-edge')).toBe('middle')
    fireEvent.mouseEnter(particles[370] as Element)
    expect(screen.getByRole('tooltip').getAttribute('data-edge')).toBe('right')

    const stage = screen.getByRole('img').firstElementChild
    if (stage === null) throw new Error('missing heatmap stage')
    fireEvent.mouseLeave(stage)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('shows unavailable values honestly and retries a generic failure', async () => {
    const empty: UsageInsightsSnapshot = {
      ...SNAPSHOT,
      sessionCount: 0,
      omittedSessions: 0,
      incompleteUsageSamples: 0,
      summary: {
        totalTokens: null,
        peakDailyTokens: null,
        longestSessionMs: null,
        currentStreakDays: 0,
        longestStreakDays: 0,
      },
      insights: {
        cacheHitRate: null,
        mostUsedModel: null,
        mostUsedReasoningEffort: null,
        uniqueSkills: 0,
        totalToolCalls: 0,
        chatDays: 0,
      },
      features: [],
    }
    const load = vi.fn<UsageInsightsSectionInjected['load']>()
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockResolvedValueOnce(empty)
    render(<UsageInsightsSection {...props(load)} />)

    expect((await screen.findByRole('alert')).textContent).toBe(en.error)
    expect(screen.queryByText('private transport detail')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: en.retry }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    expect(await screen.findByText(en.empty)).toBeTruthy()
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3)
  })

  it('does not update state after either pending load outcome is unmounted', async () => {
    const resolved = Promise.withResolvers<UsageInsightsSnapshot>()
    const firstLoad = vi.fn(() => resolved.promise)
    const first = render(<UsageInsightsSection {...props(firstLoad)} />)
    await waitFor(() => { expect(firstLoad).toHaveBeenCalledTimes(1) })
    first.unmount()
    await act(async () => { resolved.resolve(SNAPSHOT) })

    const rejected = Promise.withResolvers<UsageInsightsSnapshot>()
    const secondLoad = vi.fn(() => rejected.promise)
    const second = render(<UsageInsightsSection {...props(secondLoad)} />)
    await waitFor(() => { expect(secondLoad).toHaveBeenCalledTimes(1) })
    second.unmount()
    await act(async () => { rejected.reject(new Error('late failure')) })
  })

  it('shows a partial notice for either omission source independently', async () => {
    const omittedOnly = {
      ...SNAPSHOT,
      omittedSessions: 1,
      incompleteUsageSamples: 0,
    }
    const first = render(<UsageInsightsSection {...props(async () => omittedOnly)} />)
    expect(await screen.findByRole('status')).toBeTruthy()
    first.unmount()

    const incompleteOnly = {
      ...SNAPSHOT,
      omittedSessions: 0,
    }
    const load = vi.fn(async () => incompleteOnly)
    render(<UsageInsightsSection {...props(load)} />)
    expect(await screen.findByRole('status')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('automatically completes a partial first load with a fresh wait for the next batch', async () => {
    vi.useFakeTimers()
    const first = Promise.withResolvers<UsageInsightsSnapshot>()
    const next = Promise.withResolvers<UsageInsightsSnapshot>()
    const load = vi.fn<UsageInsightsSectionInjected['load']>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(next.promise)
    const view = render(<UsageInsightsSection {...props(load)} />)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000)
      first.resolve({ ...SNAPSHOT, sessionCount: 6, omittedSessions: 2 })
    })
    expect(load).toHaveBeenCalledTimes(2)
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('true')
    expect(readUsageSnapshot()).toBeUndefined()
    expect(view.container.querySelector('button[aria-label="Refresh usage"]')?.hasAttribute('disabled')).toBe(true)

    await act(async () => { await vi.advanceTimersByTimeAsync(8_000) })
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('true')
    await act(async () => { next.resolve(SNAPSHOT) })
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('false')
    expect(readUsageSnapshot()).toEqual(SNAPSHOT)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('stops at a persistent omission without replacing the last complete cache', async () => {
    vi.useFakeTimers()
    writeUsageSnapshot(SNAPSHOT)
    const load = vi.fn(async () => ({ ...SNAPSHOT, sessionCount: 0, omittedSessions: 1, incompleteUsageSamples: 0 }))
    const view = render(<UsageInsightsSection {...props(load)} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000) })

    expect(load).toHaveBeenCalledTimes(2)
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('false')
    expect(screen.getByText(en.partial.replace('{sessions}', '1').replace('{samples}', '0'))).toBeTruthy()
    expect(screen.queryByText(en.empty)).toBeNull()
    expect(readUsageSnapshot()).toEqual(SNAPSHOT)
  })

  it('completes after four batches while omissions keep falling', async () => {
    vi.useFakeTimers()
    const load = vi.fn<UsageInsightsSectionInjected['load']>()
      .mockResolvedValueOnce({ ...SNAPSHOT, sessionCount: 5, omittedSessions: 3 })
      .mockResolvedValueOnce({ ...SNAPSHOT, sessionCount: 6, omittedSessions: 2 })
      .mockResolvedValueOnce({ ...SNAPSHOT, sessionCount: 7, omittedSessions: 1 })
      .mockResolvedValue(SNAPSHOT)
    const view = render(<UsageInsightsSection {...props(load)} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000) })

    expect(load).toHaveBeenCalledTimes(4)
    expect(view.container.querySelector('section')?.getAttribute('aria-busy')).toBe('false')
    expect(readUsageSnapshot()).toEqual(SNAPSHOT)
  })

  it('does not start another batch after a continuing visit is closed', async () => {
    const next = Promise.withResolvers<UsageInsightsSnapshot>()
    const load = vi.fn<UsageInsightsSectionInjected['load']>()
      .mockResolvedValueOnce({ ...SNAPSHOT, sessionCount: 6, omittedSessions: 2 })
      .mockReturnValueOnce(next.promise)
      .mockResolvedValue(SNAPSHOT)
    const view = render(<UsageInsightsSection {...props(load)} />)
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
    view.unmount()
    await act(async () => { next.resolve({ ...SNAPSHOT, sessionCount: 7, omittedSessions: 1 }) })

    expect(load).toHaveBeenCalledTimes(2)
    expect(readUsageSnapshot()).toBeUndefined()
  })
})


describe('hourly activity and palette', () => {
  it('shows exact hourly counts, preserves them across calendar modes and supports keyboard traversal', async () => {
    const load = vi.fn().mockResolvedValue(SNAPSHOT)
    const view = render(<UsageInsightsSection {...props(load)} />)
    const hour = await screen.findByRole('button', { name: '07:00–08:00 · 12,345 Token' })
    expect(view.container.querySelectorAll('[data-usage-hour]')).toHaveLength(24)
    expect(view.container.querySelectorAll('[data-usage-hour][tabindex="0"]')).toHaveLength(1)
    fireEvent.keyDown(hour, { key: 'ArrowRight' })
    expect(document.activeElement?.getAttribute('data-usage-hour')).toBe('8')
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(document.activeElement?.getAttribute('data-usage-hour')).toBe('23')
    fireEvent.click(screen.getByRole('tab', { name: en.cumulative }))
    expect(screen.getByRole('button', { name: '07:00–08:00 · 12,345 Token' })).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en.refresh }))
    await waitFor(() => { expect(load).toHaveBeenCalledTimes(2) })
  })
  it('selects a preset locally and labels cached previous-day hours by their actual date', async () => {
    const load = vi.fn().mockResolvedValue(SNAPSHOT)
    render(<UsageInsightsSection {...props(load)} />)
    fireEvent.click(await screen.findByRole('button', { name: en.particleColor }))
    fireEvent.click(screen.getByRole('radio', { name: en.tealColor }))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: en.particleColor }))
    expect(screen.getByRole('tabpanel').style.getPropertyValue('--usage-particle-color')).toBe('#369f97')
    expect(screen.queryByText(/^Today/)).toBeNull()
    expect(load).toHaveBeenCalledTimes(1)
  })
  it('keeps the palette inline and restores focus without changing a cancelled choice', async () => {
    const load = vi.fn().mockResolvedValue(SNAPSHOT)
    const view = render(<UsageInsightsSection {...props(load)} />)
    const trigger = await screen.findByRole('button', { name: en.particleColor })
    expect(trigger.hasAttribute('aria-haspopup')).toBe(false)
    expect(screen.queryByRole('radiogroup')).toBeNull()
    fireEvent.click(trigger)
    expect(screen.getAllByRole('radio')).toHaveLength(7)
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: en.themeColor }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(screen.getByRole('radio', { name: en.violetColor }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
    expect(screen.queryByRole('radiogroup')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: en.closePalette }))
    expect(document.activeElement).toBe(trigger)
    fireEvent.click(trigger)
    fireEvent.click(view.container)
    expect(screen.queryByRole('radiogroup')).toBeNull()
    expect(view.container.querySelector('select,details,[role=combobox],[aria-haspopup]')).toBeNull()
    expect(screen.getByRole('tabpanel').style.getPropertyValue('--usage-particle-color')).toContain('--dsw-alias-state-business-primary')
    expect(load).toHaveBeenCalledTimes(1)
  })
  it('keeps all zero-use hours readable without inventing a peak', async () => {
    render(<UsageInsightsSection {...props(async () => ({ ...SNAPSHOT, hourly: { date: SNAPSHOT.hourly.date, tokens: Array(24).fill(0) } }))} />)
    expect(await screen.findByText(en.hourlyEmpty)).toBeTruthy()
    expect(screen.getByRole('button', { name: '00:00–01:00 · 0 Token' })).toBeTruthy()
    expect(document.querySelector('[data-peak]')).toBeNull()
  })
})
