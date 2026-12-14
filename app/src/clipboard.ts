import type { Editor } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'
import { invoke } from '@tauri-apps/api/core'
import {
  captureDeletion,
  deleteCaptured,
  selectedImagePositions,
  selectedTextRanges,
} from './extensions'
import type { DeletionPlan } from './extensions'
import { isImageSource } from './image'
import { loadDeleteOnPaste } from './settings'

export type ClipboardFile = { name: string; file: string }

// 粘贴按片段分步投放：图片一段、文字一段、文件一段……
export type ClipboardSegment = {
  html: string
  text: string
  images: string[]
  files: ClipboardFile[]
  end: boolean
}

export type ClipboardPayload = {
  html: string
  text: string
  preview: string
  images: string[]
  files: ClipboardFile[]
  segments: ClipboardSegment[]
}

// pending：有附件还在写缓存，剪贴板没有改动，复制/剪切要等它完成
export type CopyOutcome = { complete: boolean; pending: boolean }

export function isTauri() {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// 最近一次复制出去的选区；对方粘贴后按它删原文
let pendingCut: DeletionPlan | null = null

export function consumePendingCut(editor: Editor) {
  const plan = pendingCut
  pendingCut = null
  if (plan) deleteCaptured(editor, plan)
}

// 纯文本里块级元素之间补换行，和编辑器的 blockSeparator 一致
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIGURE',
  'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'LI', 'OL', 'P', 'PRE',
  'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL',
])

function blockText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  if (!(node instanceof HTMLElement)) return ''
  if (node.tagName === 'IMG' || node.classList.contains('note-file')) return ''
  if (node.tagName === 'BR') return '\n'
  const inner = Array.from(node.childNodes, blockText).join('')
  // 子块末尾已经有换行时不再补，避免列表后面多出一个空行
  return BLOCK_TAGS.has(node.tagName) && !inner.endsWith('\n') ? `${inner}\n` : inner
}

