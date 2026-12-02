import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, SegmentedControl, Sheet } from 'glisse'
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './clipboard'
import { loadHotkeys, saveHotkeys, keyCombo } from './hotkeys'
import type { Hotkeys } from './hotkeys'
import {
  loadCloseBehavior,
  loadSaveDir,
  saveCloseBehavior,
  saveSaveDir,
} from './settings'
import type { CloseBehavior } from './settings'

type Field = keyof Hotkeys

const FIELDS: { key: Field; label: string; hint: string }[] = [
  { key: 'copy', label: '复制到剪贴板', hint: '在便笺里按下' },
  { key: 'paste', label: '粘贴到光标处', hint: '在其他窗口按下' },
]

/** 细滚动条：滚动时出现，停 1 秒后淡出；滚过两端时内容越界，滚动条同帧压缩，松手后弹回。 */
function SheetScrollbar({ scroller, host }: { scroller: HTMLElement; host: HTMLElement }) {
  const trackRef = useRef<HTMLDivElement>(null)
  const thumbRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const track = trackRef.current
    const thumb = thumbRef.current
    if (!track || !thumb) return
    const content = scroller.firstElementChild as HTMLElement | null

    const CAPTURE = 150 // 只在这段时间里累计压缩量，之后停在边界
    const IDLE = 120 // 停止输入这么久后开始回弹
    const OMEGA = 30 // 弹簧响应，约 0.21s

    let hideTimer = 0
    let idleTimer = 0
    let frame = 0
    let scrollFrame = 0
    let lastFrame = 0
    let pull = 0 // 当前越界量，正 = 越过底部，负 = 越过顶部
    let target = 0
    let velocity = 0
    let held = 0 // 本次越界保持的压缩量
    let active = false // 有越界量时一直接管滚轮，直到完全收回
    let edge: 'top' | 'bottom' = 'bottom'
    let captureUntil = 0
    let thumbScale = 1
    let intent = 0 // 滚轮输入里还没被原生滚动吃掉的部分，滚到边界时就是越界量
    let lastTop = scroller.scrollTop
    let lastWheelAt = 0

    const reveal = () => {
      track.classList.add('is-visible')
      window.clearTimeout(hideTimer)
      hideTimer = window.setTimeout(() => track.classList.remove('is-visible'), 1000)
    }

    const update = () => {
      const max = scroller.scrollHeight - scroller.clientHeight
      if (max <= 1) {
        track.classList.remove('is-visible')
        return
      }
      const trackHeight = track.clientHeight
      const height = Math.max(32, (scroller.clientHeight / scroller.scrollHeight) * trackHeight)
      const progress = Math.min(1, Math.max(0, scroller.scrollTop / max))
      thumb.style.height = `${height}px`
      // 位置和压缩必须写在同一个 transform 里，否则 scale 会把位移也缩放掉
      thumb.style.transform = `translateY(${(trackHeight - height) * progress}px) scaleY(${thumbScale})`
    }

    // Apple 的橡皮筋：越往外越拉不动
    const rubber = (x: number) => {
      const size = scroller.clientHeight || 1
      return (x * size * 0.55) / (size + 0.55 * Math.abs(x))
    }

    const paint = () => {
      // pull 正 = 越过底部，内容要向上让出空白，所以取反
      const offset = -rubber(pull)
      if (!offset) {
        if (content) {
          content.style.transform = ''
          content.style.willChange = ''
        }
        if (thumbScale !== 1) {
          thumbScale = 1
          update()
        }
        return
      }
      thumb.dataset.edge = pull > 0 ? 'bottom' : 'top'
      thumbScale = 1 - Math.min(0.3, Math.abs(offset) * 0.0025)
      update()
      reveal()
      if (content) {
        content.style.transform = `translate3d(0, ${offset}px, 0)`
        content.style.willChange = 'transform'
      }
    }

    const clampPull = (value: number) => {
      const limit = scroller.clientHeight * 0.5
      return Math.max(-limit, Math.min(limit, value))
    }

    // 越界期间把滚动位置钉在边界；一次赋值就会取消浏览器的平滑滚动
    const pin = () => {
      if (!active) return
      const max = scroller.scrollHeight - scroller.clientHeight
      const bound = edge === 'bottom' ? max : 0
      if (Math.abs(scroller.scrollTop - bound) > 2) scroller.scrollTop = bound
    }

    // 临界阻尼弹簧：起手给一个与滚轮同向的初速度，回弹时从 0 加速回到边界。
    // 固定 16ms 子步积分，掉帧时不会因步长过大而失稳抖动。
    const tick = (now: number) => {
      let remaining = Math.min(0.05, (now - lastFrame) / 1000) || 0.016
      lastFrame = now
      while (remaining > 0) {
        const step = Math.min(remaining, 0.016)
        velocity += (-OMEGA * OMEGA * (pull - target) - 2 * OMEGA * velocity) * step
        pull += velocity * step
        remaining -= step
      }
      velocity = Math.max(-3000, Math.min(3000, velocity))
      const limit = scroller.clientHeight || 1
      pull = Math.max(-limit, Math.min(limit, pull))
      if (Math.abs(pull - target) < 0.2 && Math.abs(velocity) < 2) {
        pull = target
        velocity = 0
      }
      pin()
      paint()
      if (pull !== target || Math.abs(velocity) > 0.5) {
        frame = requestAnimationFrame(tick)
      } else {
        frame = 0
        if (pull === 0 && target === 0) active = false
      }
    }

    const start = () => {
      if (frame) return
      lastFrame = performance.now()
      frame = requestAnimationFrame(tick)
    }

    const scheduleIdle = () => {
      window.clearTimeout(idleTimer)
      idleTimer = window.setTimeout(() => {
        target = 0
        start()
      }, IDLE)
    }

    // 开始一次越界：压缩量只由这一下和开头 CAPTURE 内的输入决定
    const begin = (overshoot: number, now: number) => {
      const max = scroller.scrollHeight - scroller.clientHeight
      active = true
      edge = overshoot > 0 ? 'bottom' : 'top'
      captureUntil = now + CAPTURE
      held = clampPull(overshoot)
      target = held
      pull = 0
      velocity = Math.max(-1500, Math.min(1500, overshoot * 12))
      scroller.scrollTop = edge === 'bottom' ? max : 0
      intent = 0
      lastTop = scroller.scrollTop
      reveal()
      start()
    }

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.cancelable) return
      const max = scroller.scrollHeight - scroller.clientHeight
      if (max <= 1) return
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1
      const delta = event.deltaY * unit
      if (!delta) return
      const now = performance.now()

      if (active) {
        event.preventDefault()
        if (edge === 'bottom' ? delta > 0 : delta < 0) {
          // 同向：动画时间内继续累计，之后固定在边界；从当前值重新起弹，速度不断
          if (now < captureUntil) held = clampPull(held + delta)
          target = held
          scheduleIdle()
          reveal()
          start()
          return
        }
        // 反向：1:1 收回橡皮筋（和手指同步），收回后剩余量交回原生滚动
        const next = edge === 'bottom' ? Math.max(0, pull + delta) : Math.min(0, pull + delta)
        const leftover = delta - (next - pull)
        pull = next
        target = next
        velocity = 0
        reveal()
        start()
        if (next !== 0) {
          scheduleIdle()
          return
        }
        active = false
        if (leftover) scroller.scrollTop += leftover
        intent = 0
        lastTop = scroller.scrollTop
        return
      }

      // 空闲：算一下这一下滚轮会把内容推出边界多少
      const overshoot = scroller.scrollTop + delta - (delta > 0 ? max : 0)
      const outward = delta > 0 ? overshoot > 0 : overshoot < 0
      if (now - lastWheelAt > 500) intent = 0
      lastWheelAt = now
      intent += delta
      if (!outward) return
      event.preventDefault()
      begin(overshoot, now)
      scheduleIdle()
    }

    const onScroll = () => {
      const now = performance.now()
      const top = scroller.scrollTop
      if (!active) {
        // 原生滚动吃掉了多少滚轮输入；到达边界时剩下多少，就该压多少
        intent -= top - lastTop
        lastTop = top
        const max = scroller.scrollHeight - scroller.clientHeight
        if (max > 1 && now - lastWheelAt < 500) {
          if (top >= max - 0.5 && intent > 1) {
            begin(intent, now)
            scheduleIdle()
          } else if (top <= 0.5 && intent < -1) {
            begin(intent, now)
            scheduleIdle()
          }
        }
      } else {
        lastTop = top
      }
      if (!scrollFrame) scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0
        update()
      })
      reveal()
    }

    // wheel 挂到共同父节点：右侧还有 glisse 的代理滚动条，滚轮落在它上面也要能接管
    host.addEventListener('wheel', onWheel, { passive: false })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    const observer = new ResizeObserver(update)
    observer.observe(scroller)
    if (content) observer.observe(content)

    return () => {
      host.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('scroll', onScroll)
      observer.disconnect()
      cancelAnimationFrame(frame)
      cancelAnimationFrame(scrollFrame)
      window.clearTimeout(hideTimer)
      window.clearTimeout(idleTimer)
      if (content) {
        content.style.transform = ''
        content.style.willChange = ''
      }
    }
  }, [scroller, host])

  return createPortal(
    <div className="sheet-scrollbar" ref={trackRef} aria-hidden="true">
      <div className="sheet-scrollbar-thumb" ref={thumbRef} />
    </div>,
    host,
  )
}

