import { useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { Button, Glass, SearchField, Toolbar, ToolbarTitle } from 'glisse'
import type { Editor as TiptapEditor } from '@tiptap/core'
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

/** The magnifier, at the size the search field draws it, collapsed or open. */
function MagnifierIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      aria-hidden="true"
      style={{ width: 16, height: 16, display: 'block' }}
    >
      <circle cx="7" cy="7.25" r="4.6" />
      <path d="m10.4 10.65 3.1 3.1" />
    </svg>
  )
}

function Notepad() {
  const [file, setFile] = useState<FileRef | null>(null)
  const [selection, setSelection] = useState<SelectionInfo>({ text: false, chars: 0, images: 0 })
  const [editorFocused, setEditorFocused] = useState(true)
  const [zoom, setZoom] = useState(1)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findLeaving, setFindLeaving] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findList, setFindList] = useState<SearchMatch[]>([])
  const [findIndex, setFindIndex] = useState(0)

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
    setFindLeaving(true)
    setFindQuery('')
    setFindList([])
    setFindIndex(0)
    const editor = editorRef.current
    if (editor) {
      clearSearch(editor)
      editor.commands.focus()
    }
  }, [])

  const openFind = useCallback(() => {
    setFindLeaving(false)
    setFindOpen(true)
  }, [])

  useEffect(() => {
    if (!findLeaving) return
    const timer = window.setTimeout(() => {
      setFindLeaving(false)
      setFindOpen(false)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [findLeaving])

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

  const handleChange = useCallback(() => {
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

  const hasSelection = editorFocused && (selection.chars > 0 || selection.images > 0)
  const selectionLabel = hasSelection
    ? `选中 ${[
        selection.chars > 0 ? `${selection.chars} 个字符` : '',
        selection.images > 0 ? `${selection.images} 张图片` : '',
      ]
        .filter(Boolean)
        .join(' · ')}`
    : ''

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
        openFind()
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
  }, [saveFile, openFile, openFind])

  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return
      event.preventDefault()
      setZoom(value => clampZoom(value + (event.deltaY < 0 ? 0.1 : -0.1)))
    }

    window.addEventListener('wheel', onWheel, { passive: false })
    return () => window.removeEventListener('wheel', onWheel)
  }, [])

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
      <div className="topbar">
        <Toolbar
          className="top-toolbar"
          items={[
            [
              {
                label: '打开 (Ctrl+O)',
                icon: (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M1.8 4.3a1 1 0 0 1 1-1h3l1.4 1.6h5a1 1 0 0 1 1 1V6H1.8z" />
                    <path d="M1.8 6h12.4l-1.3 6.1a1 1 0 0 1-1 .8H3.1a1 1 0 0 1-1-.8z" />
                  </svg>
                ),
                onSelect: () => void openFile(),
              },
              {
                label: '保存 (Ctrl+S)',
                icon: (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M2.8 2.8h8.2l2.2 2.2v8.2H2.8z" />
                    <path d="M5 2.8h4.6v3H5zM4.9 9.3h6.2v3.9H4.9z" />
                  </svg>
                ),
                onSelect: () => void saveFile(),
              },
            ],
            <ToolbarTitle
              key="title"
              title={file?.name ?? DEFAULT_NAME}
              subtitle={file ? undefined : '未保存'}
            />,
            findOpen || findLeaving ? (
              <div className={`find-bar${findLeaving ? ' is-leaving' : ''}`} role="search">
                <SearchField
                  ref={findInputRef}
                  size="md"
                  className={`find-field${findLeaving ? ' is-leaving' : ''}`}
                  value={findQuery}
                  onValueChange={value => {
                    setFindQuery(value)
                    runSearch(value, 0)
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
                  placeholder=""
                  aria-label="查找"
                  spellCheck={false}
                  clearable={false}
                  icon={<MagnifierIcon />}
                  trailing={
                    <>
                      <span className="find-count">
                        {findQuery
                          ? findList.length
                            ? `${findIndex + 1}/${findList.length}`
                            : '无结果'
                          : ''}
                      </span>
                    </>
                  }
                />
                <Button
                  className="find-close-btn"
                  size="md"
                  variant="filled"
                  tint="rgba(255, 59, 48, 0.75)"
                  aria-label="关闭查找"
                  title="关闭 (Esc)"
                  onClick={closeFind}
                  icon={
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                      <path d="m4 4 8 8M12 4l-8 8" />
                    </svg>
                  }
                />
              </div>
            ) : [
              {
                label: '查找 (Ctrl+F)',
                icon: (
                  <span className="find-magnifier">
                    <MagnifierIcon />
                  </span>
                ),
                onSelect: openFind,
              },
            ],
          ]}
        />
        <div className="zoom-cluster">
        <Button
          size="md"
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
          size="md"
          aria-label="放大"
          title="放大 (Ctrl++)"
          onClick={() => setZoom(value => clampZoom(value + 0.1))}
          icon={
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M3.5 8h9M8 3.5v9" />
            </svg>
          }
        />
        </div>
      </div>

      <Editor
        zoom={zoom}
        onReady={handleReady}
        onChange={handleChange}
        onSelection={handleSelection}
        onFocusChange={setEditorFocused}
        onContextMenu={openMenu}
      />

      {hasSelection && (
        <Glass variant="regular" className="selection-pill">
          {selectionLabel}
        </Glass>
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
