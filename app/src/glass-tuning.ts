import { useCallback, useEffect, useState } from 'react'
import type { CSSProperties } from 'react'

export type GlassTuning = {
  bend: number
  dispersion: number
  rimShine: number
  blur: number
  fill: number
  edge: number
  saturate: number
  gain: number
  hue: number
  deskSaturate: number
  brightness: number
}

const STORAGE_KEY = 'desknote:glass-tuning'

const DEFAULTS: GlassTuning = {
  bend: 2.5,
  dispersion: 0.8,
  rimShine: 0.4,
  blur: 12,
  fill: 0.42,
  edge: 0.08,
  saturate: 1.5,
  gain: 1,
  hue: 0,
  deskSaturate: 1.1,
  brightness: 1,
}

function load(): GlassTuning {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') }
  } catch {
    return DEFAULTS
  }
}

export function useGlassTuning() {
  const [tuning, setTuning] = useState(load)

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tuning))
    } catch {
      // private mode / quota: tuning simply doesn't persist
    }
  }, [tuning])

  const reset = useCallback(() => setTuning(DEFAULTS), [])
  return { tuning, setTuning, reset }
}

export function glassStyle(t: GlassTuning): CSSProperties {
  return {
    '--lg-glass': `rgb(255 255 255 / ${t.fill})`,
    '--lg-glass-active': `rgb(255 255 255 / ${Math.min(1, t.fill + 0.2)})`,
    '--lg-glass-bend': t.bend,
    '--lg-glass-dispersion': t.dispersion,
    '--lg-rim-shine': t.rimShine,
    '--lg-edge': `rgb(0 0 0 / ${t.edge})`,
    '--lg-blur': `${t.blur}px`,
    '--lg-saturate': t.saturate,
    '--lg-gain': t.gain,
  } as CSSProperties
}

export function deskStyle(t: GlassTuning): CSSProperties {
  return {
    '--desk-hue': `${t.hue}deg`,
    '--desk-sat': t.deskSaturate,
    '--desk-bright': t.brightness,
  } as CSSProperties
}
