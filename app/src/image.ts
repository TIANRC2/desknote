const ATTACHMENT_PREFIX = 'attachment://'

export function isImageFile(file: File) {
  return file.type.startsWith('image/')
}

export function attachmentRef(key: string) {
  return ATTACHMENT_PREFIX + key
}

export function attachmentKey(src: string) {
  return src.startsWith(ATTACHMENT_PREFIX)
    ? src.slice(ATTACHMENT_PREFIX.length)
    : null
}

// Windows 下自定义协议固定是 http://<scheme>.localhost/<key>
export function imageSrc(src: string) {
  const key = attachmentKey(src)
  if (!key) return src
  const protocol = location.protocol === 'https:' ? 'https:' : 'http:'
  return `${protocol}//attachment.localhost/${encodeURIComponent(key)}`
}

export function isImageSource(src: string | null | undefined): src is string {
  return !!src && (src.startsWith('data:image/') || src.startsWith(ATTACHMENT_PREFIX))
}

// 原样保存粘贴/拖入的图片和文件，不缩放、不重新编码，大图看到的就是原始分辨率
export function fileToDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
