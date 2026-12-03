import type { Editor } from '@tiptap/core'
import { selectedImagePositions } from './extensions'

export type SelectionInfo = {
  text: boolean
  chars: number
  images: number
  files: number
}

// 当前文档里所有附件引用，手动清理缓存时用来保护还没保存的附件
export function attachmentRefs(editor: Editor): string[] {
  const refs: string[] = []
  editor.state.doc.descendants(node => {
    if (node.type.name === 'file' && typeof node.attrs.file === 'string' && node.attrs.file) {
      refs.push(node.attrs.file)
    }
  })
  return refs
}

export function selectionInfo(editor: Editor): SelectionInfo {
  const custom = selectedImagePositions(editor.state)
  if (custom.length) {
    return { text: false, chars: 0, images: custom.length, files: 0 }
  }

  const { from, to, empty } = editor.state.selection
  if (empty) return { text: false, chars: 0, images: 0, files: 0 }

  let images = 0
  let files = 0
  editor.state.doc.nodesBetween(from, to, node => {
    if (node.type.name === 'image') images += 1
    if (node.type.name === 'file') files += 1
  })

  const chars = editor.state.doc.textBetween(from, to, '\n').trim().length
  return { text: chars > 0, chars, images, files }
}
