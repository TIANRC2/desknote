import { useCallback, useEffect, useState } from 'react'
import { Button, SegmentedControl, Sheet, Switch } from 'glisse'
import { SpringScrollbar } from './SpringScrollbar'
import { invoke } from '@tauri-apps/api/core'
import { emit } from '@tauri-apps/api/event'
import { WebviewWindow } from '@tauri-apps/api/webviewWindow'
import { isTauri } from './clipboard'
import { loadHotkeys, saveHotkeys, keyCombo } from './hotkeys'
import type { Hotkeys } from './hotkeys'
import {
  loadClipPin,
  loadCloseBehavior,
  loadSaveDir,
  saveClipPin,
  saveCloseBehavior,
  saveSaveDir,
} from './settings'
import type { CloseBehavior } from './settings'

type Field = keyof Hotkeys

const FIELDS: { key: Field; label: string; hint: string }[] = [
  { key: 'copy', label: '复制到剪贴板', hint: '在便笺里按下' },
  { key: 'paste', label: '粘贴到光标处', hint: '在其他窗口按下' },
  { key: 'open', label: '打开剪贴栏', hint: '在任何窗口按下' },
]

export function SettingsSheet({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [hotkeys, setHotkeys] = useState<Hotkeys>(loadHotkeys)
  const [recording, setRecording] = useState<Field | null>(null)
  const [error, setError] = useState('')
  const [version, setVersion] = useState('0.1.0')
  const [closeBehavior, setCloseBehavior] = useState<CloseBehavior>(loadCloseBehavior)
  const [clipPin, setClipPin] = useState(loadClipPin)
  const [saveDir, setSaveDir] = useState(loadSaveDir)
  const [dirError, setDirError] = useState('')
  const [scroll, setScroll] = useState<{ scroller: HTMLElement; host: HTMLElement } | null>(null)

  // Sheet 的滚动容器由 glisse 自己渲染，从内容节点往上取。
  const trackScroll = useCallback((el: HTMLDivElement | null) => {
    const scroller = el?.parentElement
    const host = scroller?.parentElement
    setScroll(scroller && host ? { scroller, host } : null)
  }, [])

  useEffect(() => {
    // 关闭面板时也要结束录制，否则全局热键会一直停着
    setRecording(null)
    if (!open) return
    setHotkeys(loadHotkeys())
    setError('')
    setCloseBehavior(loadCloseBehavior())
    setClipPin(loadClipPin())
    setSaveDir(loadSaveDir())
    setDirError('')
    if (isTauri()) {
      invoke<string>('app_version')
        .then(setVersion)
        .catch(() => {})
    }
  }, [open])

  // 录制时先停掉全局热键，否则按下的组合会直接触发对应动作
  useEffect(() => {
    if (!isTauri()) return
    void invoke('pause_hotkeys', { paused: recording !== null }).catch(() => {})
    return () => {
      if (recording !== null) void invoke('pause_hotkeys', { paused: false }).catch(() => {})
    }
  }, [recording])

  useEffect(() => {
    if (!recording) return

    const onKey = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()

      if (event.key === 'Escape') {
        setRecording(null)
        return
      }

      const combo = keyCombo(event)
      if (!combo) return

      const others = (Object.keys(hotkeys) as Field[]).filter(key => key !== recording)
      if (others.some(key => hotkeys[key].toLowerCase() === combo.toLowerCase())) {
        setError('快捷键不能和已有的重复')
        setRecording(null)
        return
      }

      const next = { ...hotkeys, [recording]: combo }
      setHotkeys(next)
      setRecording(null)
      setError('')

      saveHotkeys(next).catch((reason: unknown) => {
        setError(String(reason))
        setHotkeys(loadHotkeys())
      })
    }

    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, hotkeys])

  const chooseDir = async () => {
    try {
      const dir = await invoke<string | null>('choose_folder')
      if (!dir) return
      setSaveDir(dir)
      saveSaveDir(dir)
      setDirError('')
    } catch (reason) {
      setDirError(String(reason))
    }
  }

  const changeClipPin = async (value: boolean) => {
    setClipPin(value)
    saveClipPin(value)
    if (!isTauri()) return
    try {
      const window = await WebviewWindow.getByLabel('clipboard')
      await window?.setAlwaysOnTop(value)
      await emit('desknote-clip-pin', value)
    } catch (reason) {
      console.error('clipboard pin failed', reason)
    }
  }

  const clearDir = () => {
    setSaveDir('')
    saveSaveDir('')
    setDirError('')
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="设置"
      closeButton
      snapPoints={[2 / 3]}
      className="settings-sheet"
    >
      <div className="settings" ref={trackScroll}>
        <section className="settings-group" aria-labelledby="settings-keys">
          <h3 className="settings-group-title" id="settings-keys">
            快捷键
          </h3>

          <div className="settings-rows">
            {FIELDS.map(field => (
              <div className="settings-row" key={field.key}>
                <span className="settings-label">
                  {field.label}
                  <span className="settings-hint">{field.hint}</span>
                </span>
                <Button
                  variant="glass"
                  size="md"
                  data-lg-no-drag
                  className={`shortcut-field${recording === field.key ? ' is-recording' : ''}`}
                  aria-label={`${field.label}快捷键：${hotkeys[field.key]}`}
                  onClick={() => {
                    setError('')
                    setRecording(field.key)
                  }}
                >
                  {recording === field.key ? (
                    <span className="shortcut-prompt">按下快捷键…</span>
                  ) : (
                    hotkeys[field.key].split('+').map(part => <kbd key={part}>{part}</kbd>)
                  )}
                </Button>
              </div>
            ))}
          </div>

          <p className="settings-note">点击后按下新的组合，至少带 Ctrl、Alt、Shift 或 Win。</p>
          {error ? <p className="settings-error">{error}</p> : null}
        </section>

        <section className="settings-group" aria-labelledby="settings-window">
          <h3 className="settings-group-title" id="settings-window">
            窗口
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                关闭窗口时
                <span className="settings-hint">后台运行时，剪贴板快捷键和托盘仍然可用</span>
              </span>
              <SegmentedControl
                size="sm"
                data-lg-no-drag
                items={[
                  { value: 'background', label: '后台运行' },
                  { value: 'quit', label: '直接退出' },
                ]}
                value={closeBehavior}
                onValueChange={value => {
                  const next = value as CloseBehavior
                  setCloseBehavior(next)
                  saveCloseBehavior(next)
                }}
              />
            </div>
          </div>
        </section>

        <section className="settings-group" aria-labelledby="settings-clip">
          <h3 className="settings-group-title" id="settings-clip">
            剪贴栏
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                默认置顶
                <span className="settings-hint">打开时浮在其他窗口上面</span>
              </span>
              <Switch
                data-lg-no-drag
                checked={clipPin}
                onCheckedChange={value => void changeClipPin(value)}
                aria-label="剪贴栏默认置顶"
              />
            </div>
          </div>
        </section>

        <section className="settings-group" aria-labelledby="settings-file">
          <h3 className="settings-group-title" id="settings-file">
            文件
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                保存位置
                <span className="settings-hint">
                  {saveDir ? '新便笺直接保存到这个文件夹' : '每次保存时询问'}
                </span>
              </span>
              <div className="settings-actions">
                {saveDir ? (
                  <Button variant="glass" size="md" data-lg-no-drag onClick={clearDir}>
                    恢复默认
                  </Button>
                ) : null}
                <Button variant="glass" size="md" data-lg-no-drag onClick={() => void chooseDir()}>
                  选择…
                </Button>
              </div>
            </div>
          </div>
          {saveDir ? (
            <p className="settings-path" title={saveDir}>
              {saveDir}
            </p>
          ) : null}
          {dirError ? <p className="settings-error">{dirError}</p> : null}
        </section>

        <section className="settings-group" aria-labelledby="settings-about">
          <h3 className="settings-group-title" id="settings-about">
            关于
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">版本</span>
              <span className="settings-value">{version}</span>
            </div>
          </div>
        </section>
      </div>
      {scroll ? <SpringScrollbar scroller={scroll.scroller} host={scroll.host} /> : null}
    </Sheet>
  )
}
