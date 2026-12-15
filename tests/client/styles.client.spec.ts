import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const styles = readFileSync(
  fileURLToPath(new URL('../../src/client/UsageInsightsSection.module.css', import.meta.url)),
  'utf8',
)

describe('usage heatmap styles', () => {
  it('uses a structural skeleton with a reduced-motion fallback', () => {
    expect(styles).toMatch(/\.summary\s*\{[^}]*grid-template-columns:\s*repeat\(5,/s)
    expect(styles).toMatch(/\.skeletonBlock,\s*\.skeletonParticles i\s*\{[^}]*animation:\s*skeleton-pulse/s)
    expect(styles).toMatch(/prefers-reduced-motion:\s*reduce/s)
  })

  it('gives the dashboard a settings-native vertical rhythm', () => {
    expect(styles).not.toMatch(/gradient\(|backdrop-filter|box-shadow|scrollbar|overflow(?:-[xy])?:\s*(auto|scroll)/i)
    expect(styles).toMatch(/\.pageHeader\s*\{[^}]*margin-bottom:\s*var\(--sp-16\)/)
    expect(styles).toMatch(/\.pageTitle\s*\{[^}]*font-size:\s*20px;[^}]*line-height:\s*32px;[^}]*font-weight:\s*600/)
    expect(styles).toMatch(/\.activityTitle h3\s*\{[^}]*font-size:\s*14px;[^}]*line-height:\s*24px;[^}]*font-weight:\s*600/)
    expect(styles).toMatch(/\.activityHeader\s*\{[^}]*margin-top:\s*var\(--sp-24\)/)
    expect(styles).toMatch(/\.chartPanel\s*\{[^}]*margin-top:\s*var\(--sp-12\)/)
    expect(styles).toMatch(/\.detailsGrid\s*\{[^}]*margin-top:\s*var\(--sp-24\)/)
    expect(styles).toMatch(/\.metric dd\s*\{[^}]*font-size:\s*20px;[^}]*line-height:\s*28px;[^}]*white-space:\s*nowrap/)
    expect(styles).toContain('max(0px, calc(var(--r-seg) - var(--sp-4)))')
  })

  it('opts pills, the moving tab thumb and swatches out of the host superellipse', () => {
    const round = styles.replace(/\/\*[\s\S]*?\*\//g, '').split('}')
      .filter(rule => rule.includes('corner-shape: round'))
      .flatMap(rule => rule.split('{')[0]!.split(',').map(s => s.trim()))
    for (const selector of ['.paletteTrigger', '.paletteTray', '.paletteTray button', '.dot', '.tabs', '.tabs::before', '.tabs button']) {
      expect(round).toContain(selector)
    }
  })

  it('keeps the original 53 by 7 geometry with theme-aware idle particles', () => {
    expect(styles).toMatch(/\.heatmap\s*\{[^}]*grid-template-rows:\s*repeat\(7,/s)
    expect(styles).toMatch(/\.heatmap\s*\{[^}]*grid-auto-flow:\s*column/s)
    expect(styles).toMatch(/\.heatmap\s*\{[^}]*gap:\s*var\(--sp-4\)/s)
    expect(styles).toMatch(/\.day,\s*\.skeletonParticles i\s*\{[^}]*aspect-ratio:\s*1/s)
    expect(styles).toMatch(/\.heatmapWeek\s*\{[^}]*display:\s*contents/s)
    expect(styles).toMatch(/\.day,\s*\.skeletonParticles i\s*\{[^}]*background:\s*var\(--empty\)/s)
    expect(styles).not.toMatch(/\.weekly\s*\{/)
    expect(styles).not.toMatch(/\.cumulative\s*\{/)
    expect(styles).toMatch(/\.heatmapStage\s*\{[^}]*position:\s*relative/s)
    expect(styles).toMatch(/\.tooltip\s*\{[^}]*position:\s*absolute/s)
    expect(styles).toMatch(/\.tooltip\s*\{[^}]*border-radius:\s*8px/s)
  })

  it('increases the contribution of the chosen color at every usage level in both themes', () => {
    const levels = [...styles.matchAll(/\.day\[data-level='([1-5])'\], [^{]+\{ background: ([^;]+);/g)]
    expect(levels.map(match => Number(match[1]))).toEqual([1, 2, 3, 4, 5])
    expect(levels.every(match => match[2]!.includes('var(--usage-particle-color)'))).toBe(true)
    expect(levels.map(match => Number(match[2]!.match(/(\d+)%/)?.[1] ?? 100))).toEqual([20, 44, 58, 72, 100])
  })
})
