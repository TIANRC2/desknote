import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react'
import { Button, ContextMenu, Menu, Modal, SearchField } from 'glisse'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { isTauri } from './env'
import { imageSrc, normalizeAttachmentSrc } from './image'
import { loadSaveDir, saveSaveDir } from './settings'

type NoteEntry = { path: string; name: string; modified: number; content: string }
type CardNote = Omit<NoteEntry, 'content'> & { html: string; text: string }
type Marquee = { left: number; top: number; width: number; height: number }
type MarqueeDrag = {
  startX: number
  startY: number
  base: Set<string>
  active: boolean
  onCard: boolean
}

const KEEP = new Set([
  'P',
  'BR',
  'STRONG',
  'B',
  'EM',
  'I',
  'U',
  'S',
  'SPAN',
  'IMG',
  'UL',
  'OL',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'BLOCKQUOTE',
  'CODE',
  'PRE',
  'A',
])

// 这些标签连内容一起丢掉；其余不认识的标签只保留子节点
const DROP = new Set([
  'SCRIPT',
  'STYLE',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'SVG',
  'MATH',
  'TEMPLATE',
  'NOSCRIPT',
  'LINK',
  'META',
])

function cleanAttributes(element: Element) {
  const tag = element.tagName
  for (const attribute of Array.from(element.attributes)) {
    const name = attribute.name.toLowerCase()
    const keep =
      (tag === 'IMG' && (name === 'src' || name === 'alt')) ||
      (tag === 'A' && (name === 'href' || name === 'title')) ||
      (tag === 'SPAN' && (name === 'class' || name.startsWith('data-')))
    if (!keep) element.removeAttribute(attribute.name)
  }

  if (tag === 'IMG') {
    const src = element.getAttribute('src') ?? ''
    // 只认应用自己存的图片；便笺文件可能被外部改过，远程地址一律不加载
    if (!src.startsWith('attachment://') && !src.startsWith('data:image/')) {
      element.remove()
      return
    }
    element.setAttribute('src', imageSrc(normalizeAttachmentSrc(src)))
    element.setAttribute('loading', 'lazy')
    element.setAttribute('draggable', 'false')
  }

  if (tag === 'A') {
    const href = element.getAttribute('href') ?? ''
    if (/^https?:\/\//i.test(href)) {
      element.setAttribute('target', '_blank')
      element.setAttribute('rel', 'noreferrer')
    } else {
      element.removeAttribute('href')
    }
  }

  if (tag === 'SPAN') {
    const classes = (element.getAttribute('class') ?? '').split(/\s+/)
    if (!classes.includes('note-file')) element.removeAttribute('class')
  }
}

function sanitizeInto(parent: Element) {
  let child = parent.firstChild
  while (child) {
    const next = child.nextSibling
    if (child.nodeType === Node.TEXT_NODE) {
      child = next
      continue
    }
    if (!(child instanceof Element)) {
      child.remove()
      child = next
      continue
    }
    if (DROP.has(child.tagName)) {
      child.remove()
      child = next
      continue
    }
    if (!KEEP.has(child.tagName)) {
      const inner = Array.from(child.childNodes)
      child.replaceWith(...inner)
      child = inner[0] ?? next
      continue
    }
    cleanAttributes(child)
    sanitizeInto(child)
    child = next
  }
}

function prepare({ content, ...note }: NoteEntry): CardNote {
  const doc = new DOMParser().parseFromString(content, 'text/html')
  sanitizeInto(doc.body)
  // 预览高 150px，每张图独占一行高 72px，第三张起已在裁切区外。
  const images = doc.body.querySelectorAll('img')
  for (let i = 2; i < images.length; i++) images[i].remove()
  return { ...note, html: doc.body.innerHTML, text: doc.body.textContent ?? '' }
}

const pad = (value: number) => String(value).padStart(2, '0')

function formatWhen(modified: number) {
  if (!modified) return ''
  const date = new Date(modified)
  const now = new Date()
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  if (sameDay(date, now)) return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (sameDay(date, yesterday)) {
    return `昨天 ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}-${pad(date.getDate())}`
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function FolderIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.8 4.3a1 1 0 0 1 1-1h3l1.4 1.6h5a1 1 0 0 1 1 1V6H1.8z" />
      <path d="M1.8 6h12.4l-1.3 6.1a1 1 0 0 1-1 .8H3.1a1 1 0 0 1-1-.8z" />
    </svg>
  )
}

function RefreshIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M13.1 8a5.1 5.1 0 1 1-1.6-3.7" />
      <path d="M13.3 2.5v3.3h-3.3" />
    </svg>
  )
}

function MagnifierIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      <circle cx="7" cy="7.25" r="4.6" />
      <path d="m10.4 10.65 3.1 3.1" />
    </svg>
  )
}

function TrashIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 0 1 .7-.7h1.6a.7.7 0 0 1 .7.7v1.3" />
      <path d="m4.3 4.5.5 8.3a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.5-8.3" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m3.4 8.4 3 3 6.2-6.6" />
    </svg>
  )
}

export function Overview() {
  const [dir, setDir] = useState(loadSaveDir)
  const [notes, setNotes] = useState<CardNote[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [menuPath, setMenuPath] = useState<string | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [deleteTargets, setDeleteTargets] = useState<CardNote[] | null>(null)
  const [marquee, setMarquee] = useState<Marquee | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<MarqueeDrag | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  // 拖动框选结束后，浏览器仍会补一个 click；用它挡掉，免得把刚选中的卡片又点开
  const suppressClickRef = useRef(false)
  // 连续刷新或换目录时，只让最后一次的结果落到界面上
  const requestRef = useRef(0)

  const reload = useCallback(async () => {
    const id = ++requestRef.current
    if (!isTauri()) {
      setLoading(false)
      return
    }
    const current = loadSaveDir()
    setDir(current)
    setError('')
    if (!current) {
      setNotes([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const list = await invoke<NoteEntry[]>('list_notes', { dir: current })
      if (id !== requestRef.current) return
      setNotes(list.map(prepare))
    } catch (reason) {
      if (id !== requestRef.current) return
      console.error('list notes failed', reason)
      setError(String(reason))
    } finally {
      if (id === requestRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  // 从便笺窗口保存后切回来，列表跟着更新
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void getCurrentWebviewWindow()
      .onFocusChanged(({ payload }) => {
        if (payload) void reload()
      })
      .then(unlisten => {
        stop = unlisten
      })
      .catch(error => console.error('watch focus failed', error))
    return () => stop?.()
  }, [reload])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuPath(null)
        return
      }
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f') return
      event.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  // 点任何地方都收起右键菜单的卡片高亮；Escape 由上面的键盘处理
  useEffect(() => {
    const clear = () => setMenuPath(null)
    document.addEventListener('pointerdown', clear, true)
    return () => document.removeEventListener('pointerdown', clear, true)
  }, [])

  // 页面其余地方的右键交给玻璃菜单；只有搜索框保留系统的复制/粘贴菜单
  useEffect(() => {
    const onContext = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, [contenteditable]')) return
      event.preventDefault()
    }
    document.addEventListener('contextmenu', onContext)
    return () => document.removeEventListener('contextmenu', onContext)
  }, [])

  useEffect(() => () => dragCleanupRef.current?.(), [])

  const shown = useMemo(() => {
    const term = query.trim().toLowerCase()
    if (!term) return notes
    return notes.filter(
      note =>
        note.name.toLowerCase().includes(term) || note.text.toLowerCase().includes(term),
    )
  }, [notes, query])

  const selectedNotes = useMemo(
    () => notes.filter(note => selected.has(note.path)),
    [notes, selected],
  )

  const openNote = (path: string) => {
    void invoke('open_note_window', { path }).catch(reason => {
      console.error('open note failed', reason)
      window.alert(`打开失败：${String(reason)}`)
    })
  }

  const chooseDir = async () => {
    try {
      const chosen = await invoke<string | null>('choose_folder')
      if (!chosen) return
      saveSaveDir(chosen)
      setDir(chosen)
      await reload()
    } catch (reason) {
      console.error('choose folder failed', reason)
      window.alert(`选择文件夹失败：${String(reason)}`)
    }
  }

  const reveal = () => {
    if (!dir) return
    void invoke('reveal_folder', { dir }).catch(reason => {
      console.error('reveal folder failed', reason)
      window.alert(`无法打开文件夹：${String(reason)}`)
    })
  }

  const revealNote = (path: string) => {
    void invoke('reveal_note', { path }).catch(reason => {
      console.error('reveal note failed', reason)
      window.alert(`无法在资源管理器中显示：${String(reason)}`)
    })
  }

  const toggleSelected = (path: string) => {
    setSelected(current => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const toggleSelecting = () => {
    if (selecting) {
      setSelecting(false)
      setSelected(new Set())
    } else {
      setSelecting(true)
    }
  }

  const confirmDelete = async () => {
    const targets = deleteTargets
    if (!targets?.length) return
    try {
      await invoke('delete_notes', { paths: targets.map(note => note.path) })
      const gone = new Set(targets.map(note => note.path))
      setNotes(list => list.filter(note => !gone.has(note.path)))
      if (targets.length > 1) {
        setSelecting(false)
        setSelected(new Set())
      } else {
        setSelected(current => {
          const next = new Set(current)
          for (const path of gone) next.delete(path)
          return next
        })
      }
      setDeleteTargets(null)
    } catch (reason) {
      console.error('delete notes failed', reason)
      window.alert(`删除失败：${String(reason)}`)
      void reload()
    }
  }

  const onCardKey = (event: ReactKeyboardEvent, path: string) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    if (selecting || event.ctrlKey || event.metaKey) toggleSelected(path)
    else openNote(path)
  }

  const searching = query.trim().length > 0
  const state = !dir
    ? 'no-dir'
    : error
      ? 'error'
      : loading && notes.length === 0
        ? 'loading'
        : notes.length === 0
          ? 'empty-dir'
          : shown.length === 0
            ? 'search-empty'
            : 'grid'
  const menuNote = menuPath
    ? (notes.find(note => note.path === menuPath) ?? null)
    : null
  const menuDeleteTargets = menuNote
    ? selected.has(menuNote.path) && selectedNotes.length > 1
      ? selectedNotes
      : [menuNote]
    : []
  const deleteCount = deleteTargets?.length ?? 0

  // 多选状态下从任意位置按住拖动：拉一个框，碰到的卡片都选中
  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.button !== 0) return
    suppressClickRef.current = false
    if (!selecting || state !== 'grid') return
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('.note-card-delete')) return

    dragCleanupRef.current?.()
    const drag: MarqueeDrag = {
      startX: event.clientX,
      startY: event.clientY,
      base: event.ctrlKey || event.metaKey ? new Set(selected) : new Set(),
      active: false,
      onCard: !!target?.closest('.note-card'),
    }
    dragRef.current = drag
    setMarquee(null)

    function cleanup() {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onUp)
    }

    function onUp(upEvent: PointerEvent) {
      cleanup()
      dragCleanupRef.current = null
      dragRef.current = null
      if (drag.active) {
        setMarquee(null)
      } else if (!drag.onCard && !(upEvent.ctrlKey || upEvent.metaKey)) {
        // 点在空白处：清空选择
        setSelected(new Set())
      }
    }

    function onMove(moveEvent: PointerEvent) {
      const dx = moveEvent.clientX - drag.startX
      const dy = moveEvent.clientY - drag.startY
      if (!drag.active) {
        if (Math.hypot(dx, dy) < 4) return
        drag.active = true
        suppressClickRef.current = true
      }

      // 拖到上下边缘时让列表跟着滚，长列表也能一次框完
      const scroller = scrollRef.current
      if (scroller) {
        const view = scroller.getBoundingClientRect()
        if (moveEvent.clientY < view.top + 36) scroller.scrollTop -= 18
        else if (moveEvent.clientY > view.bottom - 36) scroller.scrollTop += 18
      }

      const left = Math.min(drag.startX, moveEvent.clientX)
      const top = Math.min(drag.startY, moveEvent.clientY)
      const width = Math.abs(dx)
      const height = Math.abs(dy)
      setMarquee({ left, top, width, height })

      const next = new Set(drag.base)
      gridRef.current
        ?.querySelectorAll<HTMLElement>('.note-card-wrap[data-path]')
        .forEach(node => {
          const rect = node.getBoundingClientRect()
          if (
            rect.left < left + width &&
            rect.right > left &&
            rect.top < top + height &&
            rect.bottom > top
          ) {
            const path = node.dataset.path
            if (path) next.add(path)
          }
        })
      setSelected(current => {
        if (current.size === next.size && [...next].every(path => current.has(path))) {
          return current
        }
        return next
      })
    }

    dragCleanupRef.current = cleanup
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onUp)
  }

  return (
    <div className={`app overview${selecting ? ' is-selecting' : ''}`}>
      <div className="topbar overview-topbar">
        {dir ? (
          <div className="overview-filter-inline">
            <SearchField
              ref={searchRef}
              className="overview-search"
              size="md"
              value={query}
              onValueChange={setQuery}
              placeholder="搜索标题和内容"
              aria-label="搜索便笺"
              icon={<MagnifierIcon />}
            />
            <span className="overview-count">
              {searching ? `${shown.length} / ${notes.length} 篇` : `${notes.length} 篇便笺`}
            </span>
          </div>
        ) : (
          <div />
        )}

        <div className="overview-title">全部便笺</div>

        <div className="overview-actions">
          {selectedNotes.length > 0 ? (
            <Button
              variant="glass"
              destructive
              size="md"
              onClick={() => setDeleteTargets(selectedNotes)}
            >
              删除 {selectedNotes.length} 篇
            </Button>
          ) : null}
          {notes.length > 0 ? (
            <Button
              className={`overview-select${selecting ? ' is-on' : ''}`}
              size="md"
              aria-pressed={selecting}
              title={selecting ? '完成选择' : '选择便笺，可拖动框选'}
              onClick={toggleSelecting}
            >
              {selecting ? '完成' : '选择'}
            </Button>
          ) : null}
          <Button
            className="overview-icon-button"
            size="md"
            aria-label="刷新"
            title="刷新"
            icon={<RefreshIcon />}
            loading={loading}
            onClick={() => void reload()}
          />
          <Menu
            className="top-menu"
            aria-label="更多"
            align="end"
            items={[
              {
                label: '选择保存文件夹…',
                onSelect: () => void chooseDir(),
              },
              {
                label: '在资源管理器中打开',
                disabled: !dir,
                onSelect: reveal,
              },
            ]}
          />
        </div>
      </div>

      <div className="overview-scroll" ref={scrollRef}>
        <ContextMenu
          className="overview-context"
          aria-label="便笺菜单"
          onPointerDown={onPointerDown}
          onContextMenu={event => {
            const target = event.target instanceof Element ? event.target : null
            const card = target?.closest<HTMLElement>('.note-card-wrap')
            setMenuPath(card?.dataset.path ?? null)
          }}
          items={
            menuNote
              ? [
                  { label: '打开', onSelect: () => openNote(menuNote.path) },
                  { label: '在资源管理器中显示', onSelect: () => revealNote(menuNote.path) },
                  'separator' as const,
                  {
                    label:
                      menuDeleteTargets.length > 1
                        ? `删除所选 ${menuDeleteTargets.length} 篇`
                        : '删除',
                    destructive: true,
                    onSelect: () => setDeleteTargets(menuDeleteTargets),
                  },
                ]
              : [
                  { label: '刷新', onSelect: () => void reload() },
                  { label: '选择保存文件夹…', onSelect: () => void chooseDir() },
                  ...(dir
                    ? [
                        'separator' as const,
                        { label: '在资源管理器中打开', onSelect: reveal },
                      ]
                    : []),
                ]
          }
        >
          {state === 'no-dir' ? (
            <div className="overview-empty">
              <div className="overview-empty-icon">
                <FolderIcon size={28} />
              </div>
              <h2>还没有设置保存位置</h2>
              <p>
                Desknote 把每篇便笺保存成普通 HTML 文件。选择一个文件夹作为默认保存位置，这里就会列出其中的所有便笺。
              </p>
              <div className="overview-empty-actions">
                <Button variant="filled" onClick={() => void chooseDir()}>
                  选择文件夹…
                </Button>
              </div>
            </div>
          ) : state === 'empty-dir' ? (
            <div className="overview-empty">
              <div className="overview-empty-icon">
                <FolderIcon size={28} />
              </div>
              <h2>这个文件夹里还没有便笺</h2>
              <p>新建的便笺会保存到这个文件夹，并自动出现在这里。</p>
              <div className="overview-path">
                <FolderIcon size={13} />
                <span>{dir}</span>
              </div>
              <div className="overview-empty-actions">
                <Button variant="glass" onClick={() => void chooseDir()}>
                  选择其他文件夹
                </Button>
              </div>
            </div>
          ) : state === 'error' ? (
            <div className="overview-empty">
              <div className="overview-empty-icon">
                <FolderIcon size={28} />
              </div>
              <h2>读不到这个文件夹</h2>
              <p>{error}</p>
              <div className="overview-empty-actions">
                <Button variant="filled" onClick={() => void reload()}>
                  重试
                </Button>
              </div>
            </div>
          ) : state === 'loading' ? (
            <div className="overview-grid" aria-hidden="true">
              {Array.from({ length: 8 }, (_, index) => (
                <div key={index} className="note-card-wrap is-skeleton">
                  <div className="note-card-head">
                    <span
                      className="note-card-skeleton-line"
                      style={{ width: 92 + (index % 3) * 26 }}
                    />
                  </div>
                  <div className="note-card-preview" />
                </div>
              ))}
            </div>
          ) : state === 'search-empty' ? (
            <div className="overview-empty is-search">
              <div className="overview-empty-icon">
                <MagnifierIcon />
              </div>
              <h2>没有匹配的便笺</h2>
              <p>换个关键词试试，或清空搜索。搜索会同时匹配标题和正文。</p>
              <div className="overview-empty-actions">
                <Button variant="glass" onClick={() => setQuery('')}>
                  清空搜索
                </Button>
              </div>
            </div>
          ) : (
            <div className="overview-grid" ref={gridRef}>
              {shown.map(note => {
                const isSelected = selected.has(note.path)
                return (
                  <div
                    key={note.path}
                    className={`note-card-wrap${isSelected ? ' is-selected' : ''}${
                      menuPath === note.path ? ' is-menu-open' : ''
                    }${selecting || isSelected ? ' has-check' : ''}`}
                    data-path={note.path}
                  >
                    <div
                      className="note-card"
                      role="button"
                      tabIndex={0}
                      title={note.name}
                      aria-label={`打开便笺 ${note.name}`}
                      aria-pressed={selecting ? isSelected : undefined}
                      onClick={event => {
                        if (suppressClickRef.current) return
                        if (selecting || event.ctrlKey || event.metaKey) {
                          toggleSelected(note.path)
                          return
                        }
                        openNote(note.path)
                      }}
                      onKeyDown={event => onCardKey(event, note.path)}
                    >
                      <div className="note-card-head">
                        <span className="note-card-title">{note.name}</span>
                        <span className="note-card-when">{formatWhen(note.modified)}</span>
                      </div>
                      <div className="note-card-preview">
                        <div
                          className="note-card-body"
                          dangerouslySetInnerHTML={{ __html: note.html }}
                        />
                      </div>
                    </div>
                    {selecting || isSelected ? (
                      <span
                        className={`note-card-check${isSelected ? ' is-checked' : ''}`}
                        aria-hidden="true"
                      >
                        <CheckIcon />
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className="note-card-delete"
                      aria-label={`删除便笺 ${note.name}`}
                      title="删除便笺"
                      onClick={event => {
                        if (suppressClickRef.current) return
                        event.stopPropagation()
                        setDeleteTargets([note])
                      }}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </ContextMenu>
      </div>

      {marquee ? (
        <div
          className="overview-marquee"
          style={{
            left: marquee.left,
            top: marquee.top,
            width: marquee.width,
            height: marquee.height,
          }}
        />
      ) : null}

      <Modal
        open={deleteTargets !== null}
        onOpenChange={open => {
          if (!open) setDeleteTargets(null)
        }}
        title="删除便笺"
        size="md"
        closeButton={false}
        footer={
          <>
            <Button variant="glass" onClick={() => setDeleteTargets(null)}>
              取消
            </Button>
            <Button variant="glass" destructive onClick={() => void confirmDelete()}>
              删除
            </Button>
          </>
        }
      >
        <p className="close-prompt-text">
          确定删除
          {deleteCount > 1
            ? `选中的 ${deleteCount} 篇便笺`
            : `「${deleteTargets?.[0]?.name ?? ''}」`}
          吗？本地文件也会一起删除，且无法恢复。正在窗口中编辑的便笺，窗口会关闭，未保存的修改会丢失。
        </p>
      </Modal>
    </div>
  )
}
