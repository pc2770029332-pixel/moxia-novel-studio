/* ⚠️ 必须用「默认导入 + 取属性」：JSON 模块按规范只提供 default 导出，
   写成 `import { version }` 虽然能用，但每次构建都会告警。 */
import pkg from './package.json' with { type: 'json' }
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/* 版本号只认 package.json 一处，别再往代码里手抄——
   之前设置页底部那个「v0.3.7」就是手抄的，一路落后了好几个版本没人发现。 */

export default defineConfig({
  base: './',
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    host: '127.0.0.1',
    port: 5199,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    target: 'es2019',
    assetsInlineLimit: 0,
  },
})
