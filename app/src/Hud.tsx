import { useEffect, useState } from 'react'
import { emit, listen } from '@tauri-apps/api/event'

// 独立透明小窗，显示粘贴进度
export function Hud() {
  const [text, setText] = useState('')

  useEffect(() => {
    document.documentElement.classList.add('hud-doc')
    let stop: (() => void) | undefined
    void listen<string>('desknote-hud', event => setText(event.payload ?? '')).then(
      unlisten => {
        stop = unlisten
        void emit('desknote-hud-ready')
      },
    )
    return () => stop?.()
  }, [])

  return (
    <div className="hud-root" aria-live="polite">
      {text ? (
        <div className="hud-pill" key={text}>
          <span className="hud-dot" />
          {text}
        </div>
      ) : null}
    </div>
  )
}
