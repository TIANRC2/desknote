import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { check } from '@tauri-apps/plugin-updater'
import type { Update } from '@tauri-apps/plugin-updater'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { isTauri } from './env'

export type UpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'ready'

type Updater = {
  update: Update | null
  phase: UpdatePhase
  percent: number
  checked: boolean
  error: string
  check: () => Promise<void>
  download: () => Promise<void>
  ignore: () => void
}

const UpdaterContext = createContext<Updater | null>(null)

/** 更新状态在主窗口内共享：设置面板和右下角入口显示同一份检查与下载进度。 */
export function UpdaterProvider({ children }: { children: ReactNode }) {
  const [update, setUpdate] = useState<Update | null>(null)
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const [percent, setPercent] = useState(0)
  const [checked, setChecked] = useState(false)
  const [error, setError] = useState('')
  const busy = useRef(false)

  const checkNow = useCallback(async () => {
    if (!isTauri() || busy.current) return
    busy.current = true
    setPhase('checking')
    setError('')
    try {
      const found = await check()
      setUpdate(found)
      setChecked(true)
      setPhase(found ? 'available' : 'idle')
    } catch {
      setError('检查更新失败，请检查网络')
      setPhase('idle')
    } finally {
      busy.current = false
    }
  }, [])

  const download = useCallback(async () => {
    if (!update || busy.current) return
    busy.current = true
    setPhase('downloading')
    setPercent(0)
    setError('')
    let total = 0
    let received = 0
    try {
      await update.download(event => {
        if (event.event === 'Started') {
          total = event.data.contentLength ?? 0
        } else if (event.event === 'Progress') {
          received += event.data.chunkLength
          if (total) setPercent(Math.min(99, Math.round((received / total) * 100)))
        } else {
          setPercent(100)
        }
      })
      setPhase('ready')
    } catch (reason) {
      setError(String(reason))
      setPhase('available')
    } finally {
      busy.current = false
    }
  }, [update])

  const ignore = useCallback(() => {
    if (!update) return
    void update.close()
    setUpdate(null)
    setChecked(false)
    setPhase('idle')
  }, [update])

  useEffect(() => {
    if (!import.meta.env.PROD || !isTauri()) return
    // 只有主窗口检查更新；每个便笺窗口都查一次只会多出几次同样的请求
    if (getCurrentWebviewWindow().label !== 'main') return
    void checkNow()
  }, [checkNow])

  const value = useMemo(
    () => ({ update, phase, percent, checked, error, check: checkNow, download, ignore }),
    [update, phase, percent, checked, error, checkNow, download, ignore],
  )

  return <UpdaterContext.Provider value={value}>{children}</UpdaterContext.Provider>
}

export function useUpdater() {
  const value = useContext(UpdaterContext)
  if (!value) throw new Error('useUpdater 需要在 UpdaterProvider 里使用')
  return value
}
