import { createRoot } from 'react-dom/client'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import './styles.css'
import App from './App.tsx'
import { Overview } from './Overview.tsx'
import { UpdaterProvider } from './updater.tsx'
import { Hud } from './Hud.tsx'
import { ClipboardWindow } from './ClipboardWindow.tsx'
import { hydrateSettings } from './settings.ts'

const label =
  '__TAURI_INTERNALS__' in window ? getCurrentWebviewWindow().label : ''

// 先把磁盘上的设置读回 localStorage，组件里才能同步取用
void hydrateSettings().finally(() => {
  createRoot(document.getElementById('root')!).render(
    label === 'hud' ? (
      <Hud />
    ) : label === 'clipboard' ? (
      <ClipboardWindow />
    ) : label === 'overview' ? (
      <Overview />
    ) : (
      <UpdaterProvider>
        <App />
      </UpdaterProvider>
    ),
  )
})
