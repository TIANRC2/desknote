import { invoke } from '@tauri-apps/api/core'

export type NoteFile = { path: string; name: string; content: string }

export const DEFAULT_NAME = '无标题便笺'

export function openNoteFile() {
  return invoke<NoteFile | null>('open_note')
}

export function saveNoteFile(
  content: string,
  path: string | null,
  name: string,
  dir: string | null,
) {
  return invoke<string | null>('save_note', { path, defaultName: name, content, dir })
}
