import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { EditorContent, useEditor } from '@tiptap/react'
import { TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { Button } from 'glisse'
import {
  SelectableImage,
  SelectedImages,
  imagePosFromDom,
  selectedImagePositions,
  selectedImagesKey,
  setImageSelection,
} from './extensions'
import { SearchHighlight } from './search'
import { selectionInfo } from './editor-utils'
import type { SelectionInfo } from './editor-utils'
import { imageFileToDataUrl, isImageFile } from './image'
import { copySelection, isTauri } from './clipboard'
import { listen } from '@tauri-apps/api/event'

type Props = {
  zoom: number
  onReady: (editor: TiptapEditor | null) => void
  onChange: () => void
  onSelection: (info: SelectionInfo) => void
  onFocusChange: (focused: boolean) => void
}

const extensions = [
  StarterKit.configure({
    blockquote: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    underline: false,
  }),
  SelectableImage,
  SelectedImages,
  SearchHighlight,
]

export function Editor({
  zoom,
  onReady,
  onChange,
  onSelection,
  onFocusChange,
}: Props) {
  const editorRef = useRef<TiptapEditor | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const onReadyRef = useRef(onReady)
  const onChangeRef = useRef(onChange)
  const onSelectionRef = useRef(onSelection)
  const onFocusChangeRef = useRef(onFocusChange)
  const [previewSrc, setPreviewSrc] = useState<string | null>(null)

  const closePreview = useCallback(() => {
    setPreviewSrc(null)
    editorRef.current?.commands.focus()
  }, [])

  onReadyRef.current = onReady
  onChangeRef.current = onChange
  onSelectionRef.current = onSelection
  onFocusChangeRef.current = onFocusChange

  const insertImages = useCallback(async (files: File[]) => {
    const editor = editorRef.current
    if (!editor) return
    const images = files.filter(isImageFile)
    if (!images.length) return
    const urls = await Promise.all(images.map(imageFileToDataUrl))
    const content = urls.map(src => ({ type: 'image', attrs: { src } }))
    editor.chain().focus().insertContent(content).run()
  }, [])

  const editor = useEditor(
    {
      extensions,
      content: '',
      autofocus: true,
      editorProps: {
        handlePaste(_view, event) {
          const data = event.clipboardData
          if (!data) return false
          const files = Array.from(data.files).filter(isImageFile)
          if (!files.length) {
            for (const item of Array.from(data.items)) {
              if (item.kind === 'file' && item.type.startsWith('image/')) {
                const file = item.getAsFile()
                if (file) files.push(file)
              }
            }
          }
          if (!files.length) return false
          event.preventDefault()
          void insertImages(files)
          return true
        },
        handleDrop(_view, event) {
          const files = Array.from(event.dataTransfer?.files ?? []).filter(isImageFile)
          if (!files.length) return false
          event.preventDefault()
          void insertImages(files)
          return true
        },
      },
      onUpdate({ editor }) {
        onChangeRef.current()
        onSelectionRef.current(selectionInfo(editor))
      },
      onSelectionUpdate({ editor }) {
        onSelectionRef.current(selectionInfo(editor))
      },
      onFocus() {
        onFocusChangeRef.current(true)
      },
      onBlur() {
        onFocusChangeRef.current(false)
      },
    },
    [],
  )

  useEffect(() => {
    editorRef.current = editor
    onReadyRef.current(editor)
    if (import.meta.env.DEV) window.__desknote = editor
    if (editor) {
      onChangeRef.current()
      onSelectionRef.current(selectionInfo(editor))
    }
    return () => {
      if (editorRef.current === editor) editorRef.current = null
      if (import.meta.env.DEV) window.__desknote = null
      onReadyRef.current(null)
    }
  }, [editor])

  useEffect(() => {
    const handler = (event: ClipboardEvent) => {
      const ed = editorRef.current
      if (!ed || !ed.view.hasFocus()) return
      const custom = selectedImagePositions(ed.state)
      if (!custom.length && ed.state.selection.empty) return
      event.preventDefault()
      void copySelection(ed).catch(error => console.error('copy failed', error))
    }
    document.addEventListener('copy', handler)
    return () => document.removeEventListener('copy', handler)
  }, [])

  // 全局快捷键在便笺里按下时，等同于复制当前选区
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen('desknote-copy', () => {
      const ed = editorRef.current
      if (ed) void copySelection(ed).catch(error => console.error('copy failed', error))
    }).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
  }, [])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const ed = editorRef.current
      if (!ed || !ed.view.hasFocus()) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        ed.chain().focus().selectAll().run()
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [])

  useEffect(() => {
    const ed = editor
    const root = scrollRef.current
    if (!ed || !root) return

    const marquee = document.createElement('div')
    marquee.className = 'image-marquee'
    document.body.appendChild(marquee)

    let anchor: number | null = null
    let cancelDrag: (() => void) | null = null

    const clampPoint = (x: number, y: number) => {
      const box = ed.view.dom.getBoundingClientRect()
      return {
        left: Math.min(Math.max(x, box.left + 1), box.right - 1),
        top: Math.min(Math.max(y, box.top + 1), box.bottom - 1),
      }
    }

    const imagesInRect = (rect: DOMRect | { left: number; top: number; right: number; bottom: number }) =>
      Array.from(root.querySelectorAll<HTMLElement>('.image-node')).filter(el => {
        const r = el.getBoundingClientRect()
        return (
          r.right >= rect.left &&
          r.left <= rect.right &&
          r.bottom >= rect.top &&
          r.top <= rect.bottom
        )
      })

    const imagePositionsIn = (els: HTMLElement[]) =>
      els
        .map(el => imagePosFromDom(ed, el))
        .filter((pos): pos is number => pos !== null)

    const applyImageClick = (pos: number, event: MouseEvent) => {
      const current = selectedImagePositions(ed.state)
      let next: number[]

      if (event.ctrlKey || event.metaKey) {
        next = current.includes(pos)
          ? current.filter(item => item !== pos)
          : [...current, pos]
        anchor = pos
      } else if (
        event.shiftKey &&
        current.length > 0 &&
        anchor !== null &&
        current.includes(anchor)
      ) {
        const all: number[] = []
        ed.state.doc.descendants((node, position) => {
          if (node.type.name === 'image') all.push(position)
        })
        const a = all.indexOf(anchor)
        const b = all.indexOf(pos)
        const range = a >= 0 && b >= 0
          ? all.slice(Math.min(a, b), Math.max(a, b) + 1)
          : [pos]
        next = Array.from(new Set([...current, ...range]))
      } else {
        next = [pos]
        anchor = pos
      }

      setImageSelection(ed, next)
      onSelectionRef.current(selectionInfo(ed))
    }

    const placeCaret = (x: number, y: number) => {
      const hit = ed.view.posAtCoords(clampPoint(x, y))
      if (!hit) return
      const selection = TextSelection.near(ed.state.doc.resolve(hit.pos))
      const tr = ed.state.tr
        .setMeta(selectedImagesKey, new Set<number>())
        .setSelection(selection)
      ed.view.dispatch(tr)
      ed.view.focus()
      onSelectionRef.current(selectionInfo(ed))
    }

    const applyRange = (
      start: { x: number; y: number },
      end: { x: number; y: number },
    ) => {
      const doc = ed.state.doc
      const rect = {
        left: Math.min(start.x, end.x),
        top: Math.min(start.y, end.y),
        right: Math.max(start.x, end.x),
        bottom: Math.max(start.y, end.y),
      }

      // 用矩形自身的左上/右下角取位置：拖动起止点会被吸附到离它最近的一行，
      // 两个端点都落在文字下方时文字就漏选了，拖动方向不同结果也不同
      const a = ed.view.posAtCoords(clampPoint(rect.left, rect.top))
      const b = ed.view.posAtCoords(clampPoint(rect.right, rect.bottom))
      if (!a && !b) return

      let from = a?.pos ?? b!.pos
      let to = b?.pos ?? a!.pos
      if (from > to) [from, to] = [to, from]

      // 框到的图片也并进来，避免坐标正好落在图片内部时选不中
      for (const pos of imagePositionsIn(imagesInRect(rect))) {
        const node = doc.nodeAt(pos)
        if (!node) continue
        from = Math.min(from, pos)
        to = Math.max(to, pos + node.nodeSize)
      }

      const safeFrom = Math.min(Math.max(from, 0), doc.content.size)
      const safeTo = Math.min(Math.max(to, 0), doc.content.size)

      try {
        const selection = TextSelection.create(doc, safeFrom, safeTo)
        ed.view.dispatch(ed.state.tr.setSelection(selection))
        ed.view.focus()
        onSelectionRef.current(selectionInfo(ed))
      } catch {
        // 端点落在图片内部时无法构造文本选区，退回光标
        placeCaret(end.x, end.y)
      }
    }

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return

      const target = event.target as HTMLElement
      // 大图浮层盖在编辑区上面，别让它触发编辑器的点击/选字逻辑
      if (target.closest('.image-preview')) return
      const imageEl = target.closest('.image-node') as HTMLElement | null
      const startedOnText = !!target.closest('p') && !imageEl

      if (!startedOnText) {
        event.preventDefault()
        event.stopPropagation()
      }

      const start = { x: event.clientX, y: event.clientY }
      let last = { x: start.x, y: start.y }
      let dragging = false
      let sawImage = false

      const rectNow = () => ({
        left: Math.min(start.x, last.x),
        top: Math.min(start.y, last.y),
        right: Math.max(start.x, last.x),
        bottom: Math.max(start.y, last.y),
      })

      const onMove = (move: MouseEvent) => {
        last = { x: move.clientX, y: move.clientY }
        if (!dragging && Math.hypot(last.x - start.x, last.y - start.y) < 4) return
        dragging = true

        const rect = rectNow()
        if (startedOnText && !sawImage) {
          sawImage = imagesInRect(rect).length > 0
          if (!sawImage) return
        }

        marquee.style.display = 'block'
        marquee.style.left = `${rect.left}px`
        marquee.style.top = `${rect.top}px`
        marquee.style.width = `${Math.max(1, rect.right - rect.left)}px`
        marquee.style.height = `${Math.max(1, rect.bottom - rect.top)}px`
      }

      const onUp = (up: MouseEvent) => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        cancelDrag = null
        marquee.style.display = 'none'

        if (!dragging) {
          if (imageEl) {
            const pos = imagePosFromDom(ed, imageEl)
            if (pos !== null) {
              if (event.ctrlKey || event.metaKey || event.shiftKey) {
                applyImageClick(pos, event)
              } else {
                // 单击缩略图查看大图，光标留在点击处，关掉浮层后接着编辑
                placeCaret(start.x, start.y)
                setPreviewSrc(
                  (imageEl.querySelector('img') as HTMLImageElement | null)?.src ??
                    null,
                )
              }
            }
          } else if (!startedOnText) {
            placeCaret(start.x, start.y)
          }
          return
        }

        const rect = {
          left: Math.min(start.x, up.clientX),
          top: Math.min(start.y, up.clientY),
          right: Math.max(start.x, up.clientX),
          bottom: Math.max(start.y, up.clientY),
        }

        // 从文字开始、但没碰到任何图片：保留浏览器原生文字选区
        if (startedOnText && imagesInRect(rect).length === 0) return

        applyRange(start, { x: up.clientX, y: up.clientY })
      }

      cancelDrag?.()
      cancelDrag = () => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
      }
      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
    }

    root.addEventListener('mousedown', onMouseDown, true)

    return () => {
      root.removeEventListener('mousedown', onMouseDown, true)
      cancelDrag?.()
      marquee.remove()
    }
  }, [editor])

  return (
    <div
      ref={scrollRef}
      className="editor-scroll"
      style={{ '--editor-zoom': zoom } as CSSProperties}
    >
      <div className="editor-page">
        <EditorContent editor={editor} />
      </div>

      {previewSrc && <ImageViewer src={previewSrc} onClose={closePreview} />}
    </div>
  )
}

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const clampScale = (value: number) =>
  Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))

