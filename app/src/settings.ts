import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './env'

export type CloseBehavior = 'background' | 'quit'

const CLOSE_KEY = 'desknote.closeBehavior'
const SAVE_DIR_KEY = 'desknote.saveDir'
const CACHE_DIR_KEY = 'desknote.cacheDir'
const ATTACHMENT_MODE_KEY = 'desknote.attachmentMode'
const AUTO_ADD_IMAGE_KEY = 'desknote.autoAddImage'
const AUTO_ADD_TEXT_KEY = 'desknote.autoAddText'
const AUTO_ADD_FILE_KEY = 'desknote.autoAddFile'
const DELETE_ON_PASTE_KEY = 'desknote.deleteOnPaste'
// 上一个版本用一个开关管两类；没有单独设置时沿用它的值
const LEGACY_AUTO_ADD_KEY = 'desknote.autoAdd'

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

// 截图和文字分开控制，默认都开启
export function loadAutoAddImage(): boolean {
  return (
    localStorage.getItem(AUTO_ADD_IMAGE_KEY) ?? localStorage.getItem(LEGACY_AUTO_ADD_KEY)
  ) !== 'off'
}

export function loadAutoAddText(): boolean {
  return (
    localStorage.getItem(AUTO_ADD_TEXT_KEY) ?? localStorage.getItem(LEGACY_AUTO_ADD_KEY)
  ) !== 'off'
}

export function loadAutoAddFile(): boolean {
  return (
    localStorage.getItem(AUTO_ADD_FILE_KEY) ?? localStorage.getItem(LEGACY_AUTO_ADD_KEY)
  ) !== 'off'
}

export function saveAutoAddImage(value: boolean) {
  localStorage.setItem(AUTO_ADD_IMAGE_KEY, value ? 'on' : 'off')
  persistSettings()
  applyAutoAdd()
}

export function saveAutoAddFile(value: boolean) {
  localStorage.setItem(AUTO_ADD_FILE_KEY, value ? 'on' : 'off')
  persistSettings()
  applyAutoAdd()
}

export function saveAutoAddText(value: boolean) {
  localStorage.setItem(AUTO_ADD_TEXT_KEY, value ? 'on' : 'off')
  persistSettings()
  applyAutoAdd()
}

export function applyAutoAdd() {
  if (!isTauri()) return
  void invoke('set_auto_add', {
    image: loadAutoAddImage(),
    text: loadAutoAddText(),
    file: loadAutoAddFile(),
  }).catch(error => {
    console.error('apply auto add failed', error)
  })
}

// 从便笺复制出去的内容，在其他应用粘贴后删除便笺里的原文；默认关闭
export function loadDeleteOnPaste(): boolean {
  return localStorage.getItem(DELETE_ON_PASTE_KEY) === 'on'
}

export function saveDeleteOnPaste(value: boolean) {
  localStorage.setItem(DELETE_ON_PASTE_KEY, value ? 'on' : 'off')
  persistSettings()
}

export function loadSaveDir(): string {
  return localStorage.getItem(SAVE_DIR_KEY) ?? ''
}

export function saveSaveDir(value: string) {
  if (value) localStorage.setItem(SAVE_DIR_KEY, value)
  else localStorage.removeItem(SAVE_DIR_KEY)
  persistSettings()
}

export function loadReferenceAttachments(): boolean {
  return localStorage.getItem(ATTACHMENT_MODE_KEY) === 'reference'
}

export function saveReferenceAttachments(value: boolean) {
  localStorage.setItem(ATTACHMENT_MODE_KEY, value ? 'reference' : 'copy')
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

export type UiStyle = 'glass' | 'matte'

const UI_STYLE_KEY = 'desknote.uiStyle'

// 默认保留玻璃风格；实色风格只覆盖样式，不改组件结构
export function loadUiStyle(): UiStyle {
  return localStorage.getItem(UI_STYLE_KEY) === 'matte' ? 'matte' : 'glass'
}

export function applyUiStyle() {
  const style = loadUiStyle()
  document.documentElement.dataset.uiStyle = style
  // 从玻璃切到实色时，清掉已经画好的 rim 内联样式；切回玻璃由 repaintGlass 补回
  if (style === 'matte') {
    for (const el of document.querySelectorAll<HTMLElement>('.lg-glass')) {
      el.style.removeProperty('--lg-rim')
      el.style.removeProperty('--lg-rim-bright')
      el.removeAttribute('data-rim')
    }
  }
}

export function saveUiStyle(value: UiStyle) {
  localStorage.setItem(UI_STYLE_KEY, value)
  persistSettings()
  applyUiStyle()
}
