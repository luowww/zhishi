import { test as base, expect, type APIRequestContext, type Page, type Request } from "@playwright/test"

const appOrigin = "http://127.0.0.1:5174"
const mock = "http://127.0.0.1:17788"

async function configure(request: APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post(`${mock}/__mock/config`, { data })
  expect(response.ok()).toBe(true)
}

const test = base.extend<{ guard: void }>({
  guard: [async ({ page, request }, use) => {
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    const failedRequests: string[] = []

    await page.exposeBinding("reportUiEnhancementRejection", (_source, message: string) => {
      pageErrors.push(`Unhandled rejection: ${message}`)
    })
    await page.addInitScript(() => {
      const report = (window as unknown as { reportUiEnhancementRejection: (message: string) => Promise<void> }).reportUiEnhancementRejection
      window.addEventListener("unhandledrejection", (event) => {
        void report(String(event.reason))
      })
    })
    page.on("pageerror", (error) => pageErrors.push(error.message))
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text())
    })
    page.on("response", (response) => {
      if (response.status() >= 400) {
        failedRequests.push(`${response.status()} ${response.request().method()} ${response.url()}`)
      }
    })
    page.on("requestfailed", (request) => {
      if (request.failure()?.errorText === "net::ERR_ABORTED") return
      failedRequests.push(`${request.failure()?.errorText} ${request.method()} ${request.url()}`)
    })

    await page.clock.setFixedTime(new Date("2026-12-16T00:00:00Z"))
    await configure(request, { reset: true, planningMode: "enabled" })
    // Acknowledge the seeded morning reminder so the rollover modal does not
    // block non-rollover E2E flows while keeping full planning/calendar features active.
    const ack = await request.post(`${mock}/api/v1/planning/reminders/morning-1/ack`, {
      data: { action: "dismissed" },
    })
    expect(ack.ok()).toBe(true)
    await use()

    expect.soft(pageErrors, "pageerror and unhandled rejections").toEqual([])
    expect.soft(consoleErrors, "console.error").toEqual([])
    expect.soft(failedRequests, "unexpected HTTP or transport failures").toEqual([])
  }, { auto: true }],
})

const companion = (page: Page, mobile: boolean) => mobile
  ? page.getByRole("dialog", { name: "Tina 伴读" })
  : page.getByTestId("tina-companion-rail")

async function openCompanion(page: Page, mobile: boolean) {
  if (mobile) {
    await page.getByRole("navigation", { name: "移动端主导航" }).getByRole("button", { name: "伴读" }).click()
  } else {
    await page.getByRole("button", { name: "Tina 伴读", exact: true }).click()
  }
  await expect(companion(page, mobile).getByRole("textbox", { name: "给 Tina 发消息" })).toBeVisible()
}

function waitForChat(page: Page) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.origin === appOrigin && response.request().method() === "POST" && url.pathname === "/api/v1/chat"
  }, { timeout: 12_000 })
}

test("9. 今日页顶部锚定、有/无任务日切换零跳动与切日定向动效", async ({ page, isMobile }) => {
  test.skip(isMobile, "顶部三分之一锚定与桌面切日节奏条为桌面/平板布局")

  await page.goto("/", { waitUntil: "networkidle" })
  const hero = page.getByRole("heading", { level: 1 })
  await expect(hero).toBeVisible()
  const initialBox = (await hero.boundingBox())!
  // Hero sits in upper third of desktop/tablet viewport (not centered halfway down)
  expect(initialBox.y).toBeLessThan(page.viewportSize()!.height * 0.4)

  const strip = page.getByRole("navigation", { name: "本周学习节奏" })
  await expect(strip).toBeVisible()

  // Switch forward to empty day (2026-12-17) -> animate-day-next + zero hero jump
  await strip.getByRole("button", { name: "2026-12-17", exact: true }).click()
  await expect(page.locator(".animate-day-next").filter({ visible: true })).toHaveCount(1)
  const emptyDayBox = (await hero.boundingBox())!
  expect(Math.abs(emptyDayBox.y - initialBox.y)).toBeLessThanOrEqual(2)

  // Switch backward to yesterday (2026-12-15) -> animate-day-prev + zero hero jump
  await strip.getByRole("button", { name: "2026-12-15", exact: true }).click()
  await expect(page.locator(".animate-day-prev").filter({ visible: true })).toHaveCount(1)
  const prevDayBox = (await hero.boundingBox())!
  expect(Math.abs(prevDayBox.y - initialBox.y)).toBeLessThanOrEqual(2)

  // Return to today -> animate-day-next
  await page.getByRole("button", { name: "回到今天" }).click()
  await expect(page.locator(".animate-day-next").filter({ visible: true })).toHaveCount(1)
})

