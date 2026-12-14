import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { EditorContent, useEditor } from '@tiptap/react'
import { TextSelection } from '@tiptap/pm/state'
import { invoke } from '@tauri-apps/api/core'
import StarterKit from '@tiptap/starter-kit'
import HardBreak from '@tiptap/extension-hard-break'
import { Button, ContextMenu } from 'glisse'
import { DrawSurface, PEN_BY_ID, PENS, Toolbar, toPng, useDrawing } from 'drawesome'
import type { Stroke, ToolId, ToolState } from 'drawesome'
import 'drawesome/styles.css'
import {
  AutoAdded,
  FileAttachment,
  LineMarks,
  SelectableImage,
  SelectedImages,
  UploadProgress,
  excludeTextRange,
  extraTextRanges,
  imagePosFromDom,
  mergeTextRanges,
  selectedImagePositions,
  selectedImagesKey,
  setImageSelection,
  setUploadProgress,
  clearUploadProgress,
} from './extensions'
import { SearchHighlight } from './search'
import { selectionInfo } from './editor-utils'
import type { SelectionInfo } from './editor-utils'
import { attachmentRef, fileToDataUrl, imageSrc, isImageFile } from './image'
import { findFile, rememberFile } from './file-cache'
import type { StoredFileRef } from './file-cache'
import { loadReferenceAttachments } from './settings'
import { beginPending, endPending, failPending } from './pending'
import { consumePendingCut, copyImage, copySelection, cutSelection, isTauri } from './clipboard'
import type { ClipboardPayload } from './clipboard'
import { listen, TauriEvent } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

type Props = {
  zoom: number
  onReady: (editor: TiptapEditor | null) => void
  onChange: () => void
  onSelection: (info: SelectionInfo) => void
  onFocusChange: (focused: boolean) => void
}

// 粘贴/拖入的文件占位键要跨多次插入保持唯一
let pasteSeq = 0

// 图片要整份解码显示，仍限制在 50 MB；其他文件可以到 1 GB
const IMAGE_LIMIT = 50 * 1024 * 1024
const FILE_LIMIT = 1024 * 1024 * 1024
// 大文件按块传给后端，整份编码成 data URI 会先撑爆前端内存
const UPLOAD_CHUNK = 8 * 1024 * 1024

async function uploadFile(
  file: File,
  token: string,
  onProgress?: (ratio: number) => void,
): Promise<string> {
  const id = await invoke<number>('begin_upload', { token })
  try {
    for (let offset = 0; offset < file.size; offset += UPLOAD_CHUNK) {
      const url = await fileToDataUrl(file.slice(offset, offset + UPLOAD_CHUNK))
      await invoke('append_upload', { id, data: url.slice(url.indexOf(',') + 1) })
      onProgress?.(Math.min(1, (offset + UPLOAD_CHUNK) / file.size))
    }
    const stored = await invoke<{ key: string }>('finish_upload', { id })
    return stored.key
  } catch (error) {
    void invoke('abort_upload', { id }).catch(() => {})
    throw error
  }
}

