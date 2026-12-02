import { useCallback, useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { Button, Glass, ScrollArea } from 'glisse'
import { isTauri } from './clipboard'
import { loadHotkeys } from './hotkeys'

type StashItem = {
  id: number
  text: string
  images: number
  thumb: string | null
  at: number
}

function CrossIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="m4 4 8 8M12 4l-8 8" />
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
      void listen('desknote-stash', () => void refresh()).then(unlisten => {
        stop = unlisten
      })
    }

    return () => stop?.()
  }, [refresh])

  const hide = useCallback(() => {
    if (isTauri()) void invoke('hide_clipboard')
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hide])

  const paste = async (id: number) => {
    if (busy || !isTauri()) return
    setBusy(true)
    try {
      await invoke('paste_stash', { id })
    } catch (error) {
      console.error('paste stash failed', error)
      setBusy(false)
    }
  }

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
      <Glass variant="regular" className="clip-surface" aria-hidden="true" />

      <header className="clip-head">
        <div className="clip-heading">
          <h1 className="clip-title">剪贴板</h1>
          <p className="clip-sub">
            {items.length ? `${items.length} 项 · 点击即可粘贴到光标处` : '从便笺复制的内容会留在这里'}
          </p>
        </div>
        <Button size="md" aria-label="关闭剪贴板" title="关闭 (Esc)" onClick={hide} icon={<CrossIcon />} />
      </header>

      <ScrollArea className="clip-scroll">
        {items.length ? (
          <div className="clip-list">
            {items.map(item => (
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
                  <span className="clip-text">{item.text || `${item.images} 张图片`}</span>
                  <span className="clip-meta">
                    {item.text && item.images ? `${item.images} 张图片 · ${ago(item.at)}` : ago(item.at)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="clip-empty">
            <span className="clip-empty-icon" aria-hidden="true">
              <NoteIcon />
            </span>
            <p>还没有内容</p>
            <span>
              在便笺里选中文字或图片，按 <Keys value={loadHotkeys().copy} /> 复制
            </span>
          </div>
        )}
      </ScrollArea>

      <footer className="clip-foot">
        <span className="clip-count">{items.length ? `${items.length} 项` : '空'}</span>
        <Button size="sm" destructive disabled={!items.length} onClick={() => void clear()}>
          清空
        </Button>
      </footer>
    </div>
  )
}
