import { useEffect } from 'react'
import type { GlassTuning } from './glass-tuning'

type PanelProps = {
  tuning: GlassTuning
  onChange: (patch: Partial<GlassTuning>) => void
  onReset: () => void
  onClose: () => void
}

export function TuningPanel({ tuning, onChange, onReset, onClose }: PanelProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <aside className="tune-panel" aria-label="玻璃效果调试">
      <header className="tune-head">
        <strong>玻璃效果</strong>
        <button type="button" className="tune-close" aria-label="关闭调试" onClick={onClose}>
          ×
        </button>
      </header>

      <Row label="折射强度" value={tuning.bend} min={0} max={4} step={0.1} digits={1} onChange={bend => onChange({ bend })} />
      <Row label="色散" value={tuning.dispersion} min={0} max={1.5} step={0.05} digits={2} onChange={dispersion => onChange({ dispersion })} />
      <Row label="边缘高光" value={tuning.rimShine} min={0} max={1} step={0.05} digits={2} onChange={rimShine => onChange({ rimShine })} />
      <Row label="磨砂" value={tuning.blur} min={0} max={30} step={1} digits={0} onChange={blur => onChange({ blur })} />
      <Row label="玻璃填充" value={tuning.fill} min={0} max={1} step={0.05} digits={2} onChange={fill => onChange({ fill })} />
      <Row label="玻璃饱和" value={tuning.saturate} min={0} max={3} step={0.05} digits={2} onChange={saturate => onChange({ saturate })} />
      <Row label="玻璃亮度" value={tuning.gain} min={0.6} max={1.6} step={0.02} digits={2} onChange={gain => onChange({ gain })} />
      <Row label="边缘线" value={tuning.edge} min={0} max={0.4} step={0.02} digits={2} onChange={edge => onChange({ edge })} />
      <Row label="桌面饱和度" value={tuning.deskSaturate} min={0} max={2} step={0.05} digits={2} onChange={deskSaturate => onChange({ deskSaturate })} />
      <Row label="桌面色相" value={tuning.hue} min={-180} max={180} step={1} digits={0} onChange={hue => onChange({ hue })} />
      <Row label="桌面亮度" value={tuning.brightness} min={0.7} max={1.3} step={0.02} digits={2} onChange={brightness => onChange({ brightness })} />

      <button type="button" className="tune-reset" onClick={onReset}>
        恢复默认
      </button>
    </aside>
  )
}

type RowProps = {
  label: string
  value: number
  min: number
  max: number
  step: number
  digits: number
  onChange: (value: number) => void
}

function Row({ label, value, min, max, step, digits, onChange }: RowProps) {
  return (
    <label className="tune-row">
      <span className="tune-label">
        {label}
        <em>{value.toFixed(digits)}</em>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={event => onChange(Number(event.target.value))}
      />
    </label>
  )
}
