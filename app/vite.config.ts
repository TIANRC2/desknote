import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { fileURLToPath, URL } from 'node:url'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // 带实色模式守卫的 Glisse 副本（实色下跳过 rim / 折射生成），类型仍用包里的声明
      glisse: fileURLToPath(new URL('./src/vendor/glisse.js', import.meta.url)),
    },
  },
})
