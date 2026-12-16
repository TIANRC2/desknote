import { Extension, Node } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import Image from '@tiptap/extension-image'
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorView } from '@tiptap/pm/view'
import { imageSrc, normalizeAttachmentSrc } from './image'

const ImageBase = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      src: {
        default: null,
        parseHTML: element => normalizeAttachmentSrc(element.getAttribute('src') ?? ''),
      },
    }
  },
  addNodeView() {
    return ({ node }: any) => {
      const dom = document.createElement('span')
      dom.className = 'image-node'
      const img = document.createElement('img')
      img.loading = 'lazy'
      img.decoding = 'async'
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

type UploadProgressAction = { token: string; ratio: number | null }

export const uploadProgressKey = new PluginKey<Map<string, number>>('uploadProgress')

// 占位卡片已经回填或被删掉时，迟到的进度事件不再记
function hasFileToken(editor: Editor, token: string) {
  let found = false
  editor.state.doc.descendants(node => {
    if (node.type.name === 'file' && node.attrs.file === token) {
      found = true
      return false
    }
    return true
  })
  return found
}

// 只用装饰改样式，不碰节点属性：进度变化不该把便笺标成已修改或进撤销栈
export function setUploadProgress(editor: Editor, token: string, ratio: number) {
  if (!hasFileToken(editor, token)) return
  editor.view.dispatch(
    editor.state.tr
      .setMeta(uploadProgressKey, {
        token,
        ratio: Math.min(1, Math.max(0, ratio)),
      })
      .setMeta('addToHistory', false),
  )
}

export function clearUploadProgress(editor: Editor, token: string) {
  editor.view.dispatch(
    editor.state.tr
      .setMeta(uploadProgressKey, { token, ratio: null })
      .setMeta('addToHistory', false),
  )
}

export const UploadProgress = Extension.create({
  name: 'uploadProgress',

  addProseMirrorPlugins() {
    return [
      new Plugin<Map<string, number>>({
        key: uploadProgressKey,

        state: {
          init: () => new Map(),
          apply(tr, progress) {
            const action = tr.getMeta(uploadProgressKey) as UploadProgressAction | undefined
            if (!action) return progress
            if (action.ratio === null) {
              if (!progress.has(action.token)) return progress
              const next = new Map(progress)
              next.delete(action.token)
              return next
            }
            const next = new Map(progress)
            next.set(action.token, action.ratio)
            return next
          },
        },

        props: {
          decorations(state) {
            const progress = uploadProgressKey.getState(state)
            if (!progress?.size) return null

            const decorations: Decoration[] = []
            state.doc.descendants((node, pos) => {
              if (node.type.name !== 'file') return
              const ratio = progress.get(node.attrs.file)
              if (ratio === undefined) return
              const percent = Math.round(ratio * 100)
              decorations.push(
                Decoration.node(pos, pos + node.nodeSize, {
                  class: 'is-saving',
                  style: `--save-progress: ${percent}%`,
                  title: `正在保存 ${percent}%`,
                }),
              )
            })
            return DecorationSet.create(state.doc, decorations)
          },
        },
      }),
    ]
  },
})

export const selectedImagesKey = new PluginKey<Set<number>>('selectedImages')

export function selectedImagePositions(state: EditorState): number[] {
  const set = selectedImagesKey.getState(state)
  return set ? Array.from(set).sort((a, b) => a - b) : []
}

export type TextRange = { from: number; to: number }

// Ctrl 拖框追加的文字区间：主选区只放得下一段，其余存在这里
export const extraTextRangesKey = new PluginKey<TextRange[]>('extraTextRanges')

export function extraTextRanges(state: EditorState): TextRange[] {
  return extraTextRangesKey.getState(state) ?? []
}

export function mergeTextRanges(ranges: TextRange[]): TextRange[] {
  const sorted = [...ranges].sort((a, b) => a.from - b.from)
  const merged: TextRange[] = []
  for (const range of sorted) {
    if (range.to <= range.from) continue
    const last = merged[merged.length - 1]
    if (last && range.from <= last.to) {
      last.to = Math.max(last.to, range.to)
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

// 从区间里挖掉主选区已经覆盖的一段，避免同一段内容画两层高亮
export function excludeTextRange(ranges: TextRange[], cut: TextRange): TextRange[] {
  return ranges.flatMap(range => {
    if (range.to <= cut.from || range.from >= cut.to) return [range]
    const rest: TextRange[] = []
    if (range.from < cut.from) rest.push({ from: range.from, to: cut.from })
    if (range.to > cut.to) rest.push({ from: cut.to, to: range.to })
    return rest
  })
}

// 主选区和追加区间一起算；复制、剪切、删除都按合并后的区间处理
export function selectedTextRanges(state: EditorState): TextRange[] {
  const { from, to, empty } = state.selection
  const ranges = extraTextRanges(state).slice()
  if (!empty) ranges.push({ from, to })
  return mergeTextRanges(ranges)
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

// range 是同时选中的文字：框选会同时框到文字和图片，两部分都要保留。
// extraRanges 是 Ctrl 追加的其余文字区间
export function setImageSelection(
  editor: Editor,
  positions: number[],
  range?: { from: number; to: number },
  extraRanges?: TextRange[],
) {
  const next = new Set(positions)
  const first = Array.from(next).sort((a, b) => a - b)[0]
  const tr = editor.state.tr.setMeta(selectedImagesKey, next)
  if (extraRanges !== undefined) {
    tr.setMeta(extraTextRangesKey, extraRanges)
  }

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
  const text = selectedTextRanges(state)
  const ranges = selectedImagePositions(state).flatMap(pos => {
    const node = state.doc.nodeAt(pos)
    if (!node) return []
    // 已经落在文字选区里的图会跟着选区一起删，别重复删
    if (text.some(range => pos >= range.from && pos + node.nodeSize <= range.to)) return []
    return [{ from: pos, to: pos + node.nodeSize }]
  })
  ranges.push(...text)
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
            if (
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.altKey &&
              !event.metaKey &&
              (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
            ) {
              const { selection } = view.state
              if (selection instanceof TextSelection && selection.empty) {
                const forward = event.key === 'ArrowRight'
                // 文档末尾的补位 <br>/分隔图会让浏览器先把光标挪过去，再被 ProseMirror
                // 拉回原位，表现为向右抖动一下；直接吃掉这次按键
                if (forward && selection.head === Selection.atEnd(view.state.doc).head) {
                  return true
                }
                const node = forward ? selection.$head.nodeAfter : selection.$head.nodeBefore
                // 光标紧挨内联原子节点（图片/附件卡片）时，浏览器会把光标放进节点里，
                // ProseMirror 读回成 NodeSelection；这里直接跨过去
                if (node && !node.isText && node.isInline && node.isAtom) {
                  const pos = forward
                    ? selection.head + node.nodeSize
                    : selection.head - node.nodeSize
                  view.dispatch(
                    view.state.tr
                      .setSelection(TextSelection.create(view.state.doc, pos))
                      .scrollIntoView(),
                  )
                  return true
                }
              }
            }
            if (event.key !== 'Backspace' && event.key !== 'Delete') return false
            if (
              !selectedImagePositions(view.state).length &&
              !extraTextRanges(view.state).length
            ) {
              return false
            }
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

            // 附件卡片被选区扫过时也画边缘高亮，否则浏览器会把卡片里的文件名
            // 涂成文字选中色，和单击选中时的样式对不上
            const fileNodes = new Set<number>()
            const scanFiles = ({ from, to }: TextRange) =>
              state.doc.nodesBetween(from, to, (node, pos) => {
                if (node.type.name === 'file') fileNodes.add(pos)
              })
            if (!state.selection.empty) scanFiles(state.selection)
            for (const range of extraTextRanges(state)) scanFiles(range)

            for (const pos of fileNodes) {
              const node = state.doc.nodeAt(pos)
              if (node) {
                decorations.push(
                  Decoration.node(pos, pos + node.nodeSize, {
                    class: 'is-selected',
                  }),
                )
              }
            }

            // 追加的文字区间不在原生选区里，自己画高亮
            for (const range of extraTextRanges(state)) {
              decorations.push(
                Decoration.inline(range.from, range.to, {
                  class: 'is-extra-selected',
                }),
              )
            }

            return decorations.length
              ? DecorationSet.create(state.doc, decorations)
              : null
          },
        },
      }),
      new Plugin<TextRange[]>({
        key: extraTextRangesKey,

        state: {
          init: () => [],
          apply(tr, ranges) {
            const meta = tr.getMeta(extraTextRangesKey)
            if (meta !== undefined) return meta as TextRange[]
            if (tr.docChanged || tr.selectionSet) return []
            return ranges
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
            const added = action?.add
            if (added) {
              // 同一条记录在一次替换后可能被重新登记，先去掉旧的范围
              next = next.filter(item => item.id !== added.id)
              next = [...next, added].slice(-50)
            }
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

// 段落末尾的换行标记。空段落和以图片结尾的段落会被补一个 <br>，
// 纯 CSS 的 ::after 排在它后面会被挤到下一行，所以用 widget 插在 <br> 前面。
// 同一个 DOM 构造函数保证 eq 成立，PM 复用节点，不会每次输入都重建
function lineMarkDOM() {
  const mark = document.createElement('span')
  mark.className = 'line-mark'
  // 符号用 ::before 画：widget 里放真实文字的话，选区经过它时会被浏览器涂上高亮
  // 只是视觉提示，别让读屏软件把它念进正文
  mark.setAttribute('aria-hidden', 'true')
  return mark
}

export const LineMarks = Extension.create({
  name: 'lineMarks',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          decorations(state) {
            const { doc } = state
            const marks: Decoration[] = []
            doc.forEach((node, offset, index) => {
              // 最后一段的末尾就是文档末尾，不标
              if (index === doc.childCount - 1 || !node.isTextblock) return
              marks.push(
                Decoration.widget(offset + node.nodeSize - 1, lineMarkDOM, {
                  side: 1,
                  ignoreSelection: true,
                }),
              )
            })
            return DecorationSet.create(doc, marks)
          },
        },
      }),
    ]
  },
})
