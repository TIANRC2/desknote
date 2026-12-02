export function isImageFile(file: File) {
  return file.type.startsWith('image/')
}

// 原样保存粘贴/拖入的图片，不缩放、不重新编码，大图看到的就是原始分辨率
export function imageFileToDataUrl(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}
