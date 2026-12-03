import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { Button, Glass, ScrollArea } from 'glisse'
import { isTauri } from './clipboard'
import { loadHotkeys } from './hotkeys'
import { SpringScrollbar } from './SpringScrollbar'

type StashItem = {
  id: number
  text: string
  images: number
  files: number
  thumb: string | null
  at: number
}

function countLabel(item: StashItem) {
  return [
    item.images ? `${item.images} 张图片` : '',
    item.files ? `${item.files} 个文件` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

const RESIZE_ZONES = [
  { dir: 'North', area: 'n' },
  { dir: 'South', area: 's' },
  { dir: 'West', area: 'w' },
  { dir: 'East', area: 'e' },
  { dir: 'NorthWest', area: 'nw' },
  { dir: 'NorthEast', area: 'ne' },
  { dir: 'SouthWest', area: 'sw' },
  { dir: 'SouthEast', area: 'se' },
] as const

function CrossIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="m4 4 8 8M12 4l-8 8" />
    </svg>
  )
}

function GripIcon() {
  return (
    <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="3" r="1.2" />
      <circle cx="7" cy="3" r="1.2" />
      <circle cx="3" cy="8" r="1.2" />
      <circle cx="7" cy="8" r="1.2" />
      <circle cx="3" cy="13" r="1.2" />
      <circle cx="7" cy="13" r="1.2" />
    </svg>
  )
}

function NoteIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 4.5h8M8 4.5a1.5 1.5 0 0 0-1.5 1.5v13A1.5 1.5 0 0 0 8 20.5h8a1.5 1.5 0 0 0 1.5-1.5V6A1.5 1.5 0 0 0 16 4.5" />
      <path d="M9 10.5h6M9 14h4" />
    </svg>
  )
}

function ago(at: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (seconds < 60) return '刚刚'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`
  return `${Math.floor(seconds / 86400)} 天前`
}

function Keys({ value }: { value: string }) {
  return (
    <span className="clip-keys">
      {value.split('+').map(part => (
        <kbd key={part}>{part}</kbd>
      ))}
    </span>
  )
}

export function ClipboardWindow() {
  const [items, setItems] = useState<StashItem[]>([])
  const [busy, setBusy] = useState(false)
  const [scroll, setScroll] = useState<{ scroller: HTMLElement; host: HTMLElement } | null>(null)

  // ScrollArea 的 ref 就是滚动视图，外层是放滚动条的定位容器
  const trackScroll = useCallback((view: HTMLDivElement | null) => {
    const host = view?.parentElement
    setScroll(view && host ? { scroller: view, host } : null)
  }, [])

  const refresh = useCallback(async () => {
    if (!isTauri()) return
    try {
      setItems(await invoke<StashItem[]>('list_stash'))
    } catch (error) {
      console.error('load stash failed', error)
    }
  }, [])

  useEffect(() => {
    document.documentElement.classList.add('clip-doc')
    void refresh()

    let stop: (() => void) | undefined
    if (isTauri()) {
      void listen('desknote-stash', () => void refresh())
        .then(unlisten => {
          stop = unlisten
        })
    }

    return () => stop?.()
  }, [refresh])

  const paste = async (id: number) => {
    if (busy || !isTauri()) return
    setBusy(true)
    try {
      await invoke('paste_stash', { id })
    } catch (error) {
      console.error('paste stash failed', error)
    } finally {
      // 面板只是隐藏不重建，状态留着会让下次打开全部变成灰色不可点
      setBusy(false)
    }
  }

  const hide = useCallback(() => {
    if (isTauri()) void invoke('hide_clipboard')
  }, [])

  const clear = async () => {
    if (!isTauri()) return
    try {
      await invoke('clear_stash')
      setItems([])
    } catch (error) {
      console.error('clear stash failed', error)
    }
  }

  return (
    <div className="clip-root">
      {/* 面板露在内容外的边就是拖动区，内容盖住的地方只接收点击 */}
      <Glass
        variant="regular"
        className="clip-surface"
        aria-hidden="true"
        onPointerDown={event => {
          if (event.button !== 0 || !isTauri()) return
          void getCurrentWindow().startDragging()
        }}
      />

      {RESIZE_ZONES.map(zone => (
        <div
          key={zone.area}
          className={`clip-resize clip-resize-${zone.area}`}
          aria-hidden="true"
          onPointerDown={event => {
            if (event.button !== 0 || !isTauri()) return
            void getCurrentWindow().startResizeDragging(zone.dir)
          }}
        />
      ))}

      <header className="clip-head">
        <div className="clip-titlebar">
          <span
            className="clip-grip"
            title="拖动"
            onPointerDown={event => {
              if (event.button !== 0 || !isTauri()) return
              void getCurrentWindow().startDragging()
            }}
          >
            <GripIcon />
          </span>
          <h1 className="clip-title">剪贴板</h1>
        </div>
        <Button
          size="sm"
          aria-label="关闭剪贴板"
          title="关闭"
          onClick={hide}
          icon={<CrossIcon />}
        />
      </header>

      {/* foot 与顶部的默认柔化深度一致，滚动内容在底部同样淡出 */}
      <ScrollArea ref={trackScroll} foot={24} className="clip-scroll">
        {items.length ? (
          <div className="clip-list">
            {items.map(item => {
              const label = countLabel(item)
              return (
                <button
                  key={item.id}
                  type="button"
                  className="clip-item"
                  disabled={busy}
                  title={item.text || undefined}
                  onClick={() => void paste(item.id)}
                >
                  {item.thumb ? (
                    <img className="clip-thumb" src={item.thumb} alt="" draggable={false} />
                  ) : (
                    <span className="clip-type" aria-hidden="true">
                      <NoteIcon />
                    </span>
                  )}
                  <span className="clip-copy">
                    <span className="clip-text">{item.text || label}</span>
                    <span className="clip-meta">
                      {item.text && label ? `${label} · ${ago(item.at)}` : ago(item.at)}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        ) : (
          <div className="clip-empty">
            <span className="clip-empty-icon" aria-hidden="true">
              <NoteIcon />
            </span>
            <p>还没有内容</p>
            <span>
              在便笺里选中文字、图片或文件，按 <Keys value={loadHotkeys().copy} /> 复制
            </span>
          </div>
        )}
      </ScrollArea>

      {scroll ? (
        <SpringScrollbar
          scroller={scroll.scroller}
          host={scroll.host}
          className="clip-scrollbar"
        />
      ) : null}

      <div className="clip-clear">
        <Button size="sm" destructive disabled={!items.length} onClick={() => void clear()}>
          清空
        </Button>
      </div>
    </div>
  )
}
