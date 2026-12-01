import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { Button, Glass } from 'glisse'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { TuningPanel } from './GlassTuningPanel'
import { deskStyle, glassStyle, useGlassTuning } from './glass-tuning'
import { Editor } from './Editor'
import type { SelectionInfo } from './editor-utils'
import { copySelection } from './clipboard'
import { clearSearch, findMatches, scrollToMatch, setSearch } from './search'
import type { SearchMatch } from './search'
import { DEFAULT_NAME, openNoteFile, saveNoteFile } from './file'

type FileRef = { path: string; name: string }

const clampZoom = (value: number) =>
  Math.min(1.5, Math.max(0.8, Math.round(value * 10) / 10))

export default function App() {
  return <Notepad />
}

function Notepad() {
  const [file, setFile] = useState<FileRef | null>(null)
  const [imageCount, setImageCount] = useState(0)
  const [selection, setSelection] = useState<SelectionInfo>({ text: false, images: 0 })
  const [zoom, setZoom] = useState(1)
  const [wrap, setWrap] = useState(true)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findList, setFindList] = useState<SearchMatch[]>([])
  const [findIndex, setFindIndex] = useState(0)
  const [debugOpen, setDebugOpen] = useState(false)
  const { tuning, setTuning, reset } = useGlassTuning()
  const glass = glassStyle(tuning)
  const glassKey = [tuning.bend, tuning.dispersion, tuning.rimShine, tuning.blur, tuning.edge].join('-')

  const editorRef = useRef<TiptapEditor | null>(null)
  const findInputRef = useRef<HTMLInputElement>(null)

  const openFile = useCallback(async () => {
    try {
      const note = await openNoteFile()
      const editor = editorRef.current
      if (!note || !editor) return
      editor.commands.setContent(note.content, { emitUpdate: true })
      editor.commands.focus()
      setFile({ path: note.path, name: note.name })
    } catch (error) {
      console.error('open failed', error)
      window.alert(`打开失败：${String(error)}`)
    }
  }, [])

  const saveFile = useCallback(async () => {
    const editor = editorRef.current
    if (!editor) return
    try {
      const path = await saveNoteFile(
        editor.getHTML(),
        file?.path ?? null,
        file?.name ?? DEFAULT_NAME,
      )
      if (path) {
        setFile({ path, name: path.split(/[\\/]/).pop() ?? DEFAULT_NAME })
      }
    } catch (error) {
      console.error('save failed', error)
      window.alert(`保存失败：${String(error)}`)
    }
  }, [file?.path, file?.name])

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
  }, [findOpen, findQuery])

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

      if (key === 's') {
        event.preventDefault()
        void saveFile()
        return
      }

      if (key === 'o') {
        event.preventDefault()
        void openFile()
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
  }, [saveFile, openFile])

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
      : ''

  const copyNow = () => {
    if (editorRef.current) {
      void copySelection(editorRef.current).catch(error => console.error(error))
    }
  }

  const selectAll = () => {
    editorRef.current?.chain().focus().selectAll().run()
  }

  return (
    <div className="app" style={deskStyle(tuning)}>
      <header className="titlebar">
        <Glass key={`title-${glassKey}`} variant="regular" className="title-glass" style={glass}>
          <span className="doc-icon" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 1.8h4.6L12.2 5.4v8.8H4z" />
              <path d="M8.5 1.9v3.6h3.6" />
            </svg>
          </span>
          <span
            className={`title-input title-name${file ? '' : ' is-new'}`}
            title={file?.path ?? DEFAULT_NAME}
          >
            {file?.name ?? DEFAULT_NAME}
          </span>
        </Glass>
        <span className="grow" />

        <Button
          key={`open-${glassKey}`}
          size="md"
          style={glass}
          aria-label="打开"
          title="打开 (Ctrl+O)"
          onClick={() => void openFile()}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
              <path d="M1.8 4.3a1 1 0 0 1 1-1h3l1.4 1.6h5a1 1 0 0 1 1 1V6H1.8z" />
              <path d="M1.8 6h12.4l-1.3 6.1a1 1 0 0 1-1 .8H3.1a1 1 0 0 1-1-.8z" />
            </svg>
          }
        />
        <Button
          key={`save-${glassKey}`}
          size="md"
          style={glass}
          aria-label="保存"
          title="保存 (Ctrl+S)"
          onClick={() => void saveFile()}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.8 2.8h8.2l2.2 2.2v8.2H2.8z" />
              <path d="M5 2.8h4.6v3H5zM4.9 9.3h6.2v3.9H4.9z" />
            </svg>
          }
        />

        <Button
          key={`wrap-${glassKey}`}
          size="md"
          style={{ ...glass, color: wrap ? 'var(--accent)' : undefined }}
          aria-pressed={wrap}
          aria-label="自动换行"
          title="自动换行"
          onClick={() => setWrap(value => !value)}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.2 4h11.6M2.2 8h8.2a2.6 2.6 0 1 1 0 5.2H8" />
              <path d="M9.7 11.4 8.2 13.2l1.5 1.6" />
            </svg>
          }
        />
        <Button
          key={`minus-${glassKey}`}
          size="md"
          style={glass}
          aria-label="缩小"
          title="缩小 (Ctrl+-)"
          onClick={() => setZoom(value => clampZoom(value - 0.1))}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M3.5 8h9" />
            </svg>
          }
        />
        <Button
          key={`plus-${glassKey}`}
          size="md"
          style={glass}
          aria-label="放大"
          title="放大 (Ctrl++)"
          onClick={() => setZoom(value => clampZoom(value + 0.1))}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M3.5 8h9M8 3.5v9" />
            </svg>
          }
        />
        <Button
          key={`tune-${glassKey}`}
          size="md"
          style={glass}
          aria-label="玻璃效果调试"
          title="玻璃效果调试"
          aria-expanded={debugOpen}
          onClick={() => setDebugOpen(value => !value)}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
              <path d="M2.5 4.5h3M9.5 4.5h4M2.5 8h6M12.5 8h1M2.5 11.5h1.5M7 11.5h6.5" />
              <circle cx="7.5" cy="4.5" r="1.6" />
              <circle cx="10.5" cy="8" r="1.6" />
              <circle cx="5" cy="11.5" r="1.6" />
            </svg>
          }
        />
      </header>

      <Editor
        zoom={zoom}
        wrap={wrap}
        onReady={handleReady}
        onChange={handleChange}
        onSelection={handleSelection}
        onContextMenu={openMenu}
      />

      <footer className="statusbar">
        <span className="status-text">{status}</span>
        <Glass key={`count-${glassKey}`} variant="regular" className="status-glass" style={glass}>
          {imageCount} 张图片
        </Glass>
      </footer>

      {debugOpen && (
        <TuningPanel
          tuning={tuning}
          onChange={patch => setTuning(value => ({ ...value, ...patch }))}
          onReset={reset}
          onClose={() => setDebugOpen(false)}
        />
      )}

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
