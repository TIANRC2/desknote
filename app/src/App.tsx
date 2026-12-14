import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, ContextMenu, Glass, Menu, Modal, SearchField, Toolbar, ToolbarTitle } from 'glisse'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { LogicalSize } from '@tauri-apps/api/dpi'
import type { PhysicalSize } from '@tauri-apps/api/dpi'
import type { Editor as TiptapEditor } from '@tiptap/core'
import { Editor } from './Editor'
import { attachmentRefs } from './editor-utils'
import type { SelectionInfo } from './editor-utils'
import {
  autoAddedKey,
  autoAddedRange,
  clearUploadProgress,
  setUploadProgress,
} from './extensions'
import { copySelection, cutSelection, isTauri } from './clipboard'
import type { ClipboardPayload } from './clipboard'
import { rememberFile } from './file-cache'
import { clearSearch, findMatches, scrollToMatch, setSearch } from './search'
import type { SearchMatch } from './search'
import { deleteNoteFile, DEFAULT_NAME, openNoteFile, saveNoteFile } from './file'
import { SettingsSheet } from './SettingsSheet'
import { UpdateDock } from './UpdateDock'
import { applyHotkeys } from './hotkeys'
import { applyAutoAdd, loadCacheDir, loadCloseBehavior, loadSaveDir } from './settings'
import {
  beginPending,
  endPending,
  failPending,
  hasPending,
  waitForPending,
} from './pending'

type FileRef = { path: string; name: string }
type AutoAdd = { id: number; kind: 'image' | 'text' | 'file'; value: string }
type CopiedFile = { name: string; size: number; modified: number }
type StoredCopy = {
  index: number
  type?: 'image' | 'file'
  src?: string
  file?: string
  mime?: string
  failed?: boolean
}

// 文件条目先占位，后台导入完成后按这个键回填
const pendingFileKey = (id: number, index: number) => `pending/${id}/${index}`

const clampZoom = (value: number) =>
  Math.min(3, Math.max(0.4, Math.round(value * 10) / 10))

// 自动添加的文字或文件追加到末尾；末尾是空段落就填进去，否则新起一段
function appendAutoAdded(editor: TiptapEditor, nodes: any[], id: number) {
  const doc = editor.state.doc
  const last = doc.lastChild
  const emptyLine = last?.type.name === 'paragraph' && !last.lastChild
  const at = emptyLine ? doc.content.size - 1 : doc.content.size
  const size = nodes.reduce((total, node) => total + node.nodeSize, 0)
  const node = emptyLine ? nodes : editor.schema.nodes.paragraph.create(null, nodes)
  const from = emptyLine ? at : at + 1
  editor.view.dispatch(
    editor.state.tr.insert(at, node).setMeta(autoAddedKey, {
      add: { id, from, to: from + size },
    }),
  )
}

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

function GearIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="2.2" />
      <path d="M13.2 8a5.2 5.2 0 0 0-.1-1l1.2-.9-1.3-2.2-1.4.6a5.3 5.3 0 0 0-1.7-1L9.6 2H6.4l-.3 1.5a5.3 5.3 0 0 0-1.7 1l-1.4-.6L1.7 6l1.2.9a5.2 5.2 0 0 0 0 2l-1.2.9 1.3 2.2 1.4-.6a5.3 5.3 0 0 0 1.7 1l.3 1.5h3.2l.3-1.5a5.3 5.3 0 0 0 1.7-1l1.4.6 1.3-2.2-1.2-.9c.06-.33.1-.66.1-1Z" />
    </svg>
  )
}

