import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { Button, ContextMenu } from 'glisse'
import { DrawSurface, PEN_BY_ID, PENS, Toolbar, toPng, useDrawing } from 'drawesome'
import type { Stroke, ToolId, ToolState } from 'drawesome'
import 'drawesome/styles.css'
import { copyImage } from './clipboard'
import { imageSrc } from './image'

const MIN_SCALE = 0.25
const MAX_SCALE = 8
const clampScale = (value: number) =>
  Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))

type ShapeKind = 'rect' | 'ellipse' | 'arrow'
type ShapeTool = ShapeKind | 'text'

type ShapeAnnotation = {
  kind: ShapeKind
  x1: number
  y1: number
  x2: number
  y2: number
  color: string
  width: number
  opacity: number
}

type TextAnnotation = {
  kind: 'text'
  x: number
  y: number
  text: string
  color: string
  size: number
  opacity: number
}

type Annotation = ShapeAnnotation | TextAnnotation

const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'

const PENS_IN_BAR = PENS.filter(pen => pen.id === 'marker' || pen.id === 'highlighter')

const SWATCHES = ['#111111', '#ff3b30', '#ff9500', '#34c759', '#007aff']

type Snapshot = { strokes: Stroke[]; annotations: Annotation[] }

function arrowHead(a: ShapeAnnotation) {
  const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1)
  const length = 10 + a.width * 2
  return {
    p1: [
      a.x2 - length * Math.cos(angle - 0.5),
      a.y2 - length * Math.sin(angle - 0.5),
    ],
    p2: [
      a.x2 - length * Math.cos(angle + 0.5),
      a.y2 - length * Math.sin(angle + 0.5),
    ],
  }
}

function paintAnnotation(ctx: CanvasRenderingContext2D, a: Annotation) {
  ctx.save()
  ctx.globalAlpha = a.opacity
  ctx.strokeStyle = a.color
  ctx.fillStyle = a.color
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  if (a.kind === 'text') {
    ctx.font = `${a.size}px ${FONT_STACK}`
    ctx.textBaseline = 'top'
    ctx.fillText(a.text, a.x, a.y)
    ctx.restore()
    return
  }
  ctx.lineWidth = a.width
  if (a.kind === 'arrow') {
    const { p1, p2 } = arrowHead(a)
    ctx.beginPath()
    ctx.moveTo(a.x1, a.y1)
    ctx.lineTo(a.x2, a.y2)
    ctx.moveTo(p1[0], p1[1])
    ctx.lineTo(a.x2, a.y2)
    ctx.lineTo(p2[0], p2[1])
    ctx.stroke()
  } else {
    const x = Math.min(a.x1, a.x2)
    const y = Math.min(a.y1, a.y2)
    const w = Math.abs(a.x2 - a.x1)
    const h = Math.abs(a.y2 - a.y1)
    if (a.kind === 'rect') {
      ctx.strokeRect(x, y, w, h)
    } else {
      ctx.beginPath()
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
      ctx.stroke()
    }
  }
  ctx.restore()
}

function AnnotationShape({ a }: { a: Annotation }) {
  if (a.kind === 'text') {
    return (
      <text
        x={a.x}
        y={a.y}
        fill={a.color}
        fillOpacity={a.opacity}
        fontSize={a.size}
        fontFamily={FONT_STACK}
        dominantBaseline="hanging"
      >
        {a.text}
      </text>
    )
  }
  const common = {
    stroke: a.color,
    strokeOpacity: a.opacity,
    strokeWidth: a.width,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    fill: 'none',
  }
  if (a.kind === 'arrow') {
    const { p1, p2 } = arrowHead(a)
    return (
      <path
        d={`M${a.x1} ${a.y1}L${a.x2} ${a.y2}M${p1[0]} ${p1[1]}L${a.x2} ${a.y2}L${p2[0]} ${p2[1]}`}
        {...common}
      />
    )
  }
  const x = Math.min(a.x1, a.x2)
  const y = Math.min(a.y1, a.y2)
  const w = Math.abs(a.x2 - a.x1)
  const h = Math.abs(a.y2 - a.y1)
  return a.kind === 'rect' ? (
    <rect x={x} y={y} width={w} height={h} {...common} />
  ) : (
    <ellipse cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} {...common} />
  )
}

