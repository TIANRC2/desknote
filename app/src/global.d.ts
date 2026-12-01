import type { Editor } from '@tiptap/core'

declare global {
  interface Window {
    __desknote?: Editor | null
  }
}

export {}
