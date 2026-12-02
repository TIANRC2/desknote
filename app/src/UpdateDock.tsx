import { useEffect, useState } from 'react'
import { Button, Menu } from 'glisse'
import { check } from '@tauri-apps/plugin-updater'
import type { Update } from '@tauri-apps/plugin-updater'
import { isTauri } from './clipboard'

function UpdateIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5v7" />
      <path d="m5 6.5 3 3 3-3" />
      <path d="M3 12.5h10" />
    </svg>
  )
}

/** 左下角的更新入口：检查、下载、重启安装。重启前是否有未保存内容由 App 判断。 */
export function UpdateDock({
  onInstall,
}: {
  onInstall: (install: () => Promise<void>) => void
}) {
  const [update, setUpdate] = useState<Update | null>(null)
  const [phase, setPhase] = useState<'available' | 'downloading' | 'ready'>('available')
  const [percent, setPercent] = useState(0)

  useEffect(() => {
    if (!isTauri() || !import.meta.env.PROD) return
    let alive = true
    void check()
      .then(found => {
        if (alive && found) setUpdate(found)
      })
      .catch(error => console.warn('更新检查失败', error))
    return () => {
      alive = false
    }
  }, [])

  if (!update) return null

  const install = () => update.install()

  const ignore = () => {
    void update.close()
    setUpdate(null)
  }

  const download = async () => {
    setPhase('downloading')
    setPercent(0)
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
    } catch (error) {
      console.warn('下载更新失败', error)
      setPhase('available')
    }
  }

  return (
    <div className="update-dock">
      {phase === 'available' && (
        <Menu
          className="update-menu"
          aria-label="新版本可用"
          align="end"
          icon={<UpdateIcon />}
          items={[
            { label: '新版本可用', disabled: true },
            'separator',
            { label: '更新', onSelect: () => void download() },
            { label: '忽略', onSelect: ignore },
          ]}
        />
      )}
      {phase === 'downloading' && (
        <Button
          className="update-bar"
          variant="filled"
          tint="#ffd60a"
          aria-label={`下载中：${percent}%`}
        >
          <span
            className="update-bar-fill"
            style={{ width: `${percent}%` }}
            aria-hidden="true"
          />
          <span className="update-bar-label">下载中：{percent}%</span>
        </Button>
      )}
      {phase === 'ready' && (
        <Button
          className="update-bar"
          variant="filled"
          tint="#ffd60a"
          onClick={() => onInstall(install)}
        >
          重启以更新
        </Button>
      )}
    </div>
  )
}