function ImageViewer({ src, onClose }: { src: string; onClose: () => void }) {
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const overlayRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(
    null,
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])

  // React 的 onWheel 是 passive 的，preventDefault 拦不住，自己挂原生监听
  useEffect(() => {
    const el = overlayRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      setScale(value => clampScale(value * (event.deltaY < 0 ? 1.1 : 1 / 1.1)))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  return (
    <div
      ref={overlayRef}
      className="image-preview"
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      tabIndex={-1}
      autoFocus
      onClick={event => {
        // 点背景才收起，图片本身是“正在查看”的对象
        if (event.target === event.currentTarget) onClose()
      }}
      onMouseDown={event => {
        if (event.button !== 0 || !(event.target instanceof HTMLImageElement)) return
        dragRef.current = {
          x: event.clientX,
          y: event.clientY,
          ox: offset.x,
          oy: offset.y,
        }
        event.preventDefault()
      }}
      onMouseMove={event => {
        const drag = dragRef.current
        if (!drag) return
        if (!(event.buttons & 1)) {
          dragRef.current = null
          return
        }
        setOffset({
          x: drag.ox + event.clientX - drag.x,
          y: drag.oy + event.clientY - drag.y,
        })
      }}
      onMouseUp={() => {
        dragRef.current = null
      }}
      onMouseLeave={() => {
        dragRef.current = null
      }}
    >
      <img
        src={src}
        alt=""
        draggable={false}
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
        }}
      />
      {/* 直接复用顶栏的排布和按钮尺寸，位置和便笺里的完全一致 */}
      <div className="topbar image-preview-bar">
        <div className="top-toolbar" />
        <div className="zoom-cluster">
          <Button
            size="md"
            aria-label="缩小"
            title="缩小"
            onClick={() => setScale(value => clampScale(value / 1.1))}
            icon={
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M3.5 8h9" />
              </svg>
            }
          />
          <Button
            size="md"
            aria-label="放大"
            title="放大"
            onClick={() => setScale(value => clampScale(value * 1.1))}
            icon={
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M3.5 8h9M8 3.5v9" />
              </svg>
            }
          />
        </div>
        <Button
          className="image-preview-close"
          variant="filled"
          tint="rgba(255, 59, 48, 0.75)"
          aria-label="关闭"
          title="关闭 (Esc)"
          onClick={onClose}
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          }
        />
      </div>
    </div>
  )
}