test("10. 全局 Tina 与专项训练侧栏拖拽调宽、持久化、双击复位及日历容器自适应", async ({ page, isMobile }) => {
  test.skip(isMobile, "侧栏拖拽调宽为桌面/平板分栏能力")

  await page.goto("/", { waitUntil: "networkidle" })
  await openCompanion(page, false)

  const rail = companion(page, false)
  const separator = rail.getByRole("separator", { name: "调整 AI 侧栏宽度" })
  await expect(separator).toBeVisible()

  const initialWidth = Number(await separator.getAttribute("aria-valuenow"))
  const sepBox = (await separator.boundingBox())!
  // Drag left by 120px to widen right-docked Tina rail
  await page.mouse.move(sepBox.x + sepBox.width / 2, sepBox.y + sepBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(sepBox.x - 120, sepBox.y + sepBox.height / 2, { steps: 6 })
  await page.mouse.up()

  const widenedWidth = Number(await separator.getAttribute("aria-valuenow"))
  expect(widenedWidth).toBeGreaterThan(initialWidth + 60)

  // Reload and verify persisted width
  await page.reload({ waitUntil: "networkidle" })
  await openCompanion(page, false)
  const reloadedSeparator = companion(page, false).getByRole("separator", { name: "调整 AI 侧栏宽度" })
  await expect.poll(async () => Number(await reloadedSeparator.getAttribute("aria-valuenow"))).toBe(widenedWidth)

  // Navigate to Calendar and reopen wide Tina rail: verify @container keeps task pane readable (>= 300px)
  await page.goto("/calendar", { waitUntil: "networkidle" })
  await openCompanion(page, false)
  const taskRegion = page.getByRole("region", { name: "当天学习任务" })
  await expect(taskRegion).toBeVisible()
  const taskBox = (await taskRegion.boundingBox())!
  expect(taskBox.width).toBeGreaterThanOrEqual(300)

  // Double-click separator to reset width back to default
  const calSeparator = companion(page, false).getByRole("separator", { name: "调整 AI 侧栏宽度" })
  await calSeparator.dblclick()
  await expect.poll(async () => Number(await calSeparator.getAttribute("aria-valuenow"))).toBe(initialWidth)

  // Targeted training 3-column layout: dragging AI rail wide never crushes center question pane
  await page.goto("/practice?tab=weak", { waitUntil: "networkidle" })
  await page.getByRole("button", { name: "开始薄弱专项训练" }).click()
  await expect(page.getByRole("heading", { name: "薄弱专项训练" })).toBeVisible()

  const trainingSeparator = page.getByRole("separator", { name: "调整 AI 侧栏宽度" })
  await expect(trainingSeparator).toBeVisible()
  const trainSepBox = (await trainingSeparator.boundingBox())!
  await page.mouse.move(trainSepBox.x + trainSepBox.width / 2, trainSepBox.y + trainSepBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(trainSepBox.x - 320, trainSepBox.y + trainSepBox.height / 2, { steps: 8 })
  await page.mouse.up()

  const questionHeading = page.getByText("怎样判断一个关系是否自反？").first()
  await expect(questionHeading).toBeVisible()
  const questionBox = (await questionHeading.boundingBox())!
  expect(questionBox.width).toBeGreaterThanOrEqual(240)
})

test("11. 分页面上下文 Tina 推荐切换、空态顶对齐与跨路由零污染", async ({ page, isMobile }) => {
  await page.goto("/", { waitUntil: "networkidle" })
  await openCompanion(page, isMobile)
  const rail = companion(page, isMobile)

  // Today scene
  await expect(rail.getByText("今日 · 聚焦")).toBeVisible()
  await expect(rail.getByRole("button", { name: /排一排今日任务/ })).toBeVisible()

  // Visit Calendar and trigger "让 Tina 帮我调排期" which sets page context "学习排期"
  if (isMobile) await page.keyboard.press("Escape")
  await page.goto("/calendar", { waitUntil: "networkidle" })
  const calChat = waitForChat(page)
  await page.getByRole("button", { name: "让 Tina 帮我调排期" }).click()
  await (await calChat).finished()
  await expect(rail.getByText("学习排期", { exact: true })).toBeVisible()

  // Navigate to Notes -> context "学习排期" must be cleared, Notes suggestions shown
  if (isMobile) await page.keyboard.press("Escape")
  await page.goto("/notes", { waitUntil: "networkidle" })
  await openCompanion(page, isMobile)
  const newChatBtn = rail.getByRole("button", { name: "新对话" })
  if (await newChatBtn.isVisible()) await newChatBtn.click()
  await expect(rail.getByText("笔记 · 提炼")).toBeVisible()
  await expect(rail.getByText("学习排期", { exact: true })).toHaveCount(0)

  // Navigate to Library -> Library scene shown, no stale "学习排期" leaked into clicked prompt
  if (isMobile) await page.keyboard.press("Escape")
  await page.goto("/library", { waitUntil: "networkidle" })
  await openCompanion(page, isMobile)
  await expect(rail.getByText("资料 · 伴读")).toBeVisible()
  await expect(rail.getByText("学习排期", { exact: true })).toHaveCount(0)

  // Mobile/short viewport scrollTop stays at 0 in empty state
  const scrollTop = await rail.evaluate((el) => {
    const scroller = el.querySelector(".overflow-y-auto")
    return scroller ? scroller.scrollTop : 0
  })
  expect(scrollTop).toBe(0)

  // Click a contextual suggestion and verify clean POST /api/v1/chat without stale context
  const sentChat = waitForChat(page)
  await rail.getByRole("button", { name: /梳理核心框架/ }).click()
  const chatResponse = await sentChat
  const payload = chatResponse.request().postDataJSON() as { content?: string }
  expect(payload.content).toContain("核心框架")
  expect(payload.content).not.toContain("学习排期")
})

test("12. 账户 Popover 外观三态与单一设置入口、日历智能顺延自动预览", async ({ page, isMobile }) => {
  await page.goto("/calendar", { waitUntil: "networkidle" })

  // Smart reschedule on Calendar triggers autoPreview immediately without needing an extra click
  const previewReq = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.origin === appOrigin && response.request().method() === "POST" && url.pathname === "/api/v1/planning/preview"
  }, { timeout: 12_000 })
  await page.getByRole("button", { name: "智能顺延" }).click()
  expect((await previewReq).status()).toBe(200)

  const dialog = page.getByRole("dialog", { name: "智能顺延" })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText("补上等价关系练习")).toBeVisible()
  await expect(dialog.getByRole("button", { name: "就按这个安排" })).toBeVisible()
  await dialog.getByRole("button", { name: "关闭" }).first().click()
  await expect(dialog).toBeHidden()

  if (!isMobile) {
    // Desktop/Tablet sidebar footer account popover: single settings row + 3-icon appearance switch
    const accountTrigger = page.locator("aside").getByRole("button", { name: /林远|云端同步|已同步|待同步/ }).first()
    await expect(accountTrigger).toBeVisible()
    await accountTrigger.click()

    const appearanceGroup = page.getByRole("group", { name: "外观模式" })
    await expect(appearanceGroup).toBeVisible()
    await appearanceGroup.getByRole("button", { name: "深色" }).click()
    await expect(page.locator("html")).toHaveClass(/\bdark\b/)
    await appearanceGroup.getByRole("button", { name: "浅色" }).click()
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/)

    const settingsLinks = page.getByRole("button", { name: "设置", exact: true })
    await expect(settingsLinks).toHaveCount(1)
    await settingsLinks.click()
    await expect(page).toHaveURL(/\/settings/)
  }
})
