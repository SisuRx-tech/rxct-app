import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { readFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const certPath = join(homedir(), '.config/rxct-certs/rxct.pem')
const keyPath = join(homedir(), '.config/rxct-certs/rxct-key.pem')

function copyLocalOcrAssets() {
  return {
    name: 'copy-local-ocr-assets',
    configResolved(config) {
      const publicOcr = join(config.root, 'public/ocr')
      const publicCore = join(publicOcr, 'core')
      mkdirSync(publicCore, { recursive: true })
      copyFileSync(
        join(config.root, 'node_modules/tesseract.js/dist/worker.min.js'),
        join(publicOcr, 'worker.min.js'),
      )
      ;[
        'tesseract-core-lstm.wasm.js',
        'tesseract-core-lstm.wasm',
        'tesseract-core-simd-lstm.wasm.js',
        'tesseract-core-simd-lstm.wasm',
        'tesseract-core-relaxedsimd-lstm.wasm.js',
        'tesseract-core-relaxedsimd-lstm.wasm',
      ].forEach((file) => copyFileSync(
        join(config.root, 'node_modules/tesseract.js-core', file),
        join(publicCore, file),
      ))
    },
  }
}

const localHttps =
  existsSync(certPath) && existsSync(keyPath)
    ? {
        cert: readFileSync(certPath),
        key: readFileSync(keyPath),
      }
    : undefined

export default defineConfig({
  preview: {
    host: '0.0.0.0',
    port: 4173,
    ...(localHttps ? { https: localHttps } : {}),
  },

  plugins: [
    react(),
    copyLocalOcrAssets(),

    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'favicon.png',
        'apple-touch-icon.png',
        'rxct-logo.png',
        'rxct-x-mark.png',
        'rxct-x-icon-192.png',
        'rxct-x-icon-512.png',
        'rxct-maskable-512.png',
      ],
      manifest: {
        name: 'RxCT',
        short_name: 'RxCT',
        description: 'Your pharmacy learning workspace.',
        background_color: '#164b45',
        theme_color: '#164b45',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        icons: [
          {
            src: '/rxct-x-icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/rxct-x-icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/rxct-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2,gz,wasm}'],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
    }),
  ],
})
