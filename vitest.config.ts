import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  // .vue compilation is needed by the admin-ui tests (apps/admin-ui/test).
  plugins: [vue()],
  resolve: {
    alias: {
      '@hundred-artisans/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    // apps/runtime/assets 是构建期暂存的 skill/工具链副本；apps/runtime/mcp 的
    // *.test.mjs 用的是 node:test——两者都不属于 vitest 套件（MCP 用例由根 test
    // 脚本里的 node --test 执行）。
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-ssr/**',
      '**/coverage/**',
      'apps/runtime/assets/**',
      'apps/runtime/mcp/**/*.test.mjs',
    ],
  },
})