const extensions = [
  StarterKit.configure({
    blockquote: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    heading: false,
    hardBreak: false,
    horizontalRule: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    underline: false,
  }),
  HardBreak.extend({
    renderHTML({ HTMLAttributes }) {
      return ['span', { class: 'hard-break' }, ['br', HTMLAttributes]]
    },
  }),
  SelectableImage,
  FileAttachment,
  SelectedImages,
  AutoAdded,
  LineMarks,
  SearchHighlight,
  UploadProgress,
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
  const [preview, setPreview] = useState<{ src: string; pos: number } | null>(null)

  const closePreview = useCallback(() => {
    setPreview(null)
    editorRef.current?.commands.focus()
  }, [])

  // 大图浮层里左右方向键切到便笺里的上一张/下一张图片
  const shiftPreview = useCallback((step: number) => {
    const ed = editorRef.current
    setPreview(current => {
      if (!ed || !current) return current
      const positions: number[] = []
      ed.state.doc.descendants((node, pos) => {
        if (node.type.name === 'image') positions.push(pos)
      })
      const index = positions.indexOf(current.pos)
      const pos = positions[index + step]
      const src = pos === undefined ? null : ed.state.doc.nodeAt(pos)?.attrs.src
      return index >= 0 && src ? { src, pos } : current
    })
  }, [])

  // 编辑后把标注合成进新图，和粘贴进来的图片一样存进附件缓存
  const savePreview = async (src: string) => {
    if (!editorRef.current || !preview) return
    const commit = (stored: string) => {
      const editor = editorRef.current
      const node = editor?.state.doc.nodeAt(preview.pos)
      if (editor && node?.type.name === 'image') {
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(preview.pos, undefined, {
            ...node.attrs,
            src: stored,
          }),
        )
      }
      setPreview(current => (current ? { ...current, src: stored } : current))
    }
    if (isTauri() && src.startsWith('data:')) {
      try {
        commit(attachmentRef(await invoke<string>('import_attachment', { data: src })))
        return
      } catch (error) {
        // 导入失败就保留 data URI，标好的图不能因为存附件出错而丢
        console.error('import image failed', error)
      }
    }
    commit(src)
  }

  onReadyRef.current = onReady
  onChangeRef.current = onChange
  onSelectionRef.current = onSelection
  onFocusChangeRef.current = onFocusChange

  const insertFiles = useCallback((files: (File | string)[]) => {
    const editor = editorRef.current
    if (!editor || !files.length) return
    const reference = isTauri() && loadReferenceAttachments()
    if (reference && files.some(file => typeof file !== 'string' && !isImageFile(file))) {
      window.alert('没有可引用的原文件路径，请从文件资源管理器拖入。')
      return
    }
    // 有文件路径时让后端处理；只拿到文件内容时再走分块导入。
    const accepted = files.filter(file =>
      typeof file === 'string' || file.size <= (isImageFile(file) ? IMAGE_LIMIT : FILE_LIMIT),
    )
    if (accepted.length < files.length) {
      window.alert('图片最大 50 MB，其他文件最大 1 GB')
    }
    if (!accepted.length) return

    // 先插入文件名占位，读取和导入放后台，大文件不会让便笺卡住
    const seq = ++pasteSeq
    const tokens = accepted.map((_, index) => `pending/paste/${seq}/${index}`)
    editor
      .chain()
      .focus()
      .insertContent(
        accepted.map((file, index) => ({
          type: 'file',
          attrs: {
            name: (typeof file === 'string' ? file.split(/[\\/]/).pop() : file.name) || '文件',
            size: typeof file === 'string' ? 0 : file.size,
            file: tokens[index],
          },
        })),
      )
      .run()
    tokens.forEach(beginPending)

    // 占位节点可能被删除或随便笺切换消失，找不到就跳过
    const findPending = (token: string) => {
      let found: number | null = null
      editorRef.current?.state.doc.descendants((node, pos) => {
        if (node.type.name === 'file' && node.attrs.file === token) {
          found = pos
          return false
        }
        return true
      })
      return found
    }

    const fill = (token: string, stored: StoredFileRef) => {
      endPending(token)
      const current = editorRef.current
      const pos = findPending(token)
      if (!current || pos === null) return
      const node = current.state.doc.nodeAt(pos)
      if (!node) return
      const tr = current.state.tr
      if (stored.type === 'image') {
        tr.replaceWith(
          pos,
          pos + node.nodeSize,
          current.schema.nodes.image.create({ src: stored.src }),
        )
      } else {
        tr.setNodeMarkup(pos, undefined, {
          ...node.attrs,
          file: stored.file,
          name: stored.name,
          mime: stored.mime,
          size: stored.size,
        })
      }
      current.view.dispatch(tr)
      clearUploadProgress(current, token)
    }

    const remove = (token: string) => {
      failPending(token)
      const current = editorRef.current
      const pos = findPending(token)
      if (!current || pos === null) return
      const node = current.state.doc.nodeAt(pos)
      if (node) {
        current.view.dispatch(current.state.tr.delete(pos, pos + node.nodeSize))
        clearUploadProgress(current, token)
      }
    }

    const fail = (token: string, error: unknown) => {
      console.error('import attachment failed', error)
      remove(token)
      window.alert(`附件导入失败：${String(error)}`)
    }

    const reportProgress = (token: string, ratio: number) => {
      const current = editorRef.current
      if (current) setUploadProgress(current, token, ratio)
    }

    for (const [index, file] of accepted.entries()) {
      const token = tokens[index]
      if (typeof file === 'string') {
        void invoke<StoredFileRef>('import_local_attachment', {
          path: file,
          reference,
          token,
        })
          .then(stored => fill(token, stored))
          .catch(error => fail(token, error))
        continue
      }
      const image = isImageFile(file)
      // 同样的文件已经导入过就直接复用，不再读一遍内容
      const cached = findFile(file.name, file.size, file.lastModified)
      if (cached) {
        fill(token, cached)
        continue
      }
      if (!isTauri()) {
        if (!image) {
          remove(token)
          console.warn('网页调试版不支持文件附件')
          continue
        }
        void fileToDataUrl(file)
          .then(src => fill(token, { type: 'image', src }))
          .catch(() => remove(token))
        continue
      }
      const imported =
        file.size > IMAGE_LIMIT
          ? uploadFile(file, token, ratio => reportProgress(token, ratio))
          : fileToDataUrl(file).then(data =>
              invoke<string>('import_attachment', { data, token }),
            )
      void imported
        .then(key => {
          const name = file.name || '文件'
          const stored: StoredFileRef = image
            ? { type: 'image', src: attachmentRef(key) }
            : { type: 'file', name, file: key, mime: file.type, size: file.size }
          rememberFile(file.name, file.size, file.lastModified, stored)
          fill(token, stored)
        })
        .catch(error => fail(token, error))
    }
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
          const files = Array.from(data.files)
          if (!files.length) {
            for (const item of Array.from(data.items)) {
              if (item.kind === 'file') {
                const file = item.getAsFile()
                if (file) files.push(file)
              }
            }
          }
          const desktop = isTauri()
          const names = files.map(file => file.name)
          // 便笺里的粘贴会消费对应的自动添加条目。
          if (desktop) {
            void invoke('note_pasted', { text: data.getData('text/plain') }).catch(() => {})
            void invoke('note_pasted_files', { names }).catch(() => {})
          }
          if (!files.length) return false
          event.preventDefault()

          const pasteFiles = async () => {
            if (desktop) {
              const payload = await invoke<ClipboardPayload | null>('paste_payload').catch(() => null)
              if (payload?.html) {
                editorRef.current?.chain().focus().insertContent(payload.html).run()
                return
              }
              if (loadReferenceAttachments()) {
                const paths = await invoke<string[] | null>('clipboard_file_paths', { names })
                if (paths?.length) {
                  insertFiles(paths)
                  return
                }
              }
              const image = files.find(file => isImageFile(file) && file.size <= IMAGE_LIMIT)
              if (image) {
                void fileToDataUrl(image)
                  .then(dataUrl => invoke('note_pasted_image', { data: dataUrl }))
                  .catch(() => {})
              }
            }
            insertFiles(files)
          }
          void pasteFiles().catch(error => window.alert(`附件导入失败：${String(error)}`))
          return true
        },
        handleDrop(_view, event) {
          const files = Array.from(event.dataTransfer?.files ?? [])
          if (!files.length) return false
          event.preventDefault()
          insertFiles(files)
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
    if (!editor || !isTauri()) return
    let disposed = false
    let stop: (() => void) | undefined
    void getCurrentWebview()
      .listen<{ paths: string[]; position: { x: number; y: number } }>(
        TauriEvent.DRAG_DROP,
        ({ payload }) => {
          if (disposed) return
          const { x, y } = payload.position
          const scale = window.devicePixelRatio
          const target = document.elementFromPoint(x / scale, y / scale)
          if (target && scrollRef.current?.contains(target)) insertFiles(payload.paths)
        },
      )
      .then(unlisten => {
        if (disposed) unlisten()
        else stop = unlisten
      })
      .catch(error => console.error('listen for file drop failed', error))
    return () => {
      disposed = true
      stop?.()
    }
  }, [editor, insertFiles])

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

  // Ctrl+X 走同一条复制管道，写进剪贴板后再删；写失败（剪贴板被占用）就不删
  useEffect(() => {
    const handler = (event: ClipboardEvent) => {
      const ed = editorRef.current
      if (!ed || !ed.view.hasFocus()) return
      const custom = selectedImagePositions(ed.state)
      if (!custom.length && ed.state.selection.empty) return
      // ProseMirror 的 cut 处理器在 view.dom 上会先删选区、只写文字；
      // 必须在捕获阶段截住，否则轮到我们时文字已经没了
      event.preventDefault()
      event.stopPropagation()
      void cutSelection(ed).catch(error => console.error('cut failed', error))
    }
    document.addEventListener('cut', handler, true)
    return () => document.removeEventListener('cut', handler, true)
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

  // 后端复制路径导入的大文件时按字节数上报进度，用来填充占位卡片
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen<{ token: string; done: number; total: number }>(
      'desknote-attachment-progress',
      event => {
        const ed = editorRef.current
        const { token, done, total } = event.payload
        if (ed && total > 0) setUploadProgress(ed, token, done / total)
      },
    ).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
  }, [])

  // 复制出去的内容在别的应用里粘贴了：删掉便笺里的原文
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen(
      'desknote-cut',
      () => {
        const ed = editorRef.current
        if (ed) consumePendingCut(ed)
      },
      { target: getCurrentWebviewWindow().label },
    ).then(unlisten => {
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

    // 文字按行取位置：直接用矩形角点问 ProseMirror，矩形上下越出内容时
    // 端点会被吸附到文档末尾，把没框到的行也选上
    const textRangeIn = (rect: {
      left: number
      top: number
      right: number
      bottom: number
    }) => {
      let from = Infinity
      let to = -Infinity
      const walker = document.createTreeWalker(ed.view.dom, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange()
        range.selectNodeContents(node)
        for (const line of Array.from(range.getClientRects())) {
          const left = Math.max(line.left, rect.left)
          const right = Math.min(line.right, rect.right)
          const top = Math.max(line.top, rect.top)
          const bottom = Math.min(line.bottom, rect.bottom)
          if (left > right || top > bottom) continue
          const y = (top + bottom) / 2
          const a = ed.view.posAtCoords(clampPoint(left, y))
          const b = ed.view.posAtCoords(clampPoint(right, y))
          if (a) from = Math.min(from, a.pos)
          if (b) to = Math.max(to, b.pos)
        }
      }
      return from <= to ? { from, to } : null
    }

    const applyRange = (
      start: { x: number; y: number },
      end: { x: number; y: number },
      additive = false,
    ) => {
      const rect = {
        left: Math.min(start.x, end.x),
        top: Math.min(start.y, end.y),
        right: Math.max(start.x, end.x),
        bottom: Math.max(start.y, end.y),
      }

      // 文字和图片分开取：框到哪行文字就选哪行，框到哪张图就选哪张图，
      // 中间的图片不会因为夹在文本选区里被带上
      const images = imagePositionsIn(imagesInRect(rect))
      const text = textRangeIn(rect)
      if (!images.length && !text) return

      try {
        if (!additive) {
          setImageSelection(ed, images, text ?? undefined)
        } else {
          const current = ed.state.selection
          const previous = current.empty
            ? []
            : [{ from: current.from, to: current.to }]
          const mergedImages = Array.from(
            new Set([...selectedImagePositions(ed.state), ...images]),
          )
          if (text) {
            // 新框到的文字当主选区，旧的主选区收进追加区间；中间没框到的内容不选。
            // 和主选区重叠的部分要挖掉，否则同一段文字会叠两层高亮
            const extras = excludeTextRange(
              mergeTextRanges([...extraTextRanges(ed.state), ...previous]),
              text,
            )
            setImageSelection(ed, mergedImages, text, extras)
          } else {
            // 只框到图片：文字选区和追加区间原样保留
            setImageSelection(
              ed,
              mergedImages,
              current.empty ? undefined : previous[0],
              extraTextRanges(ed.state),
            )
          }
        }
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
      // Ctrl 拖动要合并到已有选区，放行的话浏览器会先把旧选区清掉
      const additive = event.ctrlKey || event.metaKey

      if (!startedOnText || additive) {
        event.preventDefault()
        event.stopPropagation()
      }

      const start = { x: event.clientX, y: event.clientY }
      const scroll0 = { left: root.scrollLeft, top: root.scrollTop }
      // 拖动中滚动时起点跟着内容走，选框才会一起变长
      const startNow = () => ({
        x: start.x - (root.scrollLeft - scroll0.left),
        y: start.y - (root.scrollTop - scroll0.top),
      })
      let last = { x: start.x, y: start.y }
      let dragging = false
      let sawImage = false

      const rectNow = () => {
        const origin = startNow()
        return {
          left: Math.min(origin.x, last.x),
          top: Math.min(origin.y, last.y),
          right: Math.max(origin.x, last.x),
          bottom: Math.max(origin.y, last.y),
        }
      }

      const draw = () => {
        const rect = rectNow()
        if (startedOnText && !sawImage && !additive) {
          sawImage = imagesInRect(rect).length > 0
          if (!sawImage) return
        }

        // 起点滚出视野后选框会越界，裁到编辑区里再画
        const box = root.getBoundingClientRect()
        const left = Math.max(rect.left, box.left)
        const top = Math.max(rect.top, box.top)
        const right = Math.min(rect.right, box.right)
        const bottom = Math.min(rect.bottom, box.bottom)
        marquee.style.display = 'block'
        marquee.style.left = `${left}px`
        marquee.style.top = `${top}px`
        marquee.style.width = `${Math.max(1, right - left)}px`
        marquee.style.height = `${Math.max(1, bottom - top)}px`
      }

      const onMove = (move: MouseEvent) => {
        last = { x: move.clientX, y: move.clientY }
        if (!dragging && Math.hypot(last.x - start.x, last.y - start.y) < 4) return
        dragging = true
        draw()
      }

      const onScroll = () => {
        if (dragging) draw()
      }

      const onUp = (up: MouseEvent) => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        root.removeEventListener('scroll', onScroll)
        cancelDrag = null
        marquee.style.display = 'none'

        const origin = startNow()

        if (!dragging) {
          if (imageEl) {
            const pos = imagePosFromDom(ed, imageEl)
            if (pos !== null) {
              if (event.ctrlKey || event.metaKey || event.shiftKey) {
                applyImageClick(pos, event)
              } else {
                // 单击缩略图查看大图，光标留在点击处，关掉浮层后接着编辑
                placeCaret(start.x, start.y)
                const src = ed.state.doc.nodeAt(pos)?.attrs.src
                if (src) setPreview({ src, pos })
              }
            }
          } else if (!startedOnText || additive) {
            placeCaret(start.x, start.y)
          }
          return
        }

        const rect = {
          left: Math.min(origin.x, up.clientX),
          top: Math.min(origin.y, up.clientY),
          right: Math.max(origin.x, up.clientX),
          bottom: Math.max(origin.y, up.clientY),
        }

        // 从文字开始、但没碰到任何图片：保留浏览器原生文字选区
        if (!additive && startedOnText && imagesInRect(rect).length === 0) return

        applyRange(origin, { x: up.clientX, y: up.clientY }, additive)
      }

      cancelDrag?.()
      cancelDrag = () => {
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('mouseup', onUp)
        root.removeEventListener('scroll', onScroll)
      }
      document.addEventListener('mousemove', onMove)
      document.addEventListener('mouseup', onUp)
      root.addEventListener('scroll', onScroll)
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

      {preview && (
        <ImageViewer
          key={preview.pos}
          src={preview.src}
          onClose={closePreview}
          onSave={savePreview}
          onShift={shiftPreview}
        />
      )}
    </div>
  )
}

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const clampScale = (value: number) =>
  Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))

