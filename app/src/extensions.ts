import { Extension } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

const ImageBase = Image.extend({
  addNodeView() {
    return ({ node }: any) => {
      const dom = document.createElement('span')
      dom.className = 'image-node'
      const img = document.createElement('img')
      img.src = node.attrs.src
      img.alt = node.attrs.alt ?? ''
      img.draggable = false
      dom.appendChild(img)

      return {
        dom,
        update(updated: any) {
          if (updated.type.name !== 'image') return false
          if (img.src !== updated.attrs.src) img.src = updated.attrs.src
          img.alt = updated.attrs.alt ?? ''
          return true
        },
      }
    }
  },
})

export const SelectableImage = ImageBase.configure({
  allowBase64: true,
  inline: true,
})

export const selectedImagesKey = new PluginKey<Set<number>>('selectedImages')

export function selectedImagePositions(state: EditorState): number[] {
  const set = selectedImagesKey.getState(state)
  return set ? Array.from(set).sort((a, b) => a - b) : []
}

export function imagePosFromDom(editor: Editor, dom: HTMLElement): number | null {
  let found: number | null = null
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'image' && editor.view.nodeDOM(pos) === dom) {
      found = pos
      return false
    }
    return true
  })
  return found
}

export function setImageSelection(editor: Editor, positions: number[]) {
  const next = new Set(positions)
  const first = Array.from(next).sort((a, b) => a - b)[0]
  const tr = editor.state.tr.setMeta(selectedImagesKey, next)

  if (first !== undefined) {
    tr.setSelection(TextSelection.near(editor.state.doc.resolve(first), -1))
  }

  editor.view.dispatch(tr)
  editor.view.focus()
}

export const SelectedImages = Extension.create({
  name: 'selectedImages',

  addProseMirrorPlugins() {
    return [
      new Plugin<Set<number>>({
        key: selectedImagesKey,

        state: {
          init: () => new Set<number>(),
          apply(tr, value) {
            const meta = tr.getMeta(selectedImagesKey)
            if (meta !== undefined) return meta as Set<number>
            if (tr.docChanged) return new Set<number>()

            if (tr.selectionSet) {
              // 右键已选中的图片时，ProseMirror 会把它变成 NodeSelection；
              // 保留这组图片选择，避免右键前丢失多选。
              if (
                value.size > 0 &&
                tr.selection instanceof NodeSelection &&
                tr.selection.node.type.name === 'image' &&
                value.has(tr.selection.from)
              ) {
                return value
              }
              return new Set<number>()
            }

            return value
          },
        },

        props: {
          decorations(state) {
            const positions = new Set<number>(
              selectedImagesKey.getState(state) ?? [],
            )

            if (positions.size === 0) {
              const { from, to, empty } = state.selection
              if (!empty) {
                state.doc.nodesBetween(from, to, (node, pos) => {
                  if (node.type.name === 'image') positions.add(pos)
                })
              }
            }

            const decorations: Decoration[] = []
            for (const pos of positions) {
              const node = state.doc.nodeAt(pos)
              if (node?.type.name === 'image') {
                decorations.push(
                  Decoration.node(pos, pos + node.nodeSize, {
                    class: 'is-selected',
                  }),
                )
              }
            }

            return decorations.length
              ? DecorationSet.create(state.doc, decorations)
              : null
          },
        },
      }),
    ]
  },
})
