/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron/simple'
import path from 'path'

const resolveAlias = (p: string) => path.resolve(__dirname, p).replace(/\\/g, '/')

export default defineConfig({
  resolve: {
    alias: [
      { find: '@shared', replacement: resolveAlias('src/shared') },
      { find: '@stores', replacement: resolveAlias('src/renderer/stores') },
      { find: '@hooks', replacement: resolveAlias('src/renderer/hooks') },
      { find: '@lib', replacement: resolveAlias('src/renderer/lib') },
      { find: '@components', replacement: resolveAlias('src/renderer/components') },
      { find: '@pages', replacement: resolveAlias('src/renderer/pages') },
    ],
  },
  test: {
    globals: true,
    environment: 'happy-dom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      lines: 70,
      functions: 70,
      branches: 70,
      statements: 70,
      exclude: [
        'node_modules/',
        'src/**/*.d.ts',
        'src/renderer/main.tsx',
        'src/renderer/electron.d.ts',
        'src/main/**/*.js',
        'src/preload/**/*.js',
        'src/preload/**/*.d.ts',
        'src/main/main.ts',
        'src/main/wireguard.ts',
        'src/preload/preload.ts',
        'src/preload/native-audio-loader.ts',
        'dist/',
        'dist-electron/',
        'build/',
        'release/',
        'src/test/**',
        'e2e/',
        'stress-tests/',
        'scripts/**',
      ],
      reporter: ['text', 'json', 'html', 'lcov'],
    },
  },
  plugins: [
    react(),
    electron({
      main: {
        entry: 'src/main/main.ts',
        onstart: (options: any) => options.startup(),
        vite: {
          resolve: {
            alias: [
              { find: '@shared', replacement: resolveAlias('src/shared') },
            ],
          },
          build: {
            sourcemap: true,
            minify: false,
            outDir: 'dist-electron/main',
            rollupOptions: { external: ['electron'] },
          },
        },
      },
      preload: {
        input: 'src/preload/preload.ts',
        vite: {
          resolve: {
            alias: [
              { find: '@shared', replacement: resolveAlias('src/shared') },
            ],
          },
          build: {
            sourcemap: true,
            minify: false,
            outDir: 'dist-electron/preload',
            // 覆盖 simple 模式默认的 .mjs 扩展名，main.ts 引用的是 preload.js
            rollupOptions: {
              output: {
                entryFileNames: '[name].js',
                chunkFileNames: '[name].js',
              },
            },
          },
        },
      },
    }),
  ],
  server: {
    port: 5176,
    host: true,
    // Z: 网络盘句柄预算紧：watch 默认递归扫到 native-screenshare/target（Rust 产物
    // 数千 .d/.rlib）与 release* / playwright-report / dist* 会 EMFILE 崩 dev。
    // 排除非源码目录（2026-12-03，dev 启动 EMFILE 实证）。
    watch: {
      ignored: [
        '**/native-screenshare/target/**',
        '**/release/**',
        '**/release-dev/**',
        '**/playwright-report/**',
        '**/dist/**',
        '**/dist-electron/**',
        '**/node_modules/**',
        '**/.vite/**',
      ],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/ws': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
  },
})