type ShapeKind = 'rect' | 'ellipse' | 'arrow'
type ShapeTool = ShapeKind | 'text'

type ShapeAnnotation = {
  kind: ShapeKind
  x1: number
  y1: number
  x2: number
  y2: number
  color: string
  width: number
  opacity: number
}

type TextAnnotation = {
  kind: 'text'
  x: number
  y: number
  text: string
  color: string
  size: number
  opacity: number
}

type Annotation = ShapeAnnotation | TextAnnotation

const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'

const PENS_IN_BAR = PENS.filter(pen => pen.id === 'marker' || pen.id === 'highlighter')

const SWATCHES = ['#111111', '#ff3b30', '#ff9500', '#34c759', '#007aff']

type Snapshot = { strokes: Stroke[]; annotations: Annotation[] }

function arrowHead(a: ShapeAnnotation) {
  const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1)
  const length = 10 + a.width * 2
  return {
    p1: [
      a.x2 - length * Math.cos(angle - 0.5),
      a.y2 - length * Math.sin(angle - 0.5),
    ],
    p2: [
      a.x2 - length * Math.cos(angle + 0.5),
      a.y2 - length * Math.sin(angle + 0.5),
    ],
  }
}

function paintAnnotation(ctx: CanvasRenderingContext2D, a: Annotation) {
  ctx.save()
  ctx.globalAlpha = a.opacity
  ctx.strokeStyle = a.color
  ctx.fillStyle = a.color
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  if (a.kind === 'text') {
    ctx.font = `${a.size}px ${FONT_STACK}`
    ctx.textBaseline = 'top'
    ctx.fillText(a.text, a.x, a.y)
    ctx.restore()
    return
  }
  ctx.lineWidth = a.width
  if (a.kind === 'arrow') {
    const { p1, p2 } = arrowHead(a)
    ctx.beginPath()
    ctx.moveTo(a.x1, a.y1)
    ctx.lineTo(a.x2, a.y2)
    ctx.moveTo(p1[0], p1[1])
    ctx.lineTo(a.x2, a.y2)
    ctx.lineTo(p2[0], p2[1])
    ctx.stroke()
  } else {
    const x = Math.min(a.x1, a.x2)
    const y = Math.min(a.y1, a.y2)
    const w = Math.abs(a.x2 - a.x1)
    const h = Math.abs(a.y2 - a.y1)
    if (a.kind === 'rect') {
      ctx.strokeRect(x, y, w, h)
    } else {
      ctx.beginPath()
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
      ctx.stroke()
    }
  }
  ctx.restore()
}

