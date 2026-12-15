import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { UsageInsightsSectionProps } from './UsageInsightsSection.tsx'
import { setParticleColor } from './particle-color.ts'
import css from './UsageInsightsSection.module.css'

const presets = [
  { color: '', label: 'themeColor' },
  { color: '#8b6ccf', label: 'violetColor' },
  { color: '#447fcb', label: 'blueColor' },
  { color: '#369f97', label: 'tealColor' },
  { color: '#c69749', label: 'amberColor' },
  { color: '#ca758f', label: 'roseColor' },
] as const

/** The presets are stored preference values shared with previous versions. */
export function ParticleColorPicker({ color, t }: { color: string; t: UsageInsightsSectionProps['t'] }) {
  const [open, setOpen] = useState(false)
  const wrapper = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const restoreFocus = useRef(false)
  const tray = useId()
  const custom = !presets.some(item => item.color === color)

  function close(restore = true) {
    restoreFocus.current = restore
    setOpen(false)
  }

  useLayoutEffect(() => {
    if (!open) {
      if (restoreFocus.current) trigger.current?.focus({ preventScroll: true })
      restoreFocus.current = false
      return
    }
    wrapper.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus({ preventScroll: true })
    const outside = (event: Event) => {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) close(false)
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('click', outside, true)
    document.addEventListener('focusin', outside, true)
    window.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('click', outside, true)
      document.removeEventListener('focusin', outside, true)
      window.removeEventListener('keydown', escape, true)
    }
  }, [open])

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=radio]'))
    const current = options.indexOf(event.target as HTMLButtonElement)
    if (current < 0) return
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : ['ArrowRight', 'ArrowDown'].includes(event.key) ? (current + 1) % options.length
        : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? (current + options.length - 1) % options.length : undefined
    if (next === undefined) return
    event.preventDefault()
    options.forEach((option, i) => { option.tabIndex = i === next ? 0 : -1 })
    options[next]?.focus()
  }

  return (
    <div className={css.paletteControl} ref={wrapper}>
      <button ref={trigger} type="button" className={css.paletteTrigger} aria-label={t('particleColor')}
        hidden={open} aria-expanded={open} aria-controls={tray} onClick={() => setOpen(true)}>
        <span className={css.paletteBars} aria-hidden="true"><i /><i /><i /></span>
        <span>{t('colorMenu')}</span>
      </button>
      {open && (
        <div id={tray} role="radiogroup" className={css.paletteTray} aria-label={t('particleColor')} onKeyDown={navigate}>
          {presets.map(preset => (
            <button key={preset.label} type="button" role="radio" aria-label={t(preset.label)} title={t(preset.label)}
              aria-checked={color === preset.color} tabIndex={color === preset.color ? 0 : -1}
              onClick={() => { setParticleColor(preset.color); close() }}>
              <i className={css.dot} style={{ backgroundColor: preset.color || 'var(--dsw-alias-state-business-primary)' }} />
            </button>
          ))}
          <span aria-hidden="true" className={css.paletteSeparator} />
          <button type="button" role="radio" aria-label={t('customColor')} title={t('customColor')}
            aria-checked={custom} tabIndex={custom ? 0 : -1} onClick={() => input.current?.click()}>
            {custom ? <i className={css.dot} style={{ backgroundColor: color }} /> :
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>}
          </button>
          <button type="button" aria-label={t('closePalette')} title={t('closePalette')} onClick={() => close()}>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
          </button>
        </div>
      )}
      <input ref={input} type="color" className={css.nativeColorInput} tabIndex={-1} aria-label={t('customColor')}
        aria-hidden="true" value={color || '#4d6bfe'}
        onChange={event => { setParticleColor(event.currentTarget.value); close() }} />
    </div>
  )
}
