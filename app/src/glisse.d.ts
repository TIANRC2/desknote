export {}

declare module 'glisse' {
  /** 清掉玻璃残留的内联 rim、SVG 滤镜与缓存。 */
  export function clearGlass(): void
  /** 切回玻璃风格时为已挂载的元素补画 rim 和折射滤镜。 */
  export function repaintGlass(): void
}