function AnnotationShape({ a }: { a: Annotation }) {
  if (a.kind === 'text') {
    return (
      <text
        x={a.x}
        y={a.y}
        fill={a.color}
        fillOpacity={a.opacity}
        fontSize={a.size}
        fontFamily={FONT_STACK}
        dominantBaseline="hanging"
      >
        {a.text}
      </text>
    )
  }
  const common = {
    stroke: a.color,
    strokeOpacity: a.opacity,
    strokeWidth: a.width,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    fill: 'none',
  }
  if (a.kind === 'arrow') {
    const { p1, p2 } = arrowHead(a)
    return (
      <path
        d={`M${a.x1} ${a.y1}L${a.x2} ${a.y2}M${p1[0]} ${p1[1]}L${a.x2} ${a.y2}L${p2[0]} ${p2[1]}`}
        {...common}
      />
    )
  }
  const x = Math.min(a.x1, a.x2)
  const y = Math.min(a.y1, a.y2)
  const w = Math.abs(a.x2 - a.x1)
  const h = Math.abs(a.y2 - a.y1)
  return a.kind === 'rect' ? (
    <rect x={x} y={y} width={w} height={h} {...common} />
  ) : (
    <ellipse cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} {...common} />
  )
}

function ImageViewer({
  src,
  onClose,
  onSave,
  onShift,
}: {
  src: string
  onClose: () => void
  onSave: (src: string) => void | Promise<void>
  onShift: (step: number) => void
}) {
  const display = imageSrc(src)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [editing, setEditing] = useState(false)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [ratio, setRatio] = useState(1)
  const overlayRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(
    null,
  )

  const copy = useCallback(() => {
    void copyImage(src).catch(error => console.error('copy image failed', error))
  }, [src])

  const baseDrawing = useDrawing()
  const [annotations, setAnnotations] = useState<Annotation[]>([])
  const annotationsRef = useRef<Annotation[]>([])
  annotationsRef.current = annotations
  const historyRef = useRef<Snapshot[]>([])
  const futureRef = useRef<Snapshot[]>([])
  const [historyInfo, setHistoryInfo] = useState({
    canUndo: false,
    canRedo: false,
  })

  // 笔画和图形共用一个历史：撤销/重做/清空对两者一起生效
  const pushHistory = () => {
    historyRef.current.push({
      strokes: baseDrawing.strokes,
      annotations: annotationsRef.current,
    })
    futureRef.current = []
    setHistoryInfo({ canUndo: true, canRedo: false })
  }

  const drawing = useMemo(
    () => ({
      ...baseDrawing,
      commit: (next: Stroke[]) => {
        pushHistory()
        baseDrawing.commit(next)
      },
    }),
    [baseDrawing],
  )

  const [tool, setTool] = useState<ToolState>({
    active: 'marker',
    color: '#111111',
    size: PEN_BY_ID.marker.defaultSize,
    opacity: PEN_BY_ID.marker.defaultOpacity,
    eraserSize: 28,
  })
  const [shapeTool, setShapeTool] = useState<ShapeTool | null>(null)
  const [draft, setDraft] = useState<ShapeAnnotation | null>(null)
  const [textDraft, setTextDraft] = useState<{
    x: number
    y: number
    value: string
  } | null>(null)
  const shapeStart = useRef<{ x: number; y: number } | null>(null)
  // 标注时按住空格临时切到平移，松开回到画笔
  const [spaceDown, setSpaceDown] = useState(false)

  useEffect(() => {
    const onDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return
      }
      // 按住空格时不要顺手触发刚点过的按钮
      if (target instanceof HTMLElement && target.tagName === 'BUTTON') {
        event.preventDefault()
      }
      setSpaceDown(true)
    }
    const onUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceDown(false)
    }
    const onBlur = () => setSpaceDown(false)
    document.addEventListener('keydown', onDown)
    document.addEventListener('keyup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('keydown', onDown)
      document.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
        // 正在输入标注文字时把复制留给输入框
        if (textDraft) return
        event.preventDefault()
        copy()
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        // 标注和输入文字时方向键归它们自己用
        if (editing || textDraft) return
        event.preventDefault()
        event.stopPropagation()
        onShift(event.key === 'ArrowLeft' ? -1 : 1)
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (textDraft) {
        setTextDraft(null)
        return
      }
      if (editing) {
        cancelEditing()
        return
      }
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose, onShift, textDraft, editing, copy])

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

  useEffect(() => {
    if (!editing) return
    const img = imgRef.current
    if (img?.complete && img.naturalWidth) {
      setNatural({ w: img.naturalWidth, h: img.naturalHeight })
      setRatio(img.clientWidth / img.naturalWidth)
    }
  }, [editing])

  // 进入/退出标注都保留当前的缩放和位置，方便对着同一处画
  const resetDrawing = () => {
    baseDrawing.reset([])
    historyRef.current = []
    futureRef.current = []
    setHistoryInfo({ canUndo: false, canRedo: false })
    setAnnotations([])
    setDraft(null)
    setTextDraft(null)
    setShapeTool(null)
  }

  const startEditing = () => {
    resetDrawing()
    setEditing(true)
  }

  // 右上角的叉在标注时只退出标注，丢弃这次改动
  function cancelEditing() {
    resetDrawing()
    setEditing(false)
  }

  const restore = (snapshot: Snapshot) => {
    baseDrawing.reset(snapshot.strokes)
    setAnnotations(snapshot.annotations)
  }

  const undoAll = () => {
    const previous = historyRef.current.pop()
    if (!previous) return
    futureRef.current.push({
      strokes: baseDrawing.strokes,
      annotations: annotationsRef.current,
    })
    restore(previous)
    setHistoryInfo({ canUndo: historyRef.current.length > 0, canRedo: true })
  }

  const redoAll = () => {
    const next = futureRef.current.pop()
    if (!next) return
    historyRef.current.push({
      strokes: baseDrawing.strokes,
      annotations: annotationsRef.current,
    })
    restore(next)
    setHistoryInfo({ canUndo: true, canRedo: futureRef.current.length > 0 })
  }

  const clearAll = () => {
    if (!baseDrawing.strokes.length && !annotationsRef.current.length) return
    pushHistory()
    restore({ strokes: [], annotations: [] })
  }

  const addAnnotation = (annotation: Annotation) => {
    pushHistory()
    setAnnotations(list => [...list, annotation])
  }

  const selectTool = (id: ToolId) => {
    setShapeTool(null)
    setTextDraft(null)
    setTool(current => {
      if (id === 'eraser') return { ...current, active: 'eraser' }
      const pen = PEN_BY_ID[id]
      return {
        ...current,
        active: id,
        size: pen.defaultSize,
        opacity: pen.defaultOpacity,
        color: pen.defaultColor ?? current.color,
      }
    })
  }

  const patchTool = (patch: Partial<ToolState>) => {
    setTool(current => ({ ...current, ...patch }))
  }

  const toggleShapeTool = (kind: ShapeTool) => {
    setTextDraft(null)
    setShapeTool(current => (current === kind ? null : kind))
  }

  const surfaceTool =
    tool.active === 'eraser'
      ? ({ kind: 'eraser', size: tool.eraserSize } as const)
      : ({
          kind: 'pen',
          pen: tool.active,
          color: tool.color,
          size: tool.size,
          opacity: tool.opacity,
        } as const)

  const boardPoint = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: ((event.clientX - rect.left) / rect.width) * (natural?.w ?? 1),
      y: ((event.clientY - rect.top) / rect.height) * (natural?.h ?? 1),
    }
  }

  const onShapeDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!shapeTool || !natural || spaceDown) return
    event.preventDefault()
    const point = boardPoint(event)
    if (shapeTool === 'text') {
      setTextDraft({ ...point, value: '' })
      return
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 合成事件或指针已释放时捕获会失败，不影响绘制
    }
    shapeStart.current = point
    setDraft({
      kind: shapeTool,
      x1: point.x,
      y1: point.y,
      x2: point.x,
      y2: point.y,
      color: tool.color,
      width: Math.max(2, tool.size),
      opacity: tool.opacity,
    })
  }

  const onShapeMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!shapeStart.current || !draft) return
    const point = boardPoint(event)
    setDraft({ ...draft, x2: point.x, y2: point.y })
  }

  const onShapeUp = () => {
    if (draft && shapeStart.current) {
      const far =
        Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) > 4
      if (far) addAnnotation(draft)
    }
    setDraft(null)
    shapeStart.current = null
  }

  const commitText = () => {
    if (!textDraft) return
    const text = textDraft.value.trim()
    if (text) {
      addAnnotation({
        kind: 'text',
        x: textDraft.x,
        y: textDraft.y,
        text,
        color: tool.color,
        size: Math.max(16, tool.size * 6),
        opacity: tool.opacity,
      })
    }
    setTextDraft(null)
  }

  const finishEditing = async () => {
    const img = imgRef.current
    if (!img || !natural) return
    const canvas = document.createElement('canvas')
    canvas.width = natural.w
    canvas.height = natural.h
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    if (drawing.strokes.length) {
      const strokes = await toPng(drawing.strokes, natural.w, natural.h, null, 1)
      const bitmap = await createImageBitmap(strokes)
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
    }
    const pending = textDraft?.value.trim()
      ? [
          ...annotations,
          {
            kind: 'text' as const,
            x: textDraft.x,
            y: textDraft.y,
            text: textDraft.value.trim(),
            color: tool.color,
            size: Math.max(16, tool.size * 6),
            opacity: tool.opacity,
          },
        ]
      : annotations
    for (const annotation of pending) paintAnnotation(ctx, annotation)
    // 等图片存进附件缓存再退出编辑，避免紧接着保存便笺时存下旧图
    await onSave(canvas.toDataURL('image/png'))
    setEditing(false)
  }

  return (
    <ContextMenu
      aria-label="图片菜单"
      // 浮层盖在便笺上，右键菜单别落到下面的编辑器
      onContextMenu={event => event.stopPropagation()}
      items={[
        {
          label: (
            <>
              复制图片<span className="ctx-hint">Ctrl+C</span>
            </>
          ),
          onSelect: copy,
        },
      ]}
    >
    <div
      ref={overlayRef}
      className={`image-preview${editing && spaceDown ? ' is-panning' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      tabIndex={-1}
      autoFocus
      onClick={event => {
        // 点背景才收起，图片本身是“正在查看”的对象；标注时不误关
        if (event.target === event.currentTarget && !editing) onClose()
      }}
      onMouseDown={event => {
        if (event.button !== 0) return
        // 标注时按住空格才能拖动图片，其余点击交给画布
        if (editing ? !spaceDown : !(event.target instanceof HTMLImageElement)) return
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
      {editing ? (
        <div
          className="image-edit"
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
        >
          <img
            ref={imgRef}
            // 图片走自定义协议，跨源取图后画到 canvas 需要 CORS；要在 src 之前设
            crossOrigin="anonymous"
            src={display}
            alt=""
            draggable={false}
            onLoad={event => {
              const img = event.currentTarget
              setNatural({ w: img.naturalWidth, h: img.naturalHeight })
              setRatio(img.clientWidth / img.naturalWidth)
            }}
          />
          {natural && (
            <>
              <DrawSurface
                drawing={drawing}
                board={natural}
                background="transparent"
                tool={surfaceTool}
                disabled={shapeTool !== null || spaceDown}
                className="image-edit-surface"
              />
              <svg
                className={`image-edit-shapes${shapeTool ? ' is-active' : ''}${
                  shapeTool === 'text' ? ' is-text' : ''
                }${spaceDown ? ' is-panning' : ''}`}
                viewBox={`0 0 ${natural.w} ${natural.h}`}
                onPointerDown={onShapeDown}
                onPointerMove={onShapeMove}
                onPointerUp={onShapeUp}
              >
                {annotations.map((annotation, index) => (
                  <AnnotationShape key={index} a={annotation} />
                ))}
                {draft && <AnnotationShape a={draft} />}
              </svg>
            </>
          )}
          {textDraft && natural && (
            <input
              className="image-edit-text"
              autoFocus
              value={textDraft.value}
              placeholder="输入文字"
              style={{
                left: `${(textDraft.x / natural.w) * 100}%`,
                top: `${(textDraft.y / natural.h) * 100}%`,
                color: tool.color,
                fontSize: `${Math.max(16, tool.size * 6) * ratio}px`,
              }}
              onChange={event => {
                const value = event.target.value
                setTextDraft(current => (current ? { ...current, value } : current))
              }}
              onBlur={commitText}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitText()
                }
              }}
            />
          )}
        </div>
      ) : (
        <img
          src={display}
          alt=""
          draggable={false}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
        />
      )}
      {/* 直接复用顶栏的排布和按钮尺寸，位置和便笺里的完全一致 */}
      <div className="topbar image-preview-bar">
        <div className="top-toolbar image-preview-actions">
          <Button
            size="md"
            aria-label={editing ? '完成' : '编辑'}
            title={editing ? '完成标注' : '编辑图片'}
            variant={editing ? 'filled' : undefined}
            onClick={editing ? () => void finishEditing() : startEditing}
            icon={
              editing ? (
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m3.5 8.5 3 3 6-7" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.8 2.6a1.6 1.6 0 0 1 2.3 2.3L5.4 12.6l-3 .7.7-3z" />
                </svg>
              )
            }
          />
        </div>
        <Button
          className="image-preview-close"
          variant="filled"
          tint="rgba(255, 59, 48, 0.75)"
          aria-label={editing ? '退出编辑' : '关闭'}
          title={editing ? '退出编辑，不保存 (Esc)' : '关闭 (Esc)'}
          onClick={editing ? cancelEditing : onClose}
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          }
        />
      </div>

      {editing && natural && (
        <div className="image-edit-bars">
          <div className="image-edit-shapebar" role="toolbar" aria-label="标注工具">
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'rect' || undefined}
              aria-label="矩形"
              title="矩形"
              onClick={() => toggleShapeTool('rect')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="3.2" y="4.7" width="11.6" height="8.6" rx="1.2" />
              </svg>
            </button>
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'ellipse' || undefined}
              aria-label="椭圆"
              title="椭圆"
              onClick={() => toggleShapeTool('ellipse')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5">
                <ellipse cx="9" cy="9" rx="6" ry="4.4" />
              </svg>
            </button>
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'arrow' || undefined}
              aria-label="箭头"
              title="箭头"
              onClick={() => toggleShapeTool('arrow')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 14 14 4M14 4H9.2M14 4v4.8" />
              </svg>
            </button>
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'text' || undefined}
              aria-label="文字"
              title="文字"
              onClick={() => toggleShapeTool('text')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M4 4.5h10M9 4.5v9M6.8 13.5h4.4" />
              </svg>
            </button>
          </div>
          <div className="sd image-edit-bar" data-theme="light">
            <Toolbar
              tool={tool}
              inkFor={id => PEN_BY_ID[id].defaultColor ?? tool.color}
              pens={PENS_IN_BAR}
              swatches={SWATCHES}
              controls={{ custom: false, minimize: false }}
              onSelect={selectTool}
              onChange={patchTool}
              canUndo={historyInfo.canUndo}
              canRedo={historyInfo.canRedo}
              onUndo={undoAll}
              onRedo={redoAll}
              onClear={clearAll}
              hasStrokes={drawing.strokes.length > 0 || annotations.length > 0}
              theme="light"
              placement="bottom"
            />
          </div>
        </div>
      )}
    </div>
    </ContextMenu>
  )
}
