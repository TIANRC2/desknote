import { createRoot } from 'react-dom/client'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import './styles.css'
import App from './App.tsx'
import { Hud } from './Hud.tsx'
import { ClipboardWindow } from './ClipboardWindow.tsx'

const label =
  '__TAURI_INTERNALS__' in window ? getCurrentWebviewWindow().label : ''

createRoot(document.getElementById('root')!).render(
  label === 'hud' ? (
    <Hud />
  ) : label === 'clipboard' ? (
    <ClipboardWindow />
  ) : (
    <App />
  ),
)