function escapeText(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

type SegmentKind = 'text' | 'image' | 'file' | 'mixed'

function segmentKind(node: Node): SegmentKind {
  if (!(node instanceof HTMLElement)) return 'text'
  const image = node.tagName === 'IMG' || node.querySelector('img') !== null
  const file = node.classList.contains('note-file') || node.querySelector('.note-file') !== null
  if (!image && !file) return 'text'
  if (image && file) return 'mixed'
  return blockText(node).trim() ? 'mixed' : image ? 'image' : 'file'
}

function inlineKind(node: Node): SegmentKind {
  if (!(node instanceof HTMLElement)) return 'text'
  if (node.tagName === 'IMG') return 'image'
  if (node.classList.contains('note-file')) return 'file'
  if (node.querySelector('img')) return 'image'
  if (node.querySelector('.note-file')) return 'file'
  return 'text'
}

type Draft = ClipboardSegment & { kind: SegmentKind }

function newDraft(kind: SegmentKind): Draft {
  return { kind, html: '', text: '', images: [], files: [], end: false }
}

function addContent(run: Draft, node: Node) {
  // 选区切在段落中间时顶层是裸文本，文本要转义后再进 HTML
  run.html +=
    node.nodeType === Node.TEXT_NODE
      ? escapeText(node.textContent ?? '')
      : (node as HTMLElement).outerHTML
  run.text += blockText(node)

  if (!(node instanceof HTMLElement)) return
  for (const element of [node, ...Array.from(node.querySelectorAll('*'))]) {
    if (element.tagName === 'IMG') {
      const src = element.getAttribute('src')
      if (isImageSource(src)) run.images.push(src)
    } else if (element.classList.contains('note-file')) {
      const file = element.getAttribute('data-file')
      if (file) run.files.push({ name: element.textContent?.trim() || '文件', file })
    }
  }
}

function wholeRun(node: Node): Draft {
  const run = newDraft(segmentKind(node))
  addContent(run, node)
  return run
}

// 一个段落内部也按类型切开：图片、文字、文件各自一步，
// 这样目标程序只认文件列表时，图片后面的文字也不会被丢掉
function blockRuns(node: HTMLElement): Draft[] {
  const children = Array.from(node.childNodes)
  const nested = Array.from(node.children).some(child => BLOCK_TAGS.has(child.tagName))
  if (nested || !children.length) {
    const run = wholeRun(node)
    run.end = true
    return [run]
  }

  const runs: Draft[] = []
  for (const child of children) {
    const kind = inlineKind(child)
    let run = runs[runs.length - 1]
    if (!run || run.kind !== kind) {
      run = newDraft(kind)
      runs.push(run)
    }
    addContent(run, child)
  }

  // 整段只有一种内容时保留段落自身的 HTML，标题、对齐等格式不丢
  if (runs.length === 1) runs[0].html = node.outerHTML
  runs[runs.length - 1].end = true
  return runs
}

// 按文档顺序切成片段，粘贴时分步投放；end 表示这一段后面还有换行
function splitSegments(holder: HTMLElement): ClipboardSegment[] {
  const drafts: Draft[] = []
  // 选区切在段落中间时，片段顶层是一串裸行内节点，它们属于同一行
  let lineOpen = false

  for (const node of Array.from(holder.childNodes)) {
    const bare =
      node.nodeType === Node.TEXT_NODE ||
      (node instanceof HTMLElement && !BLOCK_TAGS.has(node.tagName))
    if (bare) {
      const text = blockText(node)
      if (node.nodeType !== Node.TEXT_NODE || text.trim()) {
        drafts.push(wholeRun(node))
        lineOpen = true
      }
      continue
    }
    if (lineOpen) {
      drafts[drafts.length - 1].end = true
      lineOpen = false
    }
    drafts.push(...blockRuns(node as HTMLElement))
  }
  if (lineOpen) drafts[drafts.length - 1].end = true

  return drafts.map(({ html, text, images, files, end }) => ({
    html,
    text: text.replace(/\n+$/, ''),
    images,
    files,
    end,
  }))
}

export function getSelectionPayload(editor: Editor): ClipboardPayload | null {
  const ranges = selectedTextRanges(editor.state)
  const custom = selectedImagePositions(editor.state)
  if (!ranges.length && !custom.length) return null

  const serializer = DOMSerializer.fromSchema(editor.schema)
  const holder = document.createElement('div')
  const images: string[] = []
  const files: ClipboardFile[] = []

  let imageNumber = 0
  const preview: string[] = []
  // 标签前后留一个空格，拼成 "xxxxx 图片1 xxxxx 123.txt xxx" 这样的预览
  const addLabel = (label: string) => {
    if (preview.length && !/\s$/.test(preview[preview.length - 1])) preview.push(' ')
    preview.push(label)
    preview.push(' ')
  }

  // 选区外的图片按文档顺序补在文字前后；选区内的图片已经跟着切片走了
  const appendImage = (pos: number) => {
    const node = editor.state.doc.nodeAt(pos)
    if (node?.type.name !== 'image') return
    holder.appendChild(serializer.serializeNode(node))
    if (isImageSource(node.attrs.src)) {
      images.push(node.attrs.src)
      addLabel(`图片${++imageNumber}`)
    }
  }
  const inRanges = (pos: number) => ranges.some(range => pos >= range.from && pos < range.to)
  const sortedImages = [...custom].sort((a, b) => a - b)
  let nextImage = 0
  const appendImagesBefore = (limit: number) => {
    while (nextImage < sortedImages.length && sortedImages[nextImage] < limit) {
      const pos = sortedImages[nextImage++]
      if (!inRanges(pos)) appendImage(pos)
    }
  }

  const texts: string[] = []
  for (const { from, to } of ranges) {
    appendImagesBefore(from)

    const slice = editor.state.doc.cut(from, to)
    const fragment = document.createDocumentFragment()
    fragment.appendChild(serializer.serializeFragment(slice.content))

    if (preview.length && !/\s$/.test(preview[preview.length - 1])) preview.push(' ')
    // 按文档顺序把纯文本切成段，图片/文件名落在它原来的位置
    const walker = document.createTreeWalker(
      fragment,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    )
    let node: Node | null = walker.nextNode()
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        // 文件名的文字已经由外层 .note-file 的 addLabel 记过，别再记一遍
        if (!node.parentElement?.closest('.note-file')) preview.push(node.textContent ?? '')
      } else if (node instanceof HTMLImageElement) {
        const src = node.getAttribute('src')
        if (isImageSource(src)) images.push(src)
        addLabel(`图片${++imageNumber}`)
      } else if (node instanceof HTMLElement && node.classList.contains('note-file')) {
        const name = node.textContent?.trim() || '文件'
        const file = node.getAttribute('data-file')
        if (file) files.push({ name, file })
        addLabel(name)
      }
      node = walker.nextNode()
    }

    holder.appendChild(fragment)
    // 段落之间的换行由 blockSeparator 补，段内 <br>（hardBreak）要自己补，否则纯文本粘出去会连成一行
    texts.push(
      editor.state.doc.textBetween(
        from,
        to,
        '\n',
        node => (node.type.name === 'hardBreak' ? '\n' : ''),
      ),
    )
  }

  // 最后一段选区之后的图片补在末尾；pos === to 的图不在切片里（cut 是右开区间）
  appendImagesBefore(Infinity)

  const text = texts.filter(Boolean).join('\n')
  if (!holder.childNodes.length) return null
  return {
    html: holder.innerHTML,
    text,
    preview: preview.join('').trim() || text,
    images,
    files,
    segments: splitSegments(holder),
  }
}

