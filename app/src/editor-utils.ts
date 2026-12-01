import type { Editor } from '@tiptap/core'
import { selectedImagePositions } from './extensions'

export type SelectionInfo = {
  text: boolean
  chars: number
  images: number
}

export function selectionInfo(editor: Editor): SelectionInfo {
  const custom = selectedImagePositions(editor.state)
  if (custom.length) {
    return { text: false, chars: 0, images: custom.length }
  }

  const { from, to, empty } = editor.state.selection
  if (empty) return { text: false, chars: 0, images: 0 }

  let images = 0
  editor.state.doc.nodesBetween(from, to, node => {
    if (node.type.name === 'image') images += 1
  })

  const chars = editor.state.doc.textBetween(from, to, '\n').trim().length
  return { text: chars > 0, chars, images }
}
