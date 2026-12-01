import type { Editor } from '@tiptap/core'
import { selectedImagePositions } from './extensions'

export type SelectionInfo = {
  text: boolean
  images: number
}

export function selectionInfo(editor: Editor): SelectionInfo {
  const custom = selectedImagePositions(editor.state)
  if (custom.length) {
    return { text: false, images: custom.length }
  }

  const { from, to, empty } = editor.state.selection
  if (empty) return { text: false, images: 0 }

  let images = 0
  editor.state.doc.nodesBetween(from, to, node => {
    if (node.type.name === 'image') images += 1
  })

  const text = editor.state.doc.textBetween(from, to, '\n').trim().length > 0
  return { text, images }
}

export function countImages(editor: Editor): number {
  let count = 0
  editor.state.doc.descendants(node => {
    if (node.type.name === 'image') count += 1
  })
  return count
}
