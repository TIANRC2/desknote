export type StoredFileRef =
  | { type: 'image'; src: string }
  | { type: 'file'; name: string; file: string; mime: string; size: number }

const LIMIT = 200
const cache = new Map<string, StoredFileRef>()

const keyOf = (name: string, size: number, modified: number) =>
  `${name}\u0000${size}\u0000${modified}`

// shortcut: 只按文件名+大小+修改时间认定同一份文件，不同目录下元信息完全相同的
// 两个文件会被当成一个；需要更严格时在命中后再比对一小段内容
export function findFile(name: string, size: number, modified: number) {
  return cache.get(keyOf(name, size, modified)) ?? null
}

export function rememberFile(
  name: string,
  size: number,
  modified: number,
  stored: StoredFileRef,
) {
  // 引用原文件的条目随原文件变化，不放进缓存；切回单独保存后也不会复用旧引用
  const linkKey = stored.type === 'file' ? stored.file : stored.src
  if (linkKey.startsWith('link-') || linkKey.startsWith('attachment://link-')) return
  const key = keyOf(name, size, modified)
  cache.delete(key)
  cache.set(key, stored)
  if (cache.size > LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}
