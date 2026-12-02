export type CloseBehavior = 'background' | 'quit'

const CLOSE_KEY = 'desknote.closeBehavior'
const SAVE_DIR_KEY = 'desknote.saveDir'

export function loadCloseBehavior(): CloseBehavior {
  return localStorage.getItem(CLOSE_KEY) === 'quit' ? 'quit' : 'background'
}

export function saveCloseBehavior(value: CloseBehavior) {
  localStorage.setItem(CLOSE_KEY, value)
}

export function loadSaveDir(): string {
  return localStorage.getItem(SAVE_DIR_KEY) ?? ''
}

export function saveSaveDir(value: string) {
  if (value) localStorage.setItem(SAVE_DIR_KEY, value)
  else localStorage.removeItem(SAVE_DIR_KEY)
}
