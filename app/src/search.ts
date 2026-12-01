import { Extension } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

export type SearchMatch = { from: number; to: number }

type SearchState = {
  matches: SearchMatch[]
  active: number
}

const emptyState = (): SearchState => ({ matches: [], active: 0 })

export const searchKey = new PluginKey<SearchState>('search')

export function findMatches(editor: Editor, query: string): SearchMatch[] {
  const needle = query.toLowerCase()
  if (!needle) return []

  const matches: SearchMatch[] = []
  editor.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return
    const haystack = node.text.toLowerCase()
    let index = haystack.indexOf(needle)
    while (index !== -1) {
      matches.push({ from: pos + index, to: pos + index + needle.length })
      index = haystack.indexOf(needle, index + needle.length)
    }
  })
  return matches
}

export function setSearch(editor: Editor, matches: SearchMatch[], active: number) {
  editor.view.dispatch(editor.state.tr.setMeta(searchKey, { matches, active }))
}

export function clearSearch(editor: Editor) {
  setSearch(editor, [], 0)
}

export function scrollToMatch(editor: Editor, match: SearchMatch) {
  try {
    const { node } = editor.view.domAtPos(match.from)
    const element = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement
    element?.scrollIntoView({ block: 'center' })
  } catch {
    // 位置在文档边界时忽略
  }
}

export const SearchHighlight = Extension.create({
  name: 'searchHighlight',

  addProseMirrorPlugins() {
    return [
      new Plugin<SearchState>({
        key: searchKey,

        state: {
          init: emptyState,
          apply(tr, value) {
            const meta = tr.getMeta(searchKey) as SearchState | undefined
            if (meta) return meta
            if (tr.docChanged) return emptyState()
            return value
          },
        },

        props: {
          decorations(state) {
            const search = searchKey.getState(state)
            if (!search || search.matches.length === 0) return null

            const decorations = search.matches.map((match, index) =>
              Decoration.inline(match.from, match.to, {
                class:
                  index === search.active
                    ? 'search-match is-current'
                    : 'search-match',
              }),
            )

            return DecorationSet.create(state.doc, decorations)
          },
        },
      }),
    ]
  },
})
