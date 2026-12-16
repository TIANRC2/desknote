import { useCallback, useEffect, useState } from 'react'
import { Button, SegmentedControl, Sheet, Switch, clearGlass, repaintGlass } from 'glisse'
import { SpringScrollbar } from './SpringScrollbar'
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './env'
import { useUpdater } from './updater'
import { loadHotkeys, saveHotkeys, keyCombo } from './hotkeys'
import type { Hotkeys } from './hotkeys'
import {
  loadAutoAddFile,
  loadAutoAddImage,
  loadAutoAddText,
  loadCacheDir,
  loadCloseBehavior,
  loadDeleteOnPaste,
  loadReferenceAttachments,
  loadSaveDir,
  saveAutoAddFile,
  saveAutoAddImage,
  saveAutoAddText,
  saveCacheDir,
  saveCloseBehavior,
  saveDeleteOnPaste,
  saveReferenceAttachments,
  saveSaveDir,
  loadUiStyle,
  saveUiStyle,
} from './settings'
import type { CloseBehavior, UiStyle } from './settings'

type Field = keyof Hotkeys

const FIELDS: { key: Field; label: string }[] = [
  { key: 'copy', label: '复制到剪贴板' },
  { key: 'paste', label: '粘贴到光标处' },
  { key: 'open', label: '打开剪贴栏' },
  { key: 'show', label: '打开便笺窗口' },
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
  const [uiStyle, setUiStyle] = useState<UiStyle>(loadUiStyle)
  const [closeBehavior, setCloseBehavior] = useState<CloseBehavior>(loadCloseBehavior)
  const [autostart, setAutostart] = useState(false)
  const [autostartError, setAutostartError] = useState('')
  const [autoAddImage, setAutoAddImage] = useState(loadAutoAddImage)
  const [autoAddText, setAutoAddText] = useState(loadAutoAddText)
  const [autoAddFile, setAutoAddFile] = useState(loadAutoAddFile)
  const [deleteOnPaste, setDeleteOnPaste] = useState(loadDeleteOnPaste)
  const [saveDir, setSaveDir] = useState(loadSaveDir)
  const [referenceAttachments, setReferenceAttachments] = useState(loadReferenceAttachments)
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
    setUiStyle(loadUiStyle())
    setCloseBehavior(loadCloseBehavior())
    setAutoAddImage(loadAutoAddImage())
    setAutoAddText(loadAutoAddText())
    setAutoAddFile(loadAutoAddFile())
    setDeleteOnPaste(loadDeleteOnPaste())
    setSaveDir(loadSaveDir())
    setReferenceAttachments(loadReferenceAttachments())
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
      setAutostartError('')
      invoke<boolean>('autostart_enabled')
        .then(setAutostart)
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
        <section className="settings-group" aria-labelledby="settings-appearance">
          <h3 className="settings-group-title" id="settings-appearance">
            外观
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                界面风格
                <span className="settings-hint">实色风格不使用模糊和折射，内存占用更低</span>
              </span>
              <SegmentedControl
                data-lg-no-drag
                aria-label="界面风格"
                size="sm"
                items={[
                  { value: 'glass', label: '玻璃' },
                  { value: 'matte', label: '实色' },
                ]}
                value={uiStyle}
                onValueChange={value => {
                  const next: UiStyle = value === 'matte' ? 'matte' : 'glass'
                  setUiStyle(next)
                  saveUiStyle(next)
                  if (next === 'matte') clearGlass()
                  else repaintGlass()
                }}
              />
            </div>
          </div>
        </section>

        <section className="settings-group" aria-labelledby="settings-keys">
          <h3 className="settings-group-title" id="settings-keys">
            快捷键
          </h3>

          <div className="settings-rows">
            {FIELDS.map(field => (
              <div className="settings-row" key={field.key}>
                <span className="settings-label">{field.label}</span>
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
              <span className="settings-label">后台运行</span>
              <Switch
                data-lg-no-drag
                aria-label="后台运行"
                checked={closeBehavior === 'background'}
                onCheckedChange={next => {
                  const value: CloseBehavior = next ? 'background' : 'quit'
                  setCloseBehavior(value)
                  saveCloseBehavior(value)
                }}
              />
            </div>

            <div className="settings-row">
              <span className="settings-label">开机自启</span>
              <Switch
                data-lg-no-drag
                aria-label="开机自启"
                checked={autostart}
                onCheckedChange={next => {
                  setAutostart(next)
                  setAutostartError('')
                  invoke('set_autostart', { enabled: next }).catch((reason: unknown) => {
                    setAutostart(!next)
                    setAutostartError(String(reason))
                  })
                }}
              />
            </div>
          </div>
          {autostartError ? <p className="settings-error">{autostartError}</p> : null}
        </section>

        <section className="settings-group" aria-labelledby="settings-auto">
          <h3 className="settings-group-title" id="settings-auto">
            自动添加
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">截图自动添加</span>
              <Switch
                data-lg-no-drag
                aria-label="截图自动添加"
                checked={autoAddImage}
                onCheckedChange={next => {
                  setAutoAddImage(next)
                  saveAutoAddImage(next)
                }}
              />
            </div>

            <div className="settings-row">
              <span className="settings-label">文字自动添加</span>
              <Switch
                data-lg-no-drag
                aria-label="文字自动添加"
                checked={autoAddText}
                onCheckedChange={next => {
                  setAutoAddText(next)
                  saveAutoAddText(next)
                }}
              />
            </div>

            <div className="settings-row">
              <span className="settings-label">文件自动添加</span>
              <Switch
                data-lg-no-drag
                aria-label="文件自动添加"
                checked={autoAddFile}
                onCheckedChange={next => {
                  setAutoAddFile(next)
                  saveAutoAddFile(next)
                }}
              />
            </div>
          </div>
          <p className="settings-note">
            按 Ctrl+V 粘贴（在便笺里或其他应用都算），或从剪贴板历史里选中这条内容后，对应条目会自动从便笺移除。
            单独保存模式下，超过 1 GB 的文件不会自动添加。
          </p>
        </section>

        <section className="settings-group" aria-labelledby="settings-copy">
          <h3 className="settings-group-title" id="settings-copy">
            复制
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">粘贴后删除原文</span>
              <Switch
                data-lg-no-drag
                aria-label="粘贴后删除原文"
                checked={deleteOnPaste}
                onCheckedChange={next => {
                  setDeleteOnPaste(next)
                  saveDeleteOnPaste(next)
                }}
              />
            </div>
          </div>
          <p className="settings-note">
            在便笺里复制内容，到其他应用粘贴后，便笺里的原内容会自动删除。
          </p>
        </section>

        <section className="settings-group" aria-labelledby="settings-file">
          <h3 className="settings-group-title" id="settings-file">
            文件
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                保存位置
                {saveDir ? null : <span className="settings-hint">每次保存时询问</span>}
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
              <span className="settings-label">附件保存方式</span>
              <SegmentedControl
                data-lg-no-drag
                inert={!isTauri()}
                aria-label="附件保存方式"
                size="sm"
                items={[
                  { value: 'copy', label: '单独保存' },
                  { value: 'reference', label: '引用原文件' },
                ]}
                value={referenceAttachments ? 'reference' : 'copy'}
                onValueChange={value => {
                  const next = value === 'reference'
                  setReferenceAttachments(next)
                  saveReferenceAttachments(next)
                }}
              />
            </div>

            <div className="settings-row">
              <span className="settings-label">
                附件缓存位置
                {cacheDir ? <span className="settings-hint">缓存在自定义文件夹</span> : null}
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
              <span className="settings-label">清理附件缓存</span>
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