function Notepad() {
  const [file, setFile] = useState<FileRef | null>(null)
  // 未保存便笺的自定义标题，保存时作为默认文件名
  const [untitledName, setUntitledName] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [selection, setSelection] = useState<SelectionInfo>({
    text: false,
    chars: 0,
    images: 0,
    files: 0,
  })
  const [editorFocused, setEditorFocused] = useState(true)
  const [zoom, setZoom] = useState(1)
  const [collapsed, setCollapsed] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [findLeaving, setFindLeaving] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findList, setFindList] = useState<SearchMatch[]>([])
  const [findIndex, setFindIndex] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [closePrompt, setClosePrompt] = useState(false)
  const [deletePrompt, setDeletePrompt] = useState(false)
  const [pendingInstall, setPendingInstall] = useState<(() => Promise<void>) | null>(null)
  const [menuFile, setMenuFile] = useState<{ file: string; name: string } | null>(null)

  const editorRef = useRef<TiptapEditor | null>(null)
  // 自动添加的文件条目：占位键 → 文件元信息，导入完成后用来写进文件缓存
  const copiedFilesRef = useRef(new Map<string, CopiedFile>())
  const findInputRef = useRef<HTMLInputElement>(null)
  // 和编辑器内容比对来判断是否有未保存修改：编辑器就绪时也会触发一次 onChange
  const savedHtmlRef = useRef('')
  // 等待附件期间用户可能打开/改名/删掉便笺，保存要用当时的路径
  const notePathRef = useRef<string | null>(null)
  // 处在托盘“退出”的逐个窗口流程中：确认后交给 Rust 继续，而不是按关闭设置隐藏
  const quitFlowRef = useRef(false)
  const [dirty, setDirty] = useState(false)
  const [savingPending, setSavingPending] = useState(false)
  const [closing, setClosing] = useState(false)
  // 开发版测试面板：手动让一个占位附件停在保存中
  const [testUpload, setTestUpload] = useState<{ token: string; name: string } | null>(null)
  const testUploadRef = useRef<{ token: string; name: string } | null>(null)
  const testUploadSeqRef = useRef(0)
  // 一次只跑一个保存任务：Ctrl+S 等附件时再点保存/关窗会接到同一个任务上
  const saveTaskRef = useRef<Promise<boolean> | null>(null)
  const saveCancelRef = useRef(false)
  const closingRef = useRef(false)
  // 收纳前的窗口尺寸和最大化状态，展开时还原
  const expandedSizeRef = useRef<PhysicalSize | null>(null)
  const expandedMaxRef = useRef(false)
  // Esc 取消时输入框卸载也会触发 blur，用它挡住那次提交
  const cancelTitleRef = useRef(false)

  // 标题栏和编辑框都只显示主文件名；改名时再补回原扩展名
  const fullName = file?.name ?? untitledName ?? DEFAULT_NAME
  const displayName = fullName.replace(/\.[^.\\/]+$/, '')

  const openFile = useCallback(async () => {
    try {
      const note = await openNoteFile()
      const editor = editorRef.current
      if (!note || !editor) return
      editor.commands.setContent(note.content, { emitUpdate: true })
      editor.commands.focus()
      savedHtmlRef.current = editor.getHTML()
      setDirty(false)
      notePathRef.current = note.path
      setFile({ path: note.path, name: note.name })
    } catch (error) {
      console.error('open failed', error)
      window.alert(`打开失败：${String(error)}`)
    }
  }, [])

  const saveFile = useCallback((): Promise<boolean> => {
    const running = saveTaskRef.current
    if (running) return running

    const pathBefore = notePathRef.current
    const task = (async () => {
      const editor = editorRef.current
      if (!editor) return false
      saveCancelRef.current = false

      // 附件还在写缓存：等占位回填完再取 HTML，不能把 pending 键写进便笺
      if (hasPending()) {
        setSavingPending(true)
        const failed = await waitForPending()
        setSavingPending(false)
        // 等的时候换了便笺，这段内容不属于原来的路径，放弃这次保存
        if (saveCancelRef.current || failed || notePathRef.current !== pathBefore) {
          return false
        }
      }

      const current = editorRef.current
      if (!current) return false
      const html = current.getHTML()
      try {
        const path = await saveNoteFile(
          html,
          file?.path ?? null,
          file?.name ?? untitledName ?? DEFAULT_NAME,
          loadSaveDir() || null,
        )
        if (!path) return false
        savedHtmlRef.current = html
        setDirty(false)
        notePathRef.current = path
        setFile({ path, name: path.split(/[\\/]/).pop() ?? DEFAULT_NAME })
        return true
      } catch (error) {
        console.error('save failed', error)
        window.alert(`保存失败：${String(error)}`)
        return false
      }
    })()

    saveTaskRef.current = task
    void task.finally(() => {
      if (saveTaskRef.current === task) saveTaskRef.current = null
    })
    return task
  }, [file?.path, file?.name, untitledName])

  // 删除当前便笺：已保存的连本地文件一起删掉，编辑器原地清空成新便笺
  const deleteNote = useCallback(async () => {
    const editor = editorRef.current
    if (!editor) return
    if (file) {
      try {
        await deleteNoteFile(file.path)
      } catch (error) {
        console.error('delete failed', error)
        window.alert(`删除失败：${String(error)}`)
        return
      }
    }
    editor.commands.clearContent(true)
    savedHtmlRef.current = editor.getHTML()
    notePathRef.current = null
    setFile(null)
    setUntitledName(null)
    setEditingTitle(false)
    setDirty(false)
    editor.commands.focus()
  }, [file])

  const startTitleEdit = () => {
    cancelTitleRef.current = false
    setTitleDraft(displayName)
    setEditingTitle(true)
  }

  // 双击标题改名：未保存的便笺只记住名字，已保存的直接改文件名
  const commitTitle = async () => {
    setEditingTitle(false)
    if (cancelTitleRef.current) {
      cancelTitleRef.current = false
      return
    }
    const name = titleDraft.trim()
    if (!name || name === displayName) return
    if (!file) {
      setUntitledName(name)
      return
    }
    // 原扩展名不出现在编辑框里，但改名时要保留，不能把便笺存成无后缀文件
    const extension = fullName.slice(displayName.length)
    try {
      const path = await invoke<string>('rename_note', { path: file.path, name: name + extension })
      notePathRef.current = path
      setFile({ path, name: path.split(/[\\/]/).pop() ?? name })
    } catch (error) {
      console.error('rename failed', error)
      window.alert(`重命名失败：${String(error)}`)
    }
  }

  const newWindow = useCallback(async () => {
    try {
      await invoke('new_window')
    } catch (error) {
      console.error('new window failed', error)
    }
  }, [])

  // 收纳：隐藏工具栏并把窗口缩成一小块，内容随 CSS 一起缩小；再按一次还原
  const toggleCollapsed = useCallback(async () => {
    const next = !collapsed
    setCollapsed(next)
    if (!isTauri()) return
    const win = getCurrentWebviewWindow()
    try {
      if (next) {
        expandedSizeRef.current = await win.innerSize()
        expandedMaxRef.current = await win.isMaximized()
        // 最大化时改尺寸不生效，先还原
        if (expandedMaxRef.current) await win.unmaximize()
        // 连系统标题栏一起去掉，只留正文
        await win.setDecorations(false)
        // 主窗口默认最小 640×480，先放宽才能缩到收纳尺寸
        await win.setMinSize(new LogicalSize(220, 150))
        await win.setSize(new LogicalSize(220, 150))
      } else {
        await win.setDecorations(true)
        // 先还原尺寸再恢复最小尺寸，免得窗口先被撑到最小再跳回来
        if (expandedSizeRef.current) await win.setSize(expandedSizeRef.current)
        await win.setMinSize(new LogicalSize(640, 480))
        if (expandedMaxRef.current) await win.maximize()
      }
    } catch (error) {
      console.error('resize failed', error)
    }
  }, [collapsed])

  const finishClose = useCallback(async () => {
    const current = getCurrentWebviewWindow()
    const quitting = quitFlowRef.current
    quitFlowRef.current = false
    try {
      // 退出流程：汇报本窗口处理完，由 Rust 接着问下一个窗口或退出
      if (quitting) {
        await invoke('quit_window_done', { proceed: true })
        if (current.label !== 'main') await current.destroy()
        return
      }
      // 新开的窗口直接关掉；主窗口才按设置隐藏或退出
      if (current.label !== 'main') {
        await current.destroy()
        return
      }
      await invoke(loadCloseBehavior() === 'quit' ? 'quit_app' : 'hide_main')
    } catch (error) {
      console.error('close failed', error)
    }
  }, [])

  // 拦截窗口关闭：有未保存内容先弹窗，没有就按设置隐藏或退出
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void getCurrentWebviewWindow()
      .onCloseRequested(event => {
        event.preventDefault()
        const editor = editorRef.current
        if (editor && (editor.getHTML() !== savedHtmlRef.current || hasPending())) {
          setClosePrompt(true)
        } else {
          void finishClose()
        }
      })
      .then(unlisten => {
        stop = unlisten
      })
    return () => stop?.()
  }, [finishClose])

  // 退出流程逐个询问窗口：有未保存内容先弹窗，窗口在后台隐藏时先亮出来
  // 必须指定 target，否则所有窗口都会收到这个定向事件
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen(
      'desknote-quit-window',
      () => {
        quitFlowRef.current = true
        const editor = editorRef.current
        if (editor && (editor.getHTML() !== savedHtmlRef.current || hasPending())) {
          // 托盘退出的窗口常被别的程序挡住，交给 Rust 强制前置
          void invoke('focus_window')
          setClosePrompt(true)
        } else {
          void finishClose()
        }
      },
      { target: getCurrentWebviewWindow().label },
    ).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
  }, [finishClose])

  const cancelClose = () => {
    // 用户不等附件保存了：正在等待的保存任务随后会自己放弃
    if (saveTaskRef.current) saveCancelRef.current = true
    if (quitFlowRef.current) {
      quitFlowRef.current = false
      void invoke('quit_window_done', { proceed: false })
    }
    setClosePrompt(false)
  }

  const saveAndClose = async () => {
    if (closingRef.current) return
    closingRef.current = true
    setClosing(true)
    try {
      const saved = await saveFile()
      // 等待期间用户点了取消，就不再关闭
      if (!saved || saveCancelRef.current) return
      saveCancelRef.current = false
      setClosePrompt(false)
      void finishClose()
    } finally {
      closingRef.current = false
      setClosing(false)
    }
  }

  const startTestUpload = () => {
    const editor = editorRef.current
    if (!editor || testUploadRef.current) return
    const seq = ++testUploadSeqRef.current
    const entry = { token: `pending/test/${seq}`, name: `test-upload-${seq}.bin` }
    editor
      .chain()
      .focus()
      .insertContent({
        type: 'file',
        attrs: { name: entry.name, size: 1024 * 1024, file: entry.token },
      })
      .run()
    beginPending(entry.token)
    setUploadProgress(editor, entry.token, 0.4)
    void invoke('dev_attachment', { token: entry.token, state: 'begin' }).catch(error => {
      console.error('dev upload begin failed', error)
    })
    testUploadRef.current = entry
    setTestUpload(entry)
  }

  const finishTestUpload = useCallback(async (success: boolean) => {
    const entry = testUploadRef.current
    if (!entry) return
    testUploadRef.current = null
    setTestUpload(null)
    const editor = editorRef.current
    const token = entry.token

    const findNode = () => {
      let pos: number | null = null
      editor?.state.doc.descendants((node, at) => {
        if (node.type.name === 'file' && node.attrs.file === token) {
          pos = at
          return false
        }
        return true
      })
      return pos
    }

    const removeNode = () => {
      if (!editor) return
      const pos = findNode()
      if (pos === null) return
      const node = editor.state.doc.nodeAt(pos)
      if (node) {
        editor.view.dispatch(editor.state.tr.delete(pos, pos + node.nodeSize))
      }
      clearUploadProgress(editor, token)
    }

    if (!success) {
      void invoke('dev_attachment', { token, state: 'fail' }).catch(() => {})
      failPending(token)
      removeNode()
      window.setTimeout(() => window.alert('附件导入失败：模拟失败'), 0)
      return
    }

    try {
      const key = await invoke<string>('import_attachment', {
        data: 'data:application/octet-stream;base64,AA==',
      })
      await invoke('dev_attachment', { token, state: 'success' })
      if (editor) {
        const pos = findNode()
        if (pos !== null) {
          const node = editor.state.doc.nodeAt(pos)
          if (node) {
            editor.view.dispatch(
              editor.state.tr.setNodeMarkup(pos, undefined, {
                ...node.attrs,
                file: key,
                mime: 'application/octet-stream',
              }),
            )
          }
        }
        clearUploadProgress(editor, token)
      }
      // 节点换成真实 key 后再结束等待，延迟保存会读到新 HTML
      endPending(token)
    } catch (error) {
      console.error('dev upload finish failed', error)
      void invoke('dev_attachment', { token, state: 'fail' }).catch(() => {})
      failPending(token)
      removeNode()
      window.setTimeout(() => window.alert(`测试附件处理失败：${String(error)}`), 0)
    }
  }, [])

  useEffect(() => {
    if (!import.meta.env.DEV) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'F8') {
        event.preventDefault()
        void finishTestUpload(true)
      } else if (event.key === 'F9') {
        event.preventDefault()
        void finishTestUpload(false)
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [finishTestUpload])

  const discardAndClose = () => {
    // 主窗口只是隐藏到后台，编辑器实例还在，需要把内容回滚到上次保存的版本
    editorRef.current?.commands.setContent(savedHtmlRef.current, { emitUpdate: true })
    setClosePrompt(false)
    void finishClose()
  }

  // 更新会退出并重启应用，先确认没保存的内容
  const runInstall = (install: () => Promise<void>) => {
    void install().catch(error => console.warn('安装更新失败', error))
  }

  const requestInstall = (install: () => Promise<void>) => {
    const editor = editorRef.current
    if (editor && editor.getHTML() !== savedHtmlRef.current) {
      setPendingInstall(() => install)
    } else {
      runInstall(install)
    }
  }

  const saveAndUpdate = async () => {
    if (!(await saveFile())) return
    const install = pendingInstall
    setPendingInstall(null)
    if (install) runInstall(install)
  }

  const discardAndUpdate = () => {
    const install = pendingInstall
    setPendingInstall(null)
    if (install) runInstall(install)
  }

  const handleReady = useCallback((editor: TiptapEditor | null) => {
    editorRef.current = editor
    savedHtmlRef.current = editor?.getHTML() ?? ''
  }, [])

  // 新便笺按开窗顺序取名：第一个“无标题便笺”，之后 (2)、(3)…；删空回到新便笺时再取一个
  useEffect(() => {
    if (!isTauri() || file) return
    void invoke<string>('untitled_name')
      .then(name => setUntitledName(current => current ?? name))
      .catch(error => console.error('untitled name failed', error))
  }, [file])

  useEffect(() => {
    void applyHotkeys()
    applyAutoAdd()
  }, [])

  // 缓存位置存在 localStorage，启动时交给 Rust；设置里改了会再调用一次
  useEffect(() => {
    if (!isTauri()) return
    void invoke('set_cache_dir', { dir: loadCacheDir() || null }).catch(error => {
      console.error('set cache dir failed', error)
    })
  }, [])

  // 剪贴板里新复制的文字或截图：截图第一张另起一行、后续并排；文字每段各占一行
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    // 指定目标：只让被选中的那个便笺窗口接收，其他便笺不受影响
    void listen<AutoAdd>(
      'desknote-autoadd',
      event => {
        const editor = editorRef.current
        if (!editor) return
        const doc = editor.state.doc
        const last = doc.lastChild
        if (event.payload.kind === 'image') {
          const image = editor.schema.nodes.image.create({ src: event.payload.value })
          // 末尾已经是一行图片（或空段落）就接在后面，否则新起一段
          const continueRow =
            last?.type.name === 'paragraph' &&
            (!last.lastChild || last.lastChild.type.name === 'image')
          const at = continueRow ? doc.content.size - 1 : doc.content.size
          const node = continueRow
            ? image
            : editor.schema.nodes.paragraph.create(null, [image])
          const from = continueRow ? at : at + 1
          editor.view.dispatch(
            editor.state.tr.insert(at, node).setMeta(autoAddedKey, {
              add: { id: event.payload.id, from, to: from + image.nodeSize },
            }),
          )
        } else if (event.payload.kind === 'file') {
          // 复制的文件先显示文件名占位；导入缓存完成后由 desknote-autoadd-files 回填
          const items = JSON.parse(event.payload.value) as CopiedFile[]
          const nodes = items.map((item, index) => {
            const token = pendingFileKey(event.payload.id, index)
            copiedFilesRef.current.set(token, item)
            beginPending(token)
            return editor.schema.nodes.file.create({
              name: item.name,
              size: item.size,
              file: token,
            })
          })
          if (!nodes.length) return
          appendAutoAdded(editor, nodes, event.payload.id)
        } else {
          // 多行文字保留换行；每次复制的内容各占一行
          const nodes = event.payload.value
            .replace(/\r\n?/g, '\n')
            .split('\n')
            .flatMap((line, index) => [
              ...(index > 0 ? [editor.schema.nodes.hardBreak.create()] : []),
              ...(line ? [editor.schema.text(line)] : []),
            ])
          if (!nodes.length) return
          appendAutoAdded(editor, nodes, event.payload.id)
        }
      },
      { target: getCurrentWebviewWindow().label },
    ).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
  }, [])

  // 在别的应用里粘贴后，把便笺里对应的自动添加条目移除
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen<{ id: number }>(
      'desknote-consume',
      event => {
        const editor = editorRef.current
        if (!editor) return
        const range = autoAddedRange(editor.state, event.payload.id)
        if (!range) return

        let from = range.from
        let to = range.to
        const $from = editor.state.doc.resolve(range.from)
        const depth = $from.depth
        if (depth > 0) {
          const block = $from.node(depth)
          // 整段都是这条自动添加的内容时，连空出来的段落一起删掉
          if (
            block.type.name === 'paragraph' &&
            range.from <= $from.start(depth) &&
            range.to >= $from.end(depth) &&
            editor.state.doc.childCount > 1
          ) {
            from = $from.before(depth)
            to = $from.after(depth)
          }
        }

        editor.view.dispatch(
          editor.state.tr.delete(from, to).setMeta(autoAddedKey, {
            remove: event.payload.id,
          }),
        )
      },
      { target: getCurrentWebviewWindow().label },
    ).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
  }, [])

  // 后台把复制的文件存进附件缓存后，回填先占位的条目；图片文件换成一整张图
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen<{ id: number; files: StoredCopy[] }>(
      'desknote-autoadd-files',
      event => {
        const editor = editorRef.current
        if (!editor) return
        const { id, files } = event.payload
        const prefix = `pending/${id}/`
        const forget = () => {
          for (const key of copiedFilesRef.current.keys()) {
            if (key.startsWith(prefix)) {
              copiedFilesRef.current.delete(key)
              endPending(key)
            }
          }
        }
        // 先在缓存里结束这些条目；占位被删掉时保存也不能一直等
        for (const file of files) {
          const token = pendingFileKey(id, file.index)
          if (file.failed) failPending(token)
          else endPending(token)
        }
        if (files.some(file => file.failed)) {
          // 等当前事件处理完再弹，别挡住节点回填
          window.setTimeout(() => window.alert('有附件保存失败，未加入便笺'), 0)
        }
        const range = autoAddedRange(editor.state, id)
        if (!range) {
          forget()
          return
        }

        const pending = new Map<string, number>()
        editor.state.doc.nodesBetween(range.from, range.to, (node, pos) => {
          if (node.type.name === 'file' && node.attrs.file.startsWith(`pending/${id}/`)) {
            pending.set(node.attrs.file, pos)
          }
        })
        if (!pending.size) {
          forget()
          return
        }

        // 从后往前改：删掉失败条目时不会挪动前面节点的位置
        const ops = files
          .map(file => ({ file, pos: pending.get(pendingFileKey(id, file.index)) }))
          .filter((op): op is { file: StoredCopy; pos: number } => op.pos !== undefined)
          .sort((a, b) => b.pos - a.pos)

        const tr = editor.state.tr
        let changed = false
        let removed = 0
        for (const { file, pos } of ops) {
          const node = editor.state.doc.nodeAt(pos)
          if (!node || node.type.name !== 'file') continue
          const meta = copiedFilesRef.current.get(pendingFileKey(id, file.index))
          if (file.failed) {
            tr.delete(pos, pos + node.nodeSize)
            removed += 1
          } else if (file.type === 'image' && file.src) {
            tr.replaceWith(
              pos,
              pos + node.nodeSize,
              editor.schema.nodes.image.create({ src: file.src }),
            )
            if (meta) {
              rememberFile(meta.name, meta.size, meta.modified, {
                type: 'image',
                src: file.src,
              })
            }
          } else if (file.file) {
            tr.setNodeMarkup(pos, undefined, {
              ...node.attrs,
              file: file.file,
              mime: file.mime ?? '',
            })
            if (meta) {
              rememberFile(meta.name, meta.size, meta.modified, {
                type: 'file',
                name: meta.name,
                file: file.file,
                mime: file.mime ?? '',
                size: meta.size,
              })
            }
          }
          changed = true
        }
        if (changed) {
          // 替换叶子节点时 PM 会把原范围判为已删除，这里按新范围重新登记
          const to = range.to - removed
          if (to > range.from) {
            tr.setMeta(autoAddedKey, { add: { id, from: range.from, to } })
          }
          editor.view.dispatch(tr)
        }
        forget()
      },
      { target: getCurrentWebviewWindow().label },
    ).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
  }, [])

  // 从剪贴板面板点回便笺：直接插到当前光标处
  useEffect(() => {
    if (!isTauri()) return
    let stop: (() => void) | undefined
    void listen<ClipboardPayload>('desknote-paste', event => {
      const editor = editorRef.current
      if (!editor) return
      const content = event.payload.html || event.payload.text
      if (!content) return
      editor.chain().focus().insertContent(content).run()
    }).then(unlisten => {
      stop = unlisten
    })
    return () => stop?.()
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
    const editor = editorRef.current
    setDirty(!!editor && editor.getHTML() !== savedHtmlRef.current)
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

  const hasSelection =
    editorFocused && (selection.chars > 0 || selection.images > 0 || selection.files > 0)
  const selectionLabel = hasSelection
    ? `选中 ${[
        selection.chars > 0 ? `${selection.chars} 个字符` : '',
        selection.images > 0 ? `${selection.images} 张图片` : '',
        selection.files > 0 ? `${selection.files} 个文件` : '',
      ]
        .filter(Boolean)
        .join(' · ')}`
    : ''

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
        // 收纳时工具栏是隐藏的，查找框在工具栏里，先展开
        if (collapsed) void toggleCollapsed()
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

      if (key === 'n') {
        event.preventDefault()
        void newWindow()
        return
      }

      if (key === 'o') {
        event.preventDefault()
        void openFile()
        return
      }

      if (key === 'm' && event.shiftKey) {
        event.preventDefault()
        void toggleCollapsed()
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
  }, [saveFile, openFile, openFind, newWindow, collapsed, toggleCollapsed])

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

  const cutNow = () => {
    if (editorRef.current) {
      void cutSelection(editorRef.current).catch(error => console.error(error))
    }
  }

  const selectAll = () => {
    editorRef.current?.chain().focus().selectAll().run()
  }

  const openAttachment = (attachment: { file: string; name: string }) => {
    if (!isTauri()) return
    void invoke('open_attachment', attachment).catch(error => {
      console.error('open attachment failed', error)
      window.alert(`打开失败：${String(error)}`)
    })
  }

  return (
    <div className={`app${collapsed ? ' is-collapsed' : ''}`}>
      {/* 收纳时没有系统标题栏，顶部留一条透明区域拖动窗口 */}
      {collapsed && <div className="collapse-grip" data-tauri-drag-region />}
      <div className="topbar">
        <Toolbar
          className="top-toolbar"
          items={[
            [
              {
                label: '新建窗口 (Ctrl+N)',
                icon: (
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M13.2 8.6v3.6a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1V3.8a1 1 0 0 1 1-1h3.6" />
                    <path d="M11.6 2.2v4.2M9.5 4.3h4.2" />
                  </svg>
                ),
                onSelect: () => void newWindow(),
              },
            ],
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
            editingTitle ? (
              <input
                key="title"
                className="title-input"
                value={titleDraft}
                autoFocus
                aria-label="便笺标题"
                spellCheck={false}
                onFocus={event => event.currentTarget.select()}
                onChange={event => setTitleDraft(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void commitTitle()
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    cancelTitleRef.current = true
                    setEditingTitle(false)
                  }
                }}
                onBlur={() => void commitTitle()}
              />
            ) : (
              <ToolbarTitle
                key="title"
                title={displayName}
                subtitle={closing || savingPending ? '保存中' : dirty ? '未保存' : undefined}
                onDoubleClick={startTitleEdit}
              />
            ),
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
        <Button
          className="top-delete"
          size="md"
          destructive
          aria-label="删除便笺"
          title="删除便笺"
          onClick={() => setDeletePrompt(true)}
          icon={
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 4.5h10M6.5 4.5V3.2a.7.7 0 0 1 .7-.7h1.6a.7.7 0 0 1 .7.7v1.3" />
              <path d="m4.3 4.5.5 8.3a1 1 0 0 0 1 .9h4.4a1 1 0 0 0 1-.9l.5-8.3" />
            </svg>
          }
        />
        <Menu
          className="top-menu"
          aria-label="更多"
          align="end"
          items={[
            {
              label: '设置',
              icon: <GearIcon />,
              onSelect: () => setSettingsOpen(true),
            },
          ]}
        />
      </div>

      <ContextMenu
        className="editor-area"
        aria-label="便笺菜单"
        onContextMenu={event => {
          const target = event.target instanceof Element ? event.target : null
          const chip = target?.closest<HTMLElement>('.note-file')
          const key = chip?.dataset.file
          setMenuFile(key ? { file: key, name: chip.dataset.name || '文件' } : null)
        }}
        items={[
          ...(menuFile
            ? [
                {
                  label: '使用默认应用打开',
                  onSelect: () => openAttachment(menuFile),
                },
                'separator' as const,
              ]
            : []),
          {
            label: (
              <>
                剪切<span className="ctx-hint">Ctrl+X</span>
              </>
            ),
            disabled: !selection.text && !selection.images && !selection.files,
            onSelect: cutNow,
          },
          {
            label: (
              <>
                复制<span className="ctx-hint">Ctrl+C</span>
              </>
            ),
            disabled: !selection.text && !selection.images && !selection.files,
            onSelect: copyNow,
          },
          'separator',
          {
            label: (
              <>
                全选<span className="ctx-hint">Ctrl+A</span>
              </>
            ),
            onSelect: selectAll,
          },
        ]}
      >
        <Editor
          zoom={zoom}
          onReady={handleReady}
          onChange={handleChange}
          onSelection={handleSelection}
          onFocusChange={setEditorFocused}
        />
      </ContextMenu>

      {hasSelection && (
        <Glass variant="regular" className="selection-pill">
          {selectionLabel}
        </Glass>
      )}

      <SettingsSheet
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        liveRefs={() => (editorRef.current ? attachmentRefs(editorRef.current) : [])}
        onInstall={requestInstall}
      />

      <UpdateDock onInstall={requestInstall} />

      <Modal
        open={closePrompt}
        onOpenChange={open => {
          if (!open) cancelClose()
        }}
        title={
          closing || savingPending
            ? '正在保存'
            : hasPending()
              ? '附件还在保存'
              : '内容尚未保存'
        }
        size="md"
        closeButton={false}
        dismissible={false}
        footer={
          <>
            <Button variant="glass" onClick={cancelClose}>
              取消
            </Button>
            <Button
              variant="glass"
              destructive
              disabled={closing || savingPending}
              onClick={discardAndClose}
            >
              不保存
            </Button>
            <Button
              variant="filled"
              disabled={closing}
              onClick={() => void saveAndClose()}
            >
              {closing ? '保存中…' : hasPending() ? '后台保存并关闭' : '保存并关闭'}
            </Button>
          </>
        }
      >
        <p className="close-prompt-text">
          {closing && savingPending
            ? '附件保存中，完成后会保存并关闭。'
            : hasPending()
              ? '附件还在保存，确认后会等附件写完再保存并关闭。'
              : closing
                ? '正在保存…'
                : '便笺里还有未保存的内容，要先保存吗？'}
        </p>
      </Modal>

      <Modal
        open={deletePrompt}
        onOpenChange={open => {
          if (!open) setDeletePrompt(false)
        }}
        title="删除便笺"
        size="md"
        closeButton={false}
        footer={
          <>
            <Button variant="glass" onClick={() => setDeletePrompt(false)}>
              取消
            </Button>
            <Button
              variant="glass"
              destructive
              onClick={() => {
                setDeletePrompt(false)
                void deleteNote()
              }}
            >
              删除
            </Button>
          </>
        }
      >
        <p className="close-prompt-text">
          {file
            ? '确定删除这个便笺吗？本地文件也会一起删除，且无法恢复。'
            : '确定删除这个便笺吗？内容无法恢复。'}
        </p>
      </Modal>

      <Modal
        open={pendingInstall !== null}
        onOpenChange={open => {
          if (!open) setPendingInstall(null)
        }}
        title="内容尚未保存"
        size="md"
        closeButton={false}
        dismissible={false}
        footer={
          <>
            <Button variant="glass" onClick={() => setPendingInstall(null)}>
              取消
            </Button>
            <Button variant="glass" destructive onClick={discardAndUpdate}>
              不保存并更新
            </Button>
            <Button variant="filled" onClick={() => void saveAndUpdate()}>
              保存并更新
            </Button>
          </>
        }
      >
        <p className="close-prompt-text">更新会重启应用，未保存的内容会丢失。要先保存吗？</p>
      </Modal>

      {import.meta.env.DEV ? (
        <div className="dev-upload-test">
          <strong>附件上传测试</strong>
          <button type="button" onClick={startTestUpload} disabled={!!testUpload}>
            开始上传
          </button>
          <button
            type="button"
            onClick={() => void finishTestUpload(true)}
            disabled={!testUpload}
          >
            上传成功 (F8)
          </button>
          <button
            type="button"
            onClick={() => void finishTestUpload(false)}
            disabled={!testUpload}
          >
            上传失败 (F9)
          </button>
          <span className="dev-test-status">
            {testUpload ? `等待：${testUpload.name}` : '空闲'}
          </span>
        </div>
      ) : null}
    </div>
  )
}