export function ImageViewer({
  src,
  onClose,
  onSave,
  onShift,
}: {
  src: string
  onClose: () => void
  onSave: (src: string) => void | Promise<void>
  onShift: (step: number) => void
}) {
  const display = imageSrc(src)
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [editing, setEditing] = useState(false)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [ratio, setRatio] = useState(1)
  const overlayRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(
    null,
  )

  const copy = useCallback(() => {
    void copyImage(src).catch(error => console.error('copy image failed', error))
  }, [src])

  const baseDrawing = useDrawing()
  const [annotations, setAnnotations] = useState<Annotation[]>([])
  const annotationsRef = useRef<Annotation[]>([])
  annotationsRef.current = annotations
  const historyRef = useRef<Snapshot[]>([])
  const futureRef = useRef<Snapshot[]>([])
  const [historyInfo, setHistoryInfo] = useState({
    canUndo: false,
    canRedo: false,
  })

  // 笔画和图形共用一个历史：撤销/重做/清空对两者一起生效
  const pushHistory = () => {
    historyRef.current.push({
      strokes: baseDrawing.strokes,
      annotations: annotationsRef.current,
    })
    futureRef.current = []
    setHistoryInfo({ canUndo: true, canRedo: false })
  }

  const drawing = useMemo(
    () => ({
      ...baseDrawing,
      commit: (next: Stroke[]) => {
        pushHistory()
        baseDrawing.commit(next)
      },
    }),
    [baseDrawing],
  )

  const [tool, setTool] = useState<ToolState>({
    active: 'marker',
    color: '#111111',
    size: PEN_BY_ID.marker.defaultSize,
    opacity: PEN_BY_ID.marker.defaultOpacity,
    eraserSize: 28,
  })
  const [shapeTool, setShapeTool] = useState<ShapeTool | null>(null)
  const [draft, setDraft] = useState<ShapeAnnotation | null>(null)
  const [textDraft, setTextDraft] = useState<{
    x: number
    y: number
    value: string
  } | null>(null)
  const shapeStart = useRef<{ x: number; y: number } | null>(null)
  // 标注时按住空格临时切到平移，松开回到画笔
  const [spaceDown, setSpaceDown] = useState(false)

  useEffect(() => {
    const onDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return
      }
      // 按住空格时不要顺手触发刚点过的按钮
      if (target instanceof HTMLElement && target.tagName === 'BUTTON') {
        event.preventDefault()
      }
      setSpaceDown(true)
    }
    const onUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceDown(false)
    }
    const onBlur = () => setSpaceDown(false)
    document.addEventListener('keydown', onDown)
    document.addEventListener('keyup', onUp)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('keydown', onDown)
      document.removeEventListener('keyup', onUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
        // 正在输入标注文字时把复制留给输入框
        if (textDraft) return
        event.preventDefault()
        copy()
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        // 标注和输入文字时方向键归它们自己用
        if (editing || textDraft) return
        event.preventDefault()
        event.stopPropagation()
        onShift(event.key === 'ArrowLeft' ? -1 : 1)
        return
      }
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      if (textDraft) {
        setTextDraft(null)
        return
      }
      if (editing) {
        cancelEditing()
        return
      }
      onClose()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose, onShift, textDraft, editing, copy])

  // React 的 onWheel 是 passive 的，preventDefault 拦不住，自己挂原生监听
  useEffect(() => {
    const el = overlayRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      setScale(value => clampScale(value * (event.deltaY < 0 ? 1.1 : 1 / 1.1)))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    if (!editing) return
    const img = imgRef.current
    if (img?.complete && img.naturalWidth) {
      setNatural({ w: img.naturalWidth, h: img.naturalHeight })
      setRatio(img.clientWidth / img.naturalWidth)
    }
  }, [editing])

  // 进入/退出标注都保留当前的缩放和位置，方便对着同一处画
  const resetDrawing = () => {
    baseDrawing.reset([])
    historyRef.current = []
    futureRef.current = []
    setHistoryInfo({ canUndo: false, canRedo: false })
    setAnnotations([])
    setDraft(null)
    setTextDraft(null)
    setShapeTool(null)
  }

  const startEditing = () => {
    resetDrawing()
    setEditing(true)
  }

  // 右上角的叉在标注时只退出标注，丢弃这次改动
  function cancelEditing() {
    resetDrawing()
    setEditing(false)
  }

  const restore = (snapshot: Snapshot) => {
    baseDrawing.reset(snapshot.strokes)
    setAnnotations(snapshot.annotations)
  }

  const undoAll = () => {
    const previous = historyRef.current.pop()
    if (!previous) return
    futureRef.current.push({
      strokes: baseDrawing.strokes,
      annotations: annotationsRef.current,
    })
    restore(previous)
    setHistoryInfo({ canUndo: historyRef.current.length > 0, canRedo: true })
  }

  const redoAll = () => {
    const next = futureRef.current.pop()
    if (!next) return
    historyRef.current.push({
      strokes: baseDrawing.strokes,
      annotations: annotationsRef.current,
    })
    restore(next)
    setHistoryInfo({ canUndo: true, canRedo: futureRef.current.length > 0 })
  }

  const clearAll = () => {
    if (!baseDrawing.strokes.length && !annotationsRef.current.length) return
    pushHistory()
    restore({ strokes: [], annotations: [] })
  }

  const addAnnotation = (annotation: Annotation) => {
    pushHistory()
    setAnnotations(list => [...list, annotation])
  }

  const selectTool = (id: ToolId) => {
    setShapeTool(null)
    setTextDraft(null)
    setTool(current => {
      if (id === 'eraser') return { ...current, active: 'eraser' }
      const pen = PEN_BY_ID[id]
      return {
        ...current,
        active: id,
        size: pen.defaultSize,
        opacity: pen.defaultOpacity,
        color: pen.defaultColor ?? current.color,
      }
    })
  }

  const patchTool = (patch: Partial<ToolState>) => {
    setTool(current => ({ ...current, ...patch }))
  }

  const toggleShapeTool = (kind: ShapeTool) => {
    setTextDraft(null)
    setShapeTool(current => (current === kind ? null : kind))
  }

  const surfaceTool =
    tool.active === 'eraser'
      ? ({ kind: 'eraser', size: tool.eraserSize } as const)
      : ({
          kind: 'pen',
          pen: tool.active,
          color: tool.color,
          size: tool.size,
          opacity: tool.opacity,
        } as const)

  const boardPoint = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return {
      x: ((event.clientX - rect.left) / rect.width) * (natural?.w ?? 1),
      y: ((event.clientY - rect.top) / rect.height) * (natural?.h ?? 1),
    }
  }

  const onShapeDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!shapeTool || !natural || spaceDown) return
    event.preventDefault()
    const point = boardPoint(event)
    if (shapeTool === 'text') {
      setTextDraft({ ...point, value: '' })
      return
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 合成事件或指针已释放时捕获会失败，不影响绘制
    }
    shapeStart.current = point
    setDraft({
      kind: shapeTool,
      x1: point.x,
      y1: point.y,
      x2: point.x,
      y2: point.y,
      color: tool.color,
      width: Math.max(2, tool.size),
      opacity: tool.opacity,
    })
  }

  const onShapeMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (!shapeStart.current || !draft) return
    const point = boardPoint(event)
    setDraft({ ...draft, x2: point.x, y2: point.y })
  }

  const onShapeUp = () => {
    if (draft && shapeStart.current) {
      const far =
        Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) > 4
      if (far) addAnnotation(draft)
    }
    setDraft(null)
    shapeStart.current = null
  }

  const commitText = () => {
    if (!textDraft) return
    const text = textDraft.value.trim()
    if (text) {
      addAnnotation({
        kind: 'text',
        x: textDraft.x,
        y: textDraft.y,
        text,
        color: tool.color,
        size: Math.max(16, tool.size * 6),
        opacity: tool.opacity,
      })
    }
    setTextDraft(null)
  }

  const finishEditing = async () => {
    const img = imgRef.current
    if (!img || !natural) return
    const canvas = document.createElement('canvas')
    canvas.width = natural.w
    canvas.height = natural.h
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    if (drawing.strokes.length) {
      const strokes = await toPng(drawing.strokes, natural.w, natural.h, null, 1)
      const bitmap = await createImageBitmap(strokes)
      ctx.drawImage(bitmap, 0, 0)
      bitmap.close()
    }
    const pending = textDraft?.value.trim()
      ? [
          ...annotations,
          {
            kind: 'text' as const,
            x: textDraft.x,
            y: textDraft.y,
            text: textDraft.value.trim(),
            color: tool.color,
            size: Math.max(16, tool.size * 6),
            opacity: tool.opacity,
          },
        ]
      : annotations
    for (const annotation of pending) paintAnnotation(ctx, annotation)
    // 等图片存进附件缓存再退出编辑，避免紧接着保存便笺时存下旧图
    await onSave(canvas.toDataURL('image/png'))
    setEditing(false)
  }

  return (
    <ContextMenu
      aria-label="图片菜单"
      // 浮层盖在便笺上，右键菜单别落到下面的编辑器
      onContextMenu={event => event.stopPropagation()}
      items={[
        {
          label: (
            <>
              复制图片<span className="ctx-hint">Ctrl+C</span>
            </>
          ),
          onSelect: copy,
        },
      ]}
    >
    <div
      ref={overlayRef}
      className={`image-preview${editing && spaceDown ? ' is-panning' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="查看图片"
      tabIndex={-1}
      autoFocus
      onClick={event => {
        // 点背景才收起，图片本身是“正在查看”的对象；标注时不误关
        if (event.target === event.currentTarget && !editing) onClose()
      }}
      onMouseDown={event => {
        if (event.button !== 0) return
        // 标注时按住空格才能拖动图片，其余点击交给画布
        if (editing ? !spaceDown : !(event.target instanceof HTMLImageElement)) return
        dragRef.current = {
          x: event.clientX,
          y: event.clientY,
          ox: offset.x,
          oy: offset.y,
        }
        event.preventDefault()
      }}
      onMouseMove={event => {
        const drag = dragRef.current
        if (!drag) return
        if (!(event.buttons & 1)) {
          dragRef.current = null
          return
        }
        setOffset({
          x: drag.ox + event.clientX - drag.x,
          y: drag.oy + event.clientY - drag.y,
        })
      }}
      onMouseUp={() => {
        dragRef.current = null
      }}
      onMouseLeave={() => {
        dragRef.current = null
      }}
    >
      {editing ? (
        <div
          className="image-edit"
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
        >
          <img
            ref={imgRef}
            // 图片走自定义协议，跨源取图后画到 canvas 需要 CORS；要在 src 之前设
            crossOrigin="anonymous"
            src={display}
            alt=""
            draggable={false}
            onLoad={event => {
              const img = event.currentTarget
              setNatural({ w: img.naturalWidth, h: img.naturalHeight })
              setRatio(img.clientWidth / img.naturalWidth)
            }}
          />
          {natural && (
            <>
              <DrawSurface
                drawing={drawing}
                board={natural}
                background="transparent"
                tool={surfaceTool}
                disabled={shapeTool !== null || spaceDown}
                className="image-edit-surface"
              />
              <svg
                className={`image-edit-shapes${shapeTool ? ' is-active' : ''}${
                  shapeTool === 'text' ? ' is-text' : ''
                }${spaceDown ? ' is-panning' : ''}`}
                viewBox={`0 0 ${natural.w} ${natural.h}`}
                onPointerDown={onShapeDown}
                onPointerMove={onShapeMove}
                onPointerUp={onShapeUp}
              >
                {annotations.map((annotation, index) => (
                  <AnnotationShape key={index} a={annotation} />
                ))}
                {draft && <AnnotationShape a={draft} />}
              </svg>
            </>
          )}
          {textDraft && natural && (
            <input
              className="image-edit-text"
              autoFocus
              value={textDraft.value}
              placeholder="输入文字"
              style={{
                left: `${(textDraft.x / natural.w) * 100}%`,
                top: `${(textDraft.y / natural.h) * 100}%`,
                color: tool.color,
                fontSize: `${Math.max(16, tool.size * 6) * ratio}px`,
              }}
              onChange={event => {
                const value = event.target.value
                setTextDraft(current => (current ? { ...current, value } : current))
              }}
              onBlur={commitText}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitText()
                }
              }}
            />
          )}
        </div>
      ) : (
        <img
          src={display}
          alt=""
          draggable={false}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          }}
        />
      )}
      {/* 直接复用顶栏的排布和按钮尺寸，位置和便笺里的完全一致 */}
      <div className="topbar image-preview-bar">
        <div className="top-toolbar image-preview-actions">
          <Button
            size="md"
            aria-label={editing ? '完成' : '编辑'}
            title={editing ? '完成标注' : '编辑图片'}
            variant={editing ? 'filled' : undefined}
            onClick={editing ? () => void finishEditing() : startEditing}
            icon={
              editing ? (
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m3.5 8.5 3 3 6-7" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.8 2.6a1.6 1.6 0 0 1 2.3 2.3L5.4 12.6l-3 .7.7-3z" />
                </svg>
              )
            }
          />
        </div>
        <Button
          className="image-preview-close"
          variant="filled"
          tint="rgba(255, 59, 48, 0.75)"
          aria-label={editing ? '退出编辑' : '关闭'}
          title={editing ? '退出编辑，不保存 (Esc)' : '关闭 (Esc)'}
          onClick={editing ? cancelEditing : onClose}
          icon={
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="m4 4 8 8M12 4l-8 8" />
            </svg>
          }
        />
      </div>

      {editing && natural && (
        <div className="image-edit-bars">
          <div className="image-edit-shapebar" role="toolbar" aria-label="标注工具">
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'rect' || undefined}
              aria-label="矩形"
              title="矩形"
              onClick={() => toggleShapeTool('rect')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5">
                <rect x="3.2" y="4.7" width="11.6" height="8.6" rx="1.2" />
              </svg>
            </button>
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'ellipse' || undefined}
              aria-label="椭圆"
              title="椭圆"
              onClick={() => toggleShapeTool('ellipse')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5">
                <ellipse cx="9" cy="9" rx="6" ry="4.4" />
              </svg>
            </button>
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'arrow' || undefined}
              aria-label="箭头"
              title="箭头"
              onClick={() => toggleShapeTool('arrow')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 14 14 4M14 4H9.2M14 4v4.8" />
              </svg>
            </button>
            <button
              type="button"
              className="image-edit-shapebtn"
              data-active={shapeTool === 'text' || undefined}
              aria-label="文字"
              title="文字"
              onClick={() => toggleShapeTool('text')}
            >
              <svg width="24" height="24" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M4 4.5h10M9 4.5v9M6.8 13.5h4.4" />
              </svg>
            </button>
          </div>
          <div className="sd image-edit-bar" data-theme="light">
            <Toolbar
              tool={tool}
              inkFor={id => PEN_BY_ID[id].defaultColor ?? tool.color}
              pens={PENS_IN_BAR}
              swatches={SWATCHES}
              controls={{ custom: false, minimize: false }}
              onSelect={selectTool}
              onChange={patchTool}
              canUndo={historyInfo.canUndo}
              canRedo={historyInfo.canRedo}
              onUndo={undoAll}
              onRedo={redoAll}
              onClear={clearAll}
              hasStrokes={drawing.strokes.length > 0 || annotations.length > 0}
              theme="light"
              placement="bottom"
            />
          </div>
        </div>
      )}
    </div>
    </ContextMenu>
  )
}