// 复制单张图片：走和“选中图片复制”同一条路，桌面程序拿到的是临时文件 + HTML
export async function copyImage(src: string): Promise<void> {
  if (isTauri()) {
    await invoke('copy_selection', {
      html: `<img src="${src}" alt="">`,
      text: '',
      preview: '图片1',
      images: [src],
      files: [],
      segments: [],
      deleteOnPaste: false,
      cut: false,
    })
    return
  }

  const blob = await (await fetch(src)).blob()
  await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
}

// 复制成功后再删；附件缺失或剪贴板被占用时保留内容
export async function cutSelection(editor: Editor): Promise<void> {
  const pending = captureDeletion(editor)
  if (!pending.ranges.length) return
  const outcome = await copySelection(editor, true)
  // 附件还在保存：后端已经提示，剪切取消，原文保留
  if (outcome.pending) return
  if (!outcome.complete) {
    window.alert('图片或附件没有完整写进剪贴板，内容已保留')
    return
  }
  if (!deleteCaptured(editor, pending)) {
    window.alert('便笺在复制期间发生了变化，内容已保留')
  }
}

// 返回是否完整写入了图片和附件；剪切据此决定能不能删原内容。
// cut=true 表示剪切自己已经删了，不必等对方粘贴再删
export async function copySelection(editor: Editor, cut = false): Promise<CopyOutcome> {
  const payload = getSelectionPayload(editor)
  if (!payload) return { complete: true, pending: false }

  if (isTauri()) {
    const plan = !cut && loadDeleteOnPaste() ? captureDeletion(editor) : null
    const result = await invoke<CopyOutcome>('copy_selection', {
      ...payload,
      deleteOnPaste: plan !== null,
      cut,
    })
    // 被拦截时剪贴板没变，之前的待删除计划继续有效
    if (result.pending) return { complete: false, pending: true }
    // 复制后便笺内容变了就不按旧位置删，deleteCaptured 会自己判断
    pendingCut = result.complete && plan?.ranges.length ? plan : null
    return { complete: result.complete, pending: false }
  }

  const item = new ClipboardItem({
    'text/html': new Blob([payload.html], { type: 'text/html' }),
    'text/plain': new Blob([payload.text], { type: 'text/plain' }),
  })

  try {
    await navigator.clipboard.write([item])
    return { complete: true, pending: false }
  } catch {
    await navigator.clipboard.writeText(payload.text)
    return {
      complete: payload.images.length === 0 && payload.files.length === 0,
      pending: false,
    }
  }
}
