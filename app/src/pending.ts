// 本窗口正在写缓存的附件占位；保存和关窗要等它们回填完再落盘
const pending = new Set<string>()
let waiters: ((failed: boolean) => void)[] = []
let failed = false

export function beginPending(token: string) {
  pending.add(token)
}

export function endPending(token: string) {
  if (!pending.delete(token)) return
  settle()
}

export function failPending(token: string) {
  failed = true
  endPending(token)
}

export function hasPending() {
  return pending.size > 0
}

// 等这批附件全部结束；false 表示期间有附件导入失败
export function waitForPending(): Promise<boolean> {
  if (!pending.size) return Promise.resolve(false)
  failed = false
  return new Promise(resolve => waiters.push(resolve))
}

function settle() {
  if (pending.size) return
  const value = failed
  failed = false
  for (const resolve of waiters.splice(0)) resolve(value)
}