export function SettingsSheet({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [hotkeys, setHotkeys] = useState<Hotkeys>(loadHotkeys)
  const [recording, setRecording] = useState<Field | null>(null)
  const [error, setError] = useState('')
  const [version, setVersion] = useState('0.1.0')
  const [closeBehavior, setCloseBehavior] = useState<CloseBehavior>(loadCloseBehavior)
  const [saveDir, setSaveDir] = useState(loadSaveDir)
  const [dirError, setDirError] = useState('')
  const [scroll, setScroll] = useState<{ scroller: HTMLElement; host: HTMLElement } | null>(null)

  // Sheet 的滚动容器由 glisse 自己渲染，从内容节点往上取。
  const trackScroll = useCallback((el: HTMLDivElement | null) => {
    const scroller = el?.parentElement
    const host = scroller?.parentElement
    setScroll(scroller && host ? { scroller, host } : null)
  }, [])

  useEffect(() => {
    if (!open) return
    setHotkeys(loadHotkeys())
    setRecording(null)
    setError('')
    setCloseBehavior(loadCloseBehavior())
    setSaveDir(loadSaveDir())
    setDirError('')
    if (isTauri()) {
      invoke<string>('app_version')
        .then(setVersion)
        .catch(() => {})
    }
  }, [open])

  useEffect(() => {
    if (!recording) return

    const onKey = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()

      if (event.key === 'Escape') {
        setRecording(null)
        return
      }

      const combo = keyCombo(event)
      if (!combo) return

      const other = recording === 'copy' ? hotkeys.paste : hotkeys.copy
      if (combo.toLowerCase() === other.toLowerCase()) {
        setError('复制和粘贴不能用同一个快捷键')
        setRecording(null)
        return
      }

      const next = { ...hotkeys, [recording]: combo }
      setHotkeys(next)
      setRecording(null)
      setError('')

      saveHotkeys(next).catch((reason: unknown) => {
        setError(String(reason))
        setHotkeys(loadHotkeys())
      })
    }

    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, hotkeys])

  const chooseDir = async () => {
    try {
      const dir = await invoke<string | null>('choose_folder')
      if (!dir) return
      setSaveDir(dir)
      saveSaveDir(dir)
      setDirError('')
    } catch (reason) {
      setDirError(String(reason))
    }
  }

  const clearDir = () => {
    setSaveDir('')
    saveSaveDir('')
    setDirError('')
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="设置"
      closeButton
      snapPoints={[2 / 3]}
      className="settings-sheet"
    >
      <div className="settings" ref={trackScroll}>
        <section className="settings-group" aria-labelledby="settings-keys">
          <h3 className="settings-group-title" id="settings-keys">
            快捷键
          </h3>

          <div className="settings-rows">
            {FIELDS.map(field => (
              <div className="settings-row" key={field.key}>
                <span className="settings-label">
                  {field.label}
                  <span className="settings-hint">{field.hint}</span>
                </span>
                <Button
                  variant="glass"
                  size="md"
                  data-lg-no-drag
                  className={`shortcut-field${recording === field.key ? ' is-recording' : ''}`}
                  aria-label={`${field.label}快捷键：${hotkeys[field.key]}`}
                  onClick={() => {
                    setError('')
                    setRecording(field.key)
                  }}
                >
                  {recording === field.key ? (
                    <span className="shortcut-prompt">按下快捷键…</span>
                  ) : (
                    hotkeys[field.key].split('+').map(part => <kbd key={part}>{part}</kbd>)
                  )}
                </Button>
              </div>
            ))}
          </div>

          <p className="settings-note">点击后按下新的组合，至少带 Ctrl、Alt、Shift 或 Win。</p>
          {error ? <p className="settings-error">{error}</p> : null}
        </section>

        <section className="settings-group" aria-labelledby="settings-window">
          <h3 className="settings-group-title" id="settings-window">
            窗口
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                关闭窗口时
                <span className="settings-hint">后台运行时，剪贴板快捷键和托盘仍然可用</span>
              </span>
              <SegmentedControl
                size="sm"
                data-lg-no-drag
                items={[
                  { value: 'background', label: '后台运行' },
                  { value: 'quit', label: '直接退出' },
                ]}
                value={closeBehavior}
                onValueChange={value => {
                  const next = value as CloseBehavior
                  setCloseBehavior(next)
                  saveCloseBehavior(next)
                }}
              />
            </div>
          </div>
        </section>

        <section className="settings-group" aria-labelledby="settings-file">
          <h3 className="settings-group-title" id="settings-file">
            文件
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">
                保存位置
                <span className="settings-hint">
                  {saveDir ? '新便笺直接保存到这个文件夹' : '每次保存时询问'}
                </span>
              </span>
              <div className="settings-actions">
                {saveDir ? (
                  <Button variant="glass" size="md" data-lg-no-drag onClick={clearDir}>
                    恢复默认
                  </Button>
                ) : null}
                <Button variant="glass" size="md" data-lg-no-drag onClick={() => void chooseDir()}>
                  选择…
                </Button>
              </div>
            </div>
          </div>
          {saveDir ? (
            <p className="settings-path" title={saveDir}>
              {saveDir}
            </p>
          ) : null}
          {dirError ? <p className="settings-error">{dirError}</p> : null}
        </section>

        <section className="settings-group" aria-labelledby="settings-about">
          <h3 className="settings-group-title" id="settings-about">
            关于
          </h3>
          <div className="settings-rows">
            <div className="settings-row">
              <span className="settings-label">版本</span>
              <span className="settings-value">{version}</span>
            </div>
          </div>
        </section>
      </div>
      {scroll ? <SheetScrollbar scroller={scroll.scroller} host={scroll.host} /> : null}
    </Sheet>
  )
}
