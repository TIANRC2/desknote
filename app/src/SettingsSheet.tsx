import { useCallback, useEffect, useState } from 'react'
import { Button, SegmentedControl, Sheet } from 'glisse'
import { SpringScrollbar } from './SpringScrollbar'
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './clipboard'
import { useUpdater } from './updater'
import { loadHotkeys, saveHotkeys, keyCombo } from './hotkeys'
import type { Hotkeys } from './hotkeys'
import {
  loadAutoAddImage,
  loadAutoAddText,
  loadCacheDir,
  loadCloseBehavior,
  loadSaveDir,
  saveAutoAddImage,
  saveAutoAddText,
  saveCacheDir,
  saveCloseBehavior,
  saveSaveDir,
} from './settings'
import type { CloseBehavior } from './settings'

type Field = keyof Hotkeys

const FIELDS: { key: Field; label: string; hint: string }[] = [
  { key: 'copy', label: '复制到剪贴板', hint: '在便笺里按下' },
  { key: 'paste', label: '粘贴到光标处', hint: '在其他窗口按下' },
  { key: 'open', label: '打开剪贴栏', hint: '在任何窗口按下' },
  { key: 'show', label: '打开便笺窗口', hint: '在任何窗口按下' },
]

const normalizePath = (value: string) => value.replace(/\//g, '\\').toLowerCase()

export function SettingsSheet({
  open,
  onOpenChange,
  liveRefs,
  onInstall,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  liveRefs: () => string[]
  onInstall: (install: () => Promise<void>) => void
}) {
  const [hotkeys, setHotkeys] = useState<Hotkeys>(loadHotkeys)
  const [recording, setRecording] = useState<Field | null>(null)
  const [error, setError] = useState('')
  const [version, setVersion] = useState('0.1.0')
  const {
    update,
    phase,
    percent,
    checked,
    error: updateError,
    check: checkUpdate,
    download: downloadUpdate,
  } = useUpdater()
  const [closeBehavior, setCloseBehavior] = useState<CloseBehavior>(loadCloseBehavior)
  const [autoAddImage, setAutoAddImage] = useState(loadAutoAddImage)
  const [autoAddText, setAutoAddText] = useState(loadAutoAddText)
  const [saveDir, setSaveDir] = useState(loadSaveDir)
  const [dirError, setDirError] = useState('')
  const [cacheDir, setCacheDir] = useState(loadCacheDir)
  const [cachePath, setCachePath] = useState('')
  const [cacheBusy, setCacheBusy] = useState(false)
  const [cacheStatus, setCacheStatus] = useState('')
  const [cacheError, setCacheError] = useState('')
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
    setAutoAddImage(loadAutoAddImage())
    setAutoAddText(loadAutoAddText())
    setSaveDir(loadSaveDir())
    setDirError('')

    const savedCacheDir = loadCacheDir()
    setCacheDir(savedCacheDir)
    setCachePath('')
    setCacheStatus('')
    setCacheError('')
    if (isTauri()) {
      // 再应用一次位置：启动时迁移失败（比如移动硬盘没插）的话，打开设置会重试
      setCacheBusy(true)
      invoke<string>('set_cache_dir', { dir: savedCacheDir || null })
        .then(path => {
          setCachePath(path)
          if (savedCacheDir && normalizePath(savedCacheDir) !== normalizePath(path)) {
            setCacheError('自定义缓存位置没有生效，请重新选择或恢复默认')
          }
        })
        .catch(reason => {
          setCacheError(String(reason))
          invoke<string>('cache_dir').then(setCachePath).catch(() => {})
        })
        .finally(() => setCacheBusy(false))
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

  const clearDir = () => {
    setSaveDir('')
    saveSaveDir('')
    setDirError('')
  }

  const chooseCacheDir = async () => {
    if (!isTauri() || cacheBusy) return
    try {
      const dir = await invoke<string | null>('choose_folder')
      if (!dir) return
      const previous = cacheDir
      setCacheBusy(true)
      setCacheStatus('正在迁移缓存…')
      setCacheError('')
      // 先记住位置再迁移：迁移后应用崩溃，下次启动也会回到新位置
      saveCacheDir(dir)
      try {
        const path = await invoke<string>('set_cache_dir', { dir })
        setCacheDir(dir)
        setCachePath(path)
        setCacheStatus('缓存已迁移到新位置')
      } catch (reason) {
        saveCacheDir(previous)
        setCacheStatus('')
        setCacheError(String(reason))
      }
    } catch (reason) {
      setCacheError(String(reason))
    } finally {
      setCacheBusy(false)
    }
  }

  const resetCacheDir = async () => {
    if (!isTauri() || cacheBusy) return
    const previous = cacheDir
    setCacheBusy(true)
    setCacheStatus('正在迁移缓存…')
    setCacheError('')
    try {
      saveCacheDir('')
      const path = await invoke<string>('set_cache_dir', { dir: null })
      setCacheDir('')
      setCachePath(path)
      setCacheStatus('已恢复默认缓存位置')
    } catch (reason) {
      saveCacheDir(previous)
      setCacheStatus('')
      setCacheError(String(reason))
    } finally {
      setCacheBusy(false)
    }
  }

  const cleanCache = async () => {
    if (!isTauri() || cacheBusy) return
    setCacheBusy(true)
    setCacheStatus('正在清理…')
    setCacheError('')
    try {
      const count = await invoke<number>('cleanup_attachments', { keep: liveRefs() })
      setCacheStatus(count ? `已清理 ${count} 个无引用文件` : '没有可清理的文件')
    } catch (reason) {
      setCacheStatus('')
      setCacheError(String(reason))
    } finally {
      setCacheBusy(false)
    }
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

        <section className="settings-group" aria-labelledby="settings-auto">
          <h3 className="settings-group-title" id="settings-auto">
            自动添加
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                截图自动添加
                <span className="settings-hint">
                  复制或截图得到的图片会自动放进最新新建的便笺
                </span>
              </span>
              <SegmentedControl
                size="sm"
                data-lg-no-drag
                items={[
                  { value: 'on', label: '开启' },
                  { value: 'off', label: '关闭' },
                ]}
                value={autoAddImage ? 'on' : 'off'}
                onValueChange={value => {
                  const next = value === 'on'
                  setAutoAddImage(next)
                  saveAutoAddImage(next)
                }}
              />
            </div>

            <div className="settings-row">
              <span className="settings-label">
                文字自动添加
                <span className="settings-hint">
                  复制的文字会每段一行自动放进最新新建的便笺
                </span>
              </span>
              <SegmentedControl
                size="sm"
                data-lg-no-drag
                items={[
                  { value: 'on', label: '开启' },
                  { value: 'off', label: '关闭' },
                ]}
                value={autoAddText ? 'on' : 'off'}
                onValueChange={value => {
                  const next = value === 'on'
                  setAutoAddText(next)
                  saveAutoAddText(next)
                }}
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

            <div className="settings-row">
              <span className="settings-label">
                附件缓存位置
                <span className="settings-hint">
                  {cacheDir ? '缓存在自定义文件夹' : '默认在应用数据目录'}
                </span>
              </span>
              <div className="settings-actions">
                {cacheDir ? (
                  <Button
                    variant="glass"
                    size="md"
                    data-lg-no-drag
                    disabled={cacheBusy}
                    onClick={() => void resetCacheDir()}
                  >
                    恢复默认
                  </Button>
                ) : null}
                <Button
                  variant="glass"
                  size="md"
                  data-lg-no-drag
                  disabled={cacheBusy || !isTauri()}
                  onClick={() => void chooseCacheDir()}
                >
                  选择…
                </Button>
              </div>
            </div>

            <div className="settings-row">
              <span className="settings-label">
                清理附件缓存
                <span className="settings-hint">
                  删除没有被任何便笺引用的附件；刚导入的会保留几分钟
                </span>
              </span>
              <Button
                variant="glass"
                size="md"
                data-lg-no-drag
                disabled={cacheBusy || !isTauri()}
                onClick={() => void cleanCache()}
              >
                立即清理
              </Button>
            </div>
          </div>
          {saveDir ? (
            <p className="settings-path" title={saveDir}>
              <span className="settings-path-label">保存位置</span>
              {saveDir}
            </p>
          ) : null}
          {dirError ? <p className="settings-error">{dirError}</p> : null}
          {cachePath ? (
            <p className="settings-path" title={cachePath}>
              <span className="settings-path-label">附件缓存位置</span>
              {cachePath}
            </p>
          ) : null}
          {cacheStatus ? <p className="settings-note">{cacheStatus}</p> : null}
          {cacheError ? <p className="settings-error">{cacheError}</p> : null}
        </section>

        <section className="settings-group" aria-labelledby="settings-about">
          <h3 className="settings-group-title" id="settings-about">
            关于
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">版本</span>
              <div className="settings-actions">
                <span className="settings-value">{version}</span>
                {phase === 'ready' && update ? (
                  <Button
                    variant="glass"
                    size="md"
                    data-lg-no-drag
                    onClick={() => onInstall(() => update.install())}
                  >
                    重启以更新
                  </Button>
                ) : (
                  <Button
                    variant="glass"
                    size="md"
                    data-lg-no-drag
                    disabled={phase === 'checking' || phase === 'downloading' || !isTauri()}
                    onClick={() => void (phase === 'available' ? downloadUpdate() : checkUpdate())}
                  >
                    {phase === 'downloading'
                      ? `下载中 ${percent}%`
                      : phase === 'checking'
                        ? '检查中…'
                        : phase === 'available'
                          ? '下载更新'
                          : '检查更新'}
                  </Button>
                )}
              </div>
            </div>
          </div>
          {updateError ? <p className="settings-error">{updateError}</p> : null}
          {!updateError && update ? (
            <p className="settings-note">
              {phase === 'ready'
                ? `新版本 ${update.version} 已下载，重启后完成更新`
                : `发现新版本 ${update.version}`}
            </p>
          ) : null}
          {!updateError && !update && checked ? (
            <p className="settings-note">已是最新版本</p>
          ) : null}
        </section>
      </div>
      {scroll ? <SpringScrollbar scroller={scroll.scroller} host={scroll.host} /> : null}
    </Sheet>
  )
}
