import { Button, Menu } from 'glisse'
import { useUpdater } from './updater'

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

/** 右下角的更新入口：检查、下载、重启安装。重启前是否有未保存内容由 App 判断。 */
export function UpdateDock({
  onInstall,
}: {
  onInstall: (install: () => Promise<void>) => void
}) {
  const { update, phase, percent, download, ignore } = useUpdater()

  if (!update) return null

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
          onClick={() => onInstall(() => update.install())}
        >
          重启以更新
        </Button>
      )}
    </div>
  )
}
