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
  const custom = selectedImagePositions(editor.state)

  if (custom.length) {
    const serializer = DOMSerializer.fromSchema(editor.schema)
    const holder = document.createElement('div')
    const images: string[] = []

    for (const pos of custom) {
      const node = editor.state.doc.nodeAt(pos)
      if (node?.type.name !== 'image') continue
      holder.appendChild(serializer.serializeNode(node))
      if (typeof node.attrs.src === 'string' && node.attrs.src.startsWith('data:image/')) {
        images.push(node.attrs.src)
      }
    }

    if (holder.childNodes.length) {
      return { html: holder.innerHTML, text: '', images, files: [] }
    }
  }

  const { from, to, empty } = editor.state.selection
  if (empty) return null

  const slice = editor.state.doc.cut(from, to)
  const holder = document.createElement('div')
  holder.appendChild(
    DOMSerializer.fromSchema(editor.schema).serializeFragment(slice.content),
  )

  const images: string[] = []
  const files: ClipboardFile[] = []
  slice.content.descendants(node => {
    const src = node.attrs.src
    if (node.type.name === 'image' && typeof src === 'string' && src.startsWith('data:image/')) {
      images.push(src)
    }
    if (node.type.name === 'file' && typeof node.attrs.file === 'string' && node.attrs.file) {
      files.push({ name: String(node.attrs.name || '文件'), file: node.attrs.file })
    }
  })

  return {
    html: holder.innerHTML,
    // 段落之间的换行由 blockSeparator 补，段内 <br>（hardBreak）要自己补，否则纯文本粘出去会连成一行
    text: editor.state.doc.textBetween(
      from,
      to,
      '\n',
      node => (node.type.name === 'hardBreak' ? '\n' : ''),
    ),
    images,
    files,
  }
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
