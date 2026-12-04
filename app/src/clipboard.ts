import type { Editor } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'
import { invoke } from '@tauri-apps/api/core'
import { selectedImagePositions } from './extensions'

export type ClipboardFile = { name: string; file: string }

export type ClipboardPayload = {
  html: string
  text: string
  images: string[]
  files: ClipboardFile[]
}

export function isTauri() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export function getSelectionPayload(editor: Editor): ClipboardPayload | null {
  const { from, to, empty } = editor.state.selection
  const custom = selectedImagePositions(editor.state)
  if (empty && !custom.length) return null

  const serializer = DOMSerializer.fromSchema(editor.schema)
  const holder = document.createElement('div')
  const images: string[] = []
  const files: ClipboardFile[] = []

  // 选区外的图片按文档顺序补在文字前后；选区内的图片已经跟着切片走了
  const appendImage = (pos: number) => {
    const node = editor.state.doc.nodeAt(pos)
    if (node?.type.name !== 'image') return
    holder.appendChild(serializer.serializeNode(node))
    if (typeof node.attrs.src === 'string' && node.attrs.src.startsWith('data:image/')) {
      images.push(node.attrs.src)
    }
  }
  for (const pos of custom) if (empty || pos < from) appendImage(pos)

  let text = ''
  if (!empty) {
    const slice = editor.state.doc.cut(from, to)
    holder.appendChild(serializer.serializeFragment(slice.content))
    slice.content.descendants(node => {
      const src = node.attrs.src
      if (node.type.name === 'image' && typeof src === 'string' && src.startsWith('data:image/')) {
        images.push(src)
      }
      if (node.type.name === 'file' && typeof node.attrs.file === 'string' && node.attrs.file) {
        files.push({ name: String(node.attrs.name || '文件'), file: node.attrs.file })
      }
    })
    // 段落之间的换行由 blockSeparator 补，段内 <br>（hardBreak）要自己补，否则纯文本粘出去会连成一行
    text = editor.state.doc.textBetween(
      from,
      to,
      '\n',
      node => (node.type.name === 'hardBreak' ? '\n' : ''),
    )
  }

  for (const pos of custom) if (!empty && pos > to) appendImage(pos)

  if (!holder.childNodes.length) return null
  return { html: holder.innerHTML, text, images, files }
}

// 复制单张图片：走和“选中图片复制”同一条路，桌面程序拿到的是临时文件 + HTML
export async function copyImage(src: string): Promise<void> {
  if (isTauri()) {
    await invoke('copy_selection', {
      html: `<img src="${src}" alt="">`,
      text: '',
      images: [src],
      files: [],
    })
    return
  }

  const blob = await (await fetch(src)).blob()
  await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
}

export async function copySelection(editor: Editor): Promise<void> {
  const payload = getSelectionPayload(editor)
  if (!payload) return

  if (isTauri()) {
    await invoke('copy_selection', payload)
    return
  }

  const item = new ClipboardItem({
    'text/html': new Blob([payload.html], { type: 'text/html' }),
    'text/plain': new Blob([payload.text], { type: 'text/plain' }),
  })

  try {
    await navigator.clipboard.write([item])
  } catch {
    await navigator.clipboard.writeText(payload.text)
  }
}
