export {}

declare module 'glisse' {
  /** 实色模式下不生成 rim；切回玻璃风格时为已挂载的元素补画。 */
  export function repaintGlass(): void
}
