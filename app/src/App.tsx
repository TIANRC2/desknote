import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { Editor } from './Editor'
import type { SelectionInfo } from './editor-utils'
import { copySelection } from './clipboard'
import { clearSearch, findMatches, scrollToMatch, setSearch } from './search'
import type { SearchMatch } from './search'
import { loadNote, saveNote } from './storage'

type Initial = {
  title: string
  html: string
}

const clampZoom = (value: number) =>
  Math.min(1.5, Math.max(0.8, Math.round(value * 10) / 10))

export default function App() {
  const [initial, setInitial] = useState<Initial | null>(null)

  useEffect(() => {
    loadNote()
      .then(note => setInitial({ title: note?.title ?? '', html: note?.html ?? '' }))
      .catch(error => {
        console.error(error)
        setInitial({ title: '', html: '' })
      })
  }, [])

  if (!initial) return <div className="app" />
  return <Notepad initial={initial} />
}

function Notepad({ initial }: { initial: Initial }) {
  const [title, setTitle] = useState(initial.title)
  const [saved, setSaved] = useState(true)
  const [imageCount, setImageCount] = useState(0)
  const [selection, setSelection] = useState<SelectionInfo>({ text: false, images: 0 })
  const [zoom, setZoom] = useState(1)
  const [wrap, setWrap] = useState(true)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findList, setFindList] = useState<SearchMatch[]>([])
  const [findIndex, setFindIndex] = useState(0)

  const editorRef = useRef<TiptapEditor | null>(null)
  const titleRef = useRef(title)
  const saveTimer = useRef<number | undefined>(undefined)
  const findInputRef = useRef<HTMLInputElement>(null)

  titleRef.current = title

  const save = useCallback(async () => {
    const note = {
      title: titleRef.current.trim() || '无标题便笺',
      html: editorRef.current?.getHTML() ?? '',
      updatedAt: Date.now(),
    }
    try {
      await saveNote(note)
      setSaved(true)
    } catch (error) {
      console.error('save failed', error)
    }
  }, [])

  const scheduleSave = useCallback(() => {
    setSaved(false)
    window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => void save(), 500)
  }, [save])

  const flushSave = useCallback(() => {
    window.clearTimeout(saveTimer.current)
    void save()
  }, [save])

  useEffect(() => {
    return () => window.clearTimeout(saveTimer.current)
  }, [])

  const handleReady = useCallback((editor: TiptapEditor | null) => {
    editorRef.current = editor
  }, [])

  const runSearch = useCallback((value: string, index = 0) => {
    const editor = editorRef.current
    if (!editor) return
    const matches = findMatches(editor, value)
    const active = matches.length
      ? Math.min(Math.max(index, 0), matches.length - 1)
      : 0
    setFindList(matches)
    setFindIndex(active)
    setSearch(editor, matches, active)
    if (matches.length) scrollToMatch(editor, matches[active])
  }, [])

  const closeFind = useCallback(() => {
    setFindOpen(false)
    setFindQuery('')
    setFindList([])
    setFindIndex(0)
    const editor = editorRef.current
    if (editor) {
      clearSearch(editor)
      editor.commands.focus()
    }
  }, [])

  const stepFind = useCallback((delta: number) => {
    const editor = editorRef.current
    if (!editor || !findQuery) return
    const matches = findMatches(editor, findQuery)
    if (!matches.length) {
      setFindList([])
      setFindIndex(0)
      setSearch(editor, [], 0)
      return
    }
    const next = (findIndex + delta + matches.length) % matches.length
    setFindList(matches)
    setFindIndex(next)
    setSearch(editor, matches, next)
    scrollToMatch(editor, matches[next])
  }, [findQuery, findIndex])

  const handleChange = useCallback((_html: string, images: number) => {
    setImageCount(images)
    scheduleSave()

    if (findOpen && findQuery) {
      window.setTimeout(() => {
        const editor = editorRef.current
        if (!editor) return
        const matches = findMatches(editor, findQuery)
        setFindList(matches)
        setFindIndex(0)
        setSearch(editor, matches, 0)
      }, 0)
    }
  }, [scheduleSave, findOpen, findQuery])

  const handleSelection = useCallback((info: SelectionInfo) => {
    setSelection(info)
  }, [])

  const openMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault()
    setMenu({ x: event.clientX, y: event.clientY })
  }, [])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    document.addEventListener('click', close)
    document.addEventListener('keydown', onKey)
    document.addEventListener('scroll', close, true)
    return () => {
      document.removeEventListener('click', close)
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('scroll', close, true)
    }
  }, [menu])

  useEffect(() => {
    if (!findOpen) return
    const frame = requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [findOpen])

  useEffect(() => {
    if (!findOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        document.activeElement !== findInputRef.current
      ) {
        event.preventDefault()
        closeFind()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [findOpen, closeFind])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      const key = event.key.toLowerCase()

      if (key === 'f') {
        event.preventDefault()
        setFindOpen(true)
        requestAnimationFrame(() => {
          findInputRef.current?.focus()
          findInputRef.current?.select()
        })
        return
      }

      if (key === '0') {
        event.preventDefault()
        setZoom(1)
        return
      }

      if (key === '=' || key === '+') {
        event.preventDefault()
        setZoom(value => clampZoom(value + 0.1))
        return
      }

      if (key === '-') {
        event.preventDefault()
        setZoom(value => clampZoom(value - 0.1))
      }
    }

    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])

  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      setZoom(value => clampZoom(value + (event.deltaY < 0 ? 0.1 : -0.1)))
    }

    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [])

  const status = selection.text
    ? selection.images
      ? `已选中 ${selection.images} 张图片和文字`
      : '已选中文字'
    : selection.images
      ? `已选中 ${selection.images} 张图片`
      : saved
        ? '已保存'
        : '保存中…'

  const copyNow = () => {
    if (editorRef.current) {
      void copySelection(editorRef.current).catch(error => console.error(error))
    }
  }

  const selectAll = () => {
    editorRef.current?.chain().focus().selectAll().run()
  }

  return (
    <div className="app">
      <header className="titlebar">
        <span className="doc-icon" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
            <path d="M4 1.8h4.6L12.2 5.4v8.8H4z" />
            <path d="M8.5 1.9v3.6h3.6" />
          </svg>
        </span>
        <input
          className="title-input"
          value={title}
          onChange={event => {
            setTitle(event.target.value)
            scheduleSave()
          }}
          onBlur={flushSave}
          onKeyDown={event => {
            if (event.key === 'Enter') event.currentTarget.blur()
          }}
          placeholder="无标题便笺"
          aria-label="便笺标题"
          spellCheck={false}
        />
        <span className="grow" />

        <button
          className="icon-btn"
          type="button"
          aria-pressed={wrap}
          aria-label="自动换行"
          title="自动换行"
          onClick={() => setWrap(value => !value)}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.2 4h11.6M2.2 8h8.2a2.6 2.6 0 1 1 0 5.2H8" />
            <path d="M9.7 11.4 8.2 13.2l1.5 1.6" />
          </svg>
        </button>

        <div className="zoom" role="group" aria-label="缩放">
          <button type="button" aria-label="缩小" onClick={() => setZoom(value => clampZoom(value - 0.1))}>−</button>
          <span>{Math.round(zoom * 100)}%</span>
          <button type="button" aria-label="放大" onClick={() => setZoom(value => clampZoom(value + 0.1))}>+</button>
        </div>
      </header>

      <Editor
        initialHtml={initial.html}
        zoom={zoom}
        wrap={wrap}
        onReady={handleReady}
        onChange={handleChange}
        onSelection={handleSelection}
        onContextMenu={openMenu}
      />

      <footer className="statusbar">
        <span>{status}</span>
        <span>{imageCount} 张图片</span>
      </footer>

      {findOpen && (
        <div className="find-bar" role="search">
          <input
            ref={findInputRef}
            value={findQuery}
            onChange={event => {
              setFindQuery(event.target.value)
              runSearch(event.target.value, 0)
            }}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                stepFind(event.shiftKey ? -1 : 1)
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                closeFind()
              }
            }}
            placeholder="查找"
            aria-label="查找"
            spellCheck={false}
          />
          <span className="find-count">
            {findQuery
              ? findList.length
                ? `${findIndex + 1}/${findList.length}`
                : '无结果'
              : ''}
          </span>
          <button
            className="find-btn"
            type="button"
            aria-label="上一个"
            title="上一个 (Shift+Enter)"
            disabled={!findList.length}
            onMouseDown={event => event.preventDefault()}
            onClick={() => stepFind(-1)}
          >
            ↑
          </button>
          <button
            className="find-btn"
            type="button"
            aria-label="下一个"
            title="下一个 (Enter)"
            disabled={!findList.length}
            onMouseDown={event => event.preventDefault()}
            onClick={() => stepFind(1)}
          >
            ↓
          </button>
          <button
            className="find-btn find-close"
            type="button"
            aria-label="关闭查找"
            title="关闭 (Esc)"
            onMouseDown={event => event.preventDefault()}
            onClick={closeFind}
          >
            ×
          </button>
        </div>
      )}

      {menu && (
        <div
          className="context-menu"
          role="menu"
          style={{
            left: Math.min(menu.x, window.innerWidth - 200),
            top: Math.min(menu.y, window.innerHeight - 92),
          }}
        >
          <button
            className="ctx-item"
            type="button"
            role="menuitem"
            disabled={!selection.text && !selection.images}
            onClick={() => {
              setMenu(null)
              copyNow()
            }}
          >
            复制<span>Ctrl+C</span>
          </button>
          <div className="ctx-sep" />
          <button
            className="ctx-item"
            type="button"
            role="menuitem"
            onClick={() => {
              setMenu(null)
              selectAll()
            }}
          >
            全选<span>Ctrl+A</span>
          </button>
        </div>
      )}
    </div>
  )
}
