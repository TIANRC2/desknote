import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './clipboard'

export type CloseBehavior = 'background' | 'quit'

const CLOSE_KEY = 'desknote.closeBehavior'
const SAVE_DIR_KEY = 'desknote.saveDir'
const CACHE_DIR_KEY = 'desknote.cacheDir'
const AUTO_IMAGE_KEY = 'desknote.autoAddImage'

export function loadCloseBehavior(): CloseBehavior {
  return localStorage.getItem(CLOSE_KEY) === 'quit' ? 'quit' : 'background'
}

export function saveCloseBehavior(value: CloseBehavior) {
  localStorage.setItem(CLOSE_KEY, value)
  persistSettings()
}

// localStorage 只管当前会话，真正落盘的是应用数据目录里的 settings.json：
// WebView2 的 leveldb 每次退出都会损坏，只看它的话设置必然丢。
function snapshot(): Record<string, string> {
  const values: Record<string, string> = {}
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key?.startsWith('desknote.')) values[key] = localStorage.getItem(key) ?? ''
  }
  return values
}

export async function hydrateSettings() {
  if (!isTauri()) return
  try {
    const saved = await invoke<Record<string, string> | null>('load_settings')
    if (saved) for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value)
    // 第一次升级：把 localStorage 里还活着的设置搬到文件里
    else persistSettings()
  } catch (error) {
    console.error('load settings failed', error)
  }
}

export function persistSettings() {
  if (!isTauri()) return
  void invoke('save_settings', { settings: snapshot() }).catch(error => {
    console.error('save settings failed', error)
  })
}

// 截图自动加进最新新建的便笺，默认开启
export function loadAutoAddImage(): boolean {
  return localStorage.getItem(AUTO_IMAGE_KEY) !== 'off'
}

export function saveAutoAddImage(value: boolean) {
  localStorage.setItem(AUTO_IMAGE_KEY, value ? 'on' : 'off')
  persistSettings()
  applyAutoAddImage()
}

export function applyAutoAddImage() {
  if (!isTauri()) return
  void invoke('set_auto_add_image', { enabled: loadAutoAddImage() }).catch(error => {
    console.error('apply auto add image failed', error)
  })
}

export function loadSaveDir(): string {
  return localStorage.getItem(SAVE_DIR_KEY) ?? ''
}

export function saveSaveDir(value: string) {
  if (value) localStorage.setItem(SAVE_DIR_KEY, value)
  else localStorage.removeItem(SAVE_DIR_KEY)
  persistSettings()
}

export function loadCacheDir(): string {
  return localStorage.getItem(CACHE_DIR_KEY) ?? ''
}

export function saveCacheDir(value: string) {
  if (value) localStorage.setItem(CACHE_DIR_KEY, value)
  else localStorage.removeItem(CACHE_DIR_KEY)
  persistSettings()
}
