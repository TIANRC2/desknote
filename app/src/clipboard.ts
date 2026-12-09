import type { Editor } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'
import { invoke } from '@tauri-apps/api/core'
import {
  captureDeletion,
  deleteCaptured,
  selectedImagePositions,
  selectedTextRanges,
} from './extensions'
import type { DeletionPlan } from './extensions'
import { isImageSource } from './image'
import { loadDeleteOnPaste } from './settings'

export type ClipboardFile = { name: string; file: string }

export type ClipboardPayload = {
  html: string
  text: string
  preview: string
  images: string[]
  files: ClipboardFile[]
}

export function isTauri() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// 最近一次复制出去的选区；对方粘贴后按它删原文
let pendingCut: DeletionPlan | null = null

export function consumePendingCut(editor: Editor) {
  const plan = pendingCut
  pendingCut = null
  if (plan) deleteCaptured(editor, plan)
}

export function getSelectionPayload(editor: Editor): ClipboardPayload | null {
  const ranges = selectedTextRanges(editor.state)
  const custom = selectedImagePositions(editor.state)
  if (!ranges.length && !custom.length) return null

  const serializer = DOMSerializer.fromSchema(editor.schema)
  const holder = document.createElement('div')
  const images: string[] = []
  const files: ClipboardFile[] = []

  let imageNumber = 0
  const preview: string[] = []
  // 标签前后留一个空格，拼成 "xxxxx 图片1 xxxxx 123.txt xxx" 这样的预览
  const addLabel = (label: string) => {
    if (preview.length && !/\s$/.test(preview[preview.length - 1])) preview.push(' ')
    preview.push(label)
    preview.push(' ')
  }

  // 选区外的图片按文档顺序补在文字前后；选区内的图片已经跟着切片走了
  const appendImage = (pos: number) => {
    const node = editor.state.doc.nodeAt(pos)
    if (node?.type.name !== 'image') return
    holder.appendChild(serializer.serializeNode(node))
    if (isImageSource(node.attrs.src)) {
      images.push(node.attrs.src)
      addLabel(`图片${++imageNumber}`)
    }
  }
  const inRanges = (pos: number) => ranges.some(range => pos >= range.from && pos < range.to)
  const sortedImages = [...custom].sort((a, b) => a - b)
  let nextImage = 0
  const appendImagesBefore = (limit: number) => {
    while (nextImage < sortedImages.length && sortedImages[nextImage] < limit) {
      const pos = sortedImages[nextImage++]
      if (!inRanges(pos)) appendImage(pos)
    }
  }

  const texts: string[] = []
  for (const { from, to } of ranges) {
    appendImagesBefore(from)

    const slice = editor.state.doc.cut(from, to)
    const fragment = document.createDocumentFragment()
    fragment.appendChild(serializer.serializeFragment(slice.content))

    if (preview.length && !/\s$/.test(preview[preview.length - 1])) preview.push(' ')
    // 按文档顺序把纯文本切成段，图片/文件名落在它原来的位置
    const walker = document.createTreeWalker(
      fragment,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    )
    let node: Node | null = walker.nextNode()
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        // 文件名的文字已经由外层 .note-file 的 addLabel 记过，别再记一遍
        if (!node.parentElement?.closest('.note-file')) preview.push(node.textContent ?? '')
      } else if (node instanceof HTMLImageElement) {
        const src = node.getAttribute('src')
        if (isImageSource(src)) images.push(src)
        addLabel(`图片${++imageNumber}`)
      } else if (node instanceof HTMLElement && node.classList.contains('note-file')) {
        const name = node.textContent?.trim() || '文件'
        const file = node.getAttribute('data-file')
        if (file) files.push({ name, file })
        addLabel(name)
      }
      node = walker.nextNode()
    }

    holder.appendChild(fragment)
    // 段落之间的换行由 blockSeparator 补，段内 <br>（hardBreak）要自己补，否则纯文本粘出去会连成一行
    texts.push(
      editor.state.doc.textBetween(
        from,
        to,
        '\n',
        node => (node.type.name === 'hardBreak' ? '\n' : ''),
      ),
    )
  }

  // 最后一段选区之后的图片补在末尾；pos === to 的图不在切片里（cut 是右开区间）
  appendImagesBefore(Infinity)

  const text = texts.filter(Boolean).join('\n')
  if (!holder.childNodes.length) return null
  return { html: holder.innerHTML, text, preview: preview.join('').trim() || text, images, files }
}

// 复制单张图片：走和“选中图片复制”同一条路，桌面程序拿到的是临时文件 + HTML
export async function copyImage(src: string): Promise<void> {
  if (isTauri()) {
    await invoke('copy_selection', {
      html: `<img src="${src}" alt="">`,
      text: '',
      preview: '图片1',
      images: [src],
      files: [],
      deleteOnPaste: false,
    })
    return
  }

  const blob = await (await fetch(src)).blob()
  await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
}

// 复制成功后再删；附件缺失或剪贴板被占用时保留内容
export async function cutSelection(editor: Editor): Promise<void> {
  const pending = captureDeletion(editor)
  if (!pending.ranges.length) return
  if (!(await copySelection(editor, true))) {
    window.alert('图片或附件没有完整写进剪贴板，内容已保留')
    return
  }
  if (!deleteCaptured(editor, pending)) {
    window.alert('便笺在复制期间发生了变化，内容已保留')
  }
}

// 返回是否完整写入了图片和附件；剪切据此决定能不能删原内容。
// cut=true 表示剪切自己已经删了，不必等对方粘贴再删
export async function copySelection(editor: Editor, cut = false): Promise<boolean> {
  const payload = getSelectionPayload(editor)
  if (!payload) return true

  if (isTauri()) {
    pendingCut = null
    const plan = !cut && loadDeleteOnPaste() ? captureDeletion(editor) : null
    const complete = await invoke<boolean>('copy_selection', {
      ...payload,
      deleteOnPaste: plan !== null,
    })
    // 复制后便笺内容变了就不按旧位置删，deleteCaptured 会自己判断
    pendingCut = complete && plan?.ranges.length ? plan : null
    return complete
  }

  const item = new ClipboardItem({
    'text/html': new Blob([payload.html], { type: 'text/html' }),
    'text/plain': new Blob([payload.text], { type: 'text/plain' }),
  })

  try {
    await navigator.clipboard.write([item])
    return true
  } catch {
    await navigator.clipboard.writeText(payload.text)
    return payload.images.length === 0 && payload.files.length === 0
  }
}
