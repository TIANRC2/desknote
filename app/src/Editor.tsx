import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { EditorContent, useEditor } from '@tiptap/react'
import { TextSelection } from '@tiptap/pm/state'
import { invoke } from '@tauri-apps/api/core'
import { Bold } from '@tiptap/extension-bold'
import { Document } from '@tiptap/extension-document'
import { Italic } from '@tiptap/extension-italic'
import { Paragraph } from '@tiptap/extension-paragraph'
import { Text } from '@tiptap/extension-text'
import HardBreak from '@tiptap/extension-hard-break'
import { Dropcursor, Gapcursor, TrailingNode, UndoRedo } from '@tiptap/extensions'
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
import { attachmentRef, fileToDataUrl, isImageFile } from './image'
import { findFile, rememberFile } from './file-cache'
import type { StoredFileRef } from './file-cache'
import { loadReferenceAttachments } from './settings'
import { beginPending, endPending, failPending } from './pending'
import { consumePendingCut, copySelection, cutSelection } from './clipboard'
import { isTauri } from './env'
import type { ClipboardPayload } from './clipboard'
import { listen, TauriEvent } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

// 图片标注浮层单独成块，只有真正查看/标注图片时才加载画图库
const ImageViewer = lazy(() =>
  import('./ImageViewer').then(module => ({ default: module.ImageViewer })),
)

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
  Bold,
  Document,
  Dropcursor,
  Gapcursor,
  UndoRedo,
  Italic,
  Paragraph,
  Text,
  TrailingNode,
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
        <Suspense fallback={null}>
          <ImageViewer
            key={preview.pos}
            src={preview.src}
            onClose={closePreview}
            onSave={savePreview}
            onShift={shiftPreview}
          />
        </Suspense>
      )}
    </div>
  )
}

