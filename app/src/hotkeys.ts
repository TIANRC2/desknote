import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './clipboard'
import { persistSettings } from './settings'

export const DEFAULT_COPY = 'Ctrl+Alt+Shift+C'
export const DEFAULT_PASTE = 'Ctrl+Alt+Shift+V'
export const DEFAULT_OPEN = 'Ctrl+Alt+Shift+B'
export const DEFAULT_SHOW = 'Ctrl+Alt+Shift+N'

const COPY_KEY = 'desknote.hotkey.copy'
const PASTE_KEY = 'desknote.hotkey.paste'
const OPEN_KEY = 'desknote.hotkey.open'
const SHOW_KEY = 'desknote.hotkey.show'

export type Hotkeys = { copy: string; paste: string; open: string; show: string }

export function loadHotkeys(): Hotkeys {
  return {
    copy: localStorage.getItem(COPY_KEY) || DEFAULT_COPY,
    paste: localStorage.getItem(PASTE_KEY) || DEFAULT_PASTE,
    open: localStorage.getItem(OPEN_KEY) || DEFAULT_OPEN,
    show: localStorage.getItem(SHOW_KEY) || DEFAULT_SHOW,
  }
}

export async function saveHotkeys(hotkeys: Hotkeys) {
  if (isTauri()) await invoke('set_hotkeys', hotkeys)
  localStorage.setItem(COPY_KEY, hotkeys.copy)
  localStorage.setItem(PASTE_KEY, hotkeys.paste)
  localStorage.setItem(OPEN_KEY, hotkeys.open)
  localStorage.setItem(SHOW_KEY, hotkeys.show)
  persistSettings()
}

export async function applyHotkeys() {
  if (!isTauri()) return
  try {
    await saveHotkeys(loadHotkeys())
  } catch (error) {
    console.error('hotkeys failed', error)
  }
}

// 读物理键位，Alt 组合在非英文键盘上也不会变成别的字符
export function keyCombo(event: KeyboardEvent): string | null {
  const key = physicalKey(event.code)
  if (!key) return null

  const modifiers: string[] = []
  if (event.ctrlKey) modifiers.push('Ctrl')
  if (event.altKey) modifiers.push('Alt')
  if (event.shiftKey) modifiers.push('Shift')
  if (event.metaKey) modifiers.push('Win')
  if (!modifiers.length) return null

  return [...modifiers, key].join('+')
}

function physicalKey(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)
  if (/^F([1-9]|1[0-2])$/.test(code)) return code
  return null
}
