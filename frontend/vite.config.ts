import path from "path"
import react from "@vitejs/plugin-react"
import { VitePWA } from "vite-plugin-pwa"
import { defineConfig } from "vite"

// 开发 / 预览时把 API 转发到本机后端，让「页面 origin」和「接口 origin」变成同一个，
// 这样会话 cookie（SameSite=Lax）能正常携带，后端的同源写校验也能通过。
//   - changeOrigin 必须为 false：保留原始 Host 头。后端 _auth_guard 要求
//     Origin 的 netloc 等于 Host（backend/src/main.py），改写 Host 会让写请求 403。
//   - 默认 7777：Electron dev 壳拉起的后端就在 7777（desktop/app/electron/main.js 里 ZHISHI_PORT）。
//     用 start.bat 起后端（17777）时改用：
//     ZHISHI_DEV_BACKEND=http://127.0.0.1:17777 npm run dev
const BACKEND_TARGET = process.env.ZHISHI_DEV_BACKEND || "http://127.0.0.1:7777"

const backendProxy = {
  // 出题旁路走 WebSocket（/api/v1/questions/jobs/:id/stream），所以 ws: true
  "/api": { target: BACKEND_TARGET, changeOrigin: false, ws: true },
  "/health": { target: BACKEND_TARGET, changeOrigin: false },
}

// https://vite.dev/config/
export default defineConfig({
  base: '/',
  server: {
    host: true, // 监听 0.0.0.0，暴露到局域网
    port: 5173,
    // 编辑器/Playwright 临时下载与产物目录在 Windows 下会被锁，Vite 监听它会 EBUSY 崩掉；忽略掉
    watch: {
      ignored: [
        "**/*.tmpdir/**",
        "**/.*.tmpdir/**",
        "**/.playwright-results/**",
        "**/playwright-report/**",
        "**/*.crdownload",
      ],
    },
    proxy: { ...backendProxy },
  },
  preview: {
    proxy: { ...backendProxy },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false,
      includeAssets: ["logo.png", "logo.jpg"],
      manifest: {
        name: "竹渐",
        short_name: "竹渐",
        description: "可验证的个人认知学习工作台 — 资料伴读、智能出题、关卡刷题与 Tina 辅导",
        lang: "zh-CN",
        theme_color: "#7B9C9A",
        background_color: "#FAF9F8",
        display: "standalone",
        orientation: "any",
        start_url: "/",
        icons: [
          {
            src: "logo-192.png?v=3",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "logo.png?v=3",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "logo-maskable.png?v=3",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // 富文本编辑器（Tiptap）使主包超过默认 2 MiB 预缓存上限；大体积本地可变字体改走运行时缓存
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        globPatterns: ["**/*.{js,css,html,png,jpg,jpeg,svg,ico,woff2}"],
        globIgnores: ["fonts/noto-sans-sc/**"],
        navigateFallback: "index.html",
        // 后端 API / 清缓存入口走网络，不做缓存
        navigateFallbackDenylist: [/^\/api\//, /\/api\//, /^\/health$/],
        runtimeCaching: [
          {
            urlPattern: /\/fonts\/.*\.woff2$/i,
            handler: "CacheFirst",
            options: {
              cacheName: "local-fonts",
              expiration: { maxEntries: 8, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts",
              expiration: { maxEntries: 10, maxAgeSeconds: 60 * 60 * 24 * 365 },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
})