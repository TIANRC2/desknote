import { createRoot } from 'react-dom/client'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import './styles.css'
import './matte.css'
import { applyUiStyle, hydrateSettings } from './settings.ts'

const label =
  '__TAURI_INTERNALS__' in window ? getCurrentWebviewWindow().label : ''

// 每个窗口只加载自己需要的代码，HUD、剪贴板这些轻量窗口不拉编辑器和总览
async function bootstrap() {
  // 先把磁盘上的设置读回 localStorage，组件里才能同步取用
  await hydrateSettings()
  applyUiStyle()
  const root = createRoot(document.getElementById('root')!)
  if (label === 'hud') {
    const { Hud } = await import('./Hud.tsx')
    root.render(<Hud />)
  } else if (label === 'clipboard') {
    const { ClipboardWindow } = await import('./ClipboardWindow.tsx')
    root.render(<ClipboardWindow />)
  } else if (label === 'overview') {
    const { Overview } = await import('./Overview.tsx')
    root.render(<Overview />)
  } else {
    const [{ default: App }, { UpdaterProvider }] = await Promise.all([
      import('./App.tsx'),
      import('./updater.tsx'),
    ])
    root.render(
      <UpdaterProvider>
        <App />
      </UpdaterProvider>,
    )
    // 等 React 首次渲染完再通知后端，开机自启的隐藏主窗口据此挂起释放内存
    if (label === 'main') {
      window.setTimeout(() => void invoke('window_ready').catch(() => {}), 500)
    }
  }
}

void bootstrap().catch(error => console.error('启动失败', error))
