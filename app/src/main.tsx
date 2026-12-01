import { createRoot } from 'react-dom/client'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import './styles.css'
import App from './App.tsx'
import { Hud } from './Hud.tsx'

const isHud =
  '__TAURI_INTERNALS__' in window && getCurrentWebviewWindow().label === 'hud'

createRoot(document.getElementById('root')!).render(isHud ? <Hud /> : <App />)
