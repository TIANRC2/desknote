import type { Editor } from '@tiptap/core'
import { selectedImagePositions, selectedTextRanges } from './extensions'
import { attachmentKey } from './image'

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
    if (node.type.name === 'image' && typeof node.attrs.src === 'string') {
      const key = attachmentKey(node.attrs.src)
      if (key) refs.push(key)
    }
  })
  return refs
}

export function selectionInfo(editor: Editor): SelectionInfo {
  // 框选可能同时选中图片和文字，两边都要算；Ctrl 追加的文字区间也要算
  const images = new Set(selectedImagePositions(editor.state))
  const ranges = selectedTextRanges(editor.state)

  let files = 0
  let chars = 0
  for (const { from, to } of ranges) {
    editor.state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.name === 'image') images.add(pos)
      if (node.type.name === 'file') files += 1
    })
    chars += editor.state.doc.textBetween(from, to, '\n').trim().length
  }

  return { text: chars > 0, chars, images: images.size, files }
}
