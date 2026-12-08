import { Extension, Node } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorView } from '@tiptap/pm/view'
import { imageSrc } from './image'

const ImageBase = Image.extend({
  addNodeView() {
    return ({ node }: any) => {
      const dom = document.createElement('span')
      dom.className = 'image-node'
      const img = document.createElement('img')
      img.src = imageSrc(node.attrs.src)
      img.alt = node.attrs.alt ?? ''
      img.draggable = false
      dom.appendChild(img)

      let src = node.attrs.src
      return {
        dom,
        update(updated: any) {
          if (updated.type.name !== 'image') return false
          if (updated.attrs.src !== src) {
            src = updated.attrs.src
            img.src = imageSrc(src)
          }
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

// 附件本体在应用附件目录里，HTML 只存 "<id>/<原文件名>" 引用，便笺保持很小
export const FileAttachment = Node.create({
  name: 'file',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      file: { default: '', parseHTML: element => element.getAttribute('data-file') },
      name: { default: '文件', parseHTML: element => element.getAttribute('data-name') },
      mime: { default: '', parseHTML: element => element.getAttribute('data-mime') },
      size: {
        default: 0,
        parseHTML: element => Number(element.getAttribute('data-size')) || 0,
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span.note-file' }]
  },

  renderHTML({ node }) {
    return [
      'span',
      {
        class: 'note-file',
        'data-file': node.attrs.file,
        'data-name': node.attrs.name,
        'data-mime': node.attrs.mime,
        'data-size': String(node.attrs.size),
      },
      node.attrs.name,
    ]
  },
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

// range 是同时选中的文字：框选会同时框到文字和图片，两部分都要保留
export function setImageSelection(
  editor: Editor,
  positions: number[],
  range?: { from: number; to: number },
) {
  const next = new Set(positions)
  const first = Array.from(next).sort((a, b) => a - b)[0]
  const tr = editor.state.tr.setMeta(selectedImagesKey, next)

  if (range) {
    tr.setSelection(TextSelection.create(editor.state.doc, range.from, range.to))
  } else if (first !== undefined) {
    tr.setSelection(TextSelection.near(editor.state.doc.resolve(first), -1))
  }

  editor.view.dispatch(tr)
  editor.view.focus()
}

// 图片多选和文字选区合成要删的区段（从后往前）；剪切和 Backspace/Delete 共用
function deletionRanges(state: EditorState) {
  const { from, to, empty } = state.selection
  const ranges = selectedImagePositions(state).flatMap(pos => {
    const node = state.doc.nodeAt(pos)
    if (!node) return []
    // 已经落在文字选区里的图会跟着选区一起删，别重复删
    if (!empty && pos >= from && pos + node.nodeSize <= to) return []
    return [{ from: pos, to: pos + node.nodeSize }]
  })
  if (!empty) ranges.push({ from, to })
  return ranges.sort((a, b) => b.from - a.from)
}

function applyDeletion(view: EditorView, state: EditorState) {
  const tr = state.tr
  for (const range of deletionRanges(state)) {
    tr.delete(range.from, range.to)
  }
  view.dispatch(tr)
}

export type DeletionPlan = {
  doc: EditorState['doc']
  ranges: { from: number; to: number }[]
}

// 剪切是异步的：先记下要删的区段，复制成功后按原位置删
export function captureDeletion(editor: Editor): DeletionPlan {
  return { doc: editor.state.doc, ranges: deletionRanges(editor.state) }
}

// 复制期间文档变了就不再按旧位置删，避免删错内容
export function deleteCaptured(editor: Editor, plan: DeletionPlan): boolean {
  if (!plan.ranges.length || editor.state.doc !== plan.doc) return false
  const tr = editor.state.tr
  for (const range of plan.ranges) {
    tr.delete(range.from, range.to)
  }
  editor.view.dispatch(tr)
  return true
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
          // 图片多选存在插件状态里，不在 ProseMirror 选区里：
          // 不拦截的话 Backspace 只会删光标旁边的图（往往是没选中的那张）
          handleKeyDown(view, event) {
            if (event.key !== 'Backspace' && event.key !== 'Delete') return false
            if (!selectedImagePositions(view.state).length) return false
            applyDeletion(view, view.state)
            return true
          },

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

export type AutoAddedItem = { id: number; from: number; to: number }
type AutoAddedAction = { add?: AutoAddedItem; remove?: number }

export const autoAddedKey = new PluginKey<AutoAddedItem[]>('autoAdded')

export function autoAddedRange(state: EditorState, id: number) {
  return autoAddedKey.getState(state)?.find(item => item.id === id) ?? null
}

// 自动添加的条目会随编辑移动位置；这里记录范围，粘贴后按 id 找回来删掉
export const AutoAdded = Extension.create({
  name: 'autoAdded',

  addProseMirrorPlugins() {
    return [
      new Plugin<AutoAddedItem[]>({
        key: autoAddedKey,

        state: {
          init: () => [],
          apply(tr, items) {
            const action = tr.getMeta(autoAddedKey) as AutoAddedAction | undefined
            let next = items
              .map(item => {
                const from = tr.mapping.mapResult(item.from, 1)
                const to = tr.mapping.mapResult(item.to, -1)
                return from.deleted || to.deleted
                  ? null
                  : { ...item, from: from.pos, to: to.pos }
              })
              .filter((item): item is AutoAddedItem => item !== null)
            if (action?.add) next = [...next, action.add].slice(-50)
            if (action?.remove !== undefined) {
              next = next.filter(item => item.id !== action.remove)
            }
            return next
          },
        },
      }),
    ]
  },
})
