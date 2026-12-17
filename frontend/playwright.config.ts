import { defineConfig } from "@playwright/test"

const mockPort = 17788
const mock = `http://127.0.0.1:${mockPort}`
const baseURL = "http://127.0.0.1:5174"

export default defineConfig({
  testDir: "./e2e",
  // The mock controls and fixtures are shared by both projects. Each test resets them.
  workers: 1,
  timeout: 35_000,
  expect: { timeout: 8_000 },
  reporter: "list",
  outputDir: ".playwright-results",
  use: {
    baseURL,
    channel: process.env.PW_CHANNEL || "chrome",
    timezoneId: "Asia/Shanghai",
    serviceWorkers: "block",
    reducedMotion: "reduce",
    actionTimeout: 8_000,
  },
  projects: [
    { name: "Desktop", use: { viewport: { width: 1280, height: 800 } } },
    { name: "Tablet", use: { viewport: { width: 1024, height: 768 }, isMobile: false, hasTouch: true } },
    { name: "Mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: [
    { command: "node scripts/mock-preview-server.mjs", url: `${mock}/health`, env: { PORT: String(mockPort), MOCK_PLANNING_MODE: "enabled", MOCK_TODAY: "2026-12-16" } },
    { command: "npm run dev -- --host 127.0.0.1 --port 5174 --strictPort", url: baseURL,
      // Exercise release React behavior, including the real request lifetime.
      env: { NODE_ENV: "production", ZHISHI_DEV_BACKEND: mock, VITE_API_BASE: "" }, timeout: 60_000 },
  ],
})
