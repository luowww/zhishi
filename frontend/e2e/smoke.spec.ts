import { test as base, expect, type APIRequestContext, type Page, type Request, type Response } from "@playwright/test"

const appOrigin = "http://127.0.0.1:5174"
const mock = "http://127.0.0.1:17788"
const yday = "2026-12-15"
const tomorrow = "2026-12-17"
const todayTask = "梳理集合与关系的定义"
const overdueTask = "补上等价关系练习"
const tinaReply = "我们先看定义，再用一个小例子一起想。"

async function configure(request: APIRequestContext, data: Record<string, unknown>) {
  const response = await request.post(`${mock}/__mock/config`, { data })
  expect(response.ok()).toBe(true)
}

type Endpoint = { origin: string; method: string; pathname: string }
type ExpectedFailure = Endpoint & { status: number; expectedCount: number }
const api = (method: string, pathname: string): Endpoint => ({ origin: appOrigin, method, pathname: `/api/v1${pathname}` })
const failure = (method: string, path: string, status: number): ExpectedFailure => ({ ...api(method, path), status, expectedCount: 1 })
const matches = (request: Request, endpoint: Endpoint) => {
  const url = new URL(request.url())
  return url.origin === endpoint.origin && url.pathname === endpoint.pathname && request.method() === endpoint.method
}

interface Diagnostics {
  expectFailures: (expected: ExpectedFailure[], action: () => Promise<void>) => Promise<Response[]>
  navigate: <T>(endpoints: Endpoint[], action: () => Promise<T>) => Promise<T>
}

const test = base.extend<{ diagnostics: Diagnostics }>({
  diagnostics: [async ({ page, request }, use) => {
    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    const failedRequests: string[] = []
    const pending = new Set<Request>()
    let abortWindow: Set<Request> | undefined
    let activeFailures: Array<{ expected: ExpectedFailure; responses: Response[] }> | undefined
    const failureConsole: Array<{ url: string; status: number; text: string }> = []
    const acceptedResponses: Response[] = []
    await page.exposeBinding("reportSmokeRejection", (_source, message: string) => pageErrors.push(`Unhandled rejection: ${message}`))
    await page.addInitScript(() => {
      const report = (window as unknown as { reportSmokeRejection: (message: string) => Promise<void> }).reportSmokeRejection
      window.addEventListener("unhandledrejection", (event) => { void report(String(event.reason)) })
    })
    page.on("pageerror", (error) => pageErrors.push(error.message))
    page.on("request", (request) => pending.add(request))
    page.on("requestfinished", (request) => pending.delete(request))
    page.on("console", (message) => {
      if (message.type() !== "error") return
      const status = message.text().match(/^Failed to load resource: the server responded with a status of (\d{3})\b/)
      if (status) failureConsole.push({ url: message.location().url, status: Number(status[1]), text: message.text() })
      else consoleErrors.push(message.text())
    })
    page.on("response", (response) => {
      if (response.status() < 400) return
      const match = activeFailures?.find(({ expected }) => response.status() === expected.status && matches(response.request(), expected))
      if (match) match.responses.push(response)
      else failedRequests.push(`${response.status()} ${response.request().method()} ${response.url()}`)
    })
    page.on("requestfailed", (request) => {
      pending.delete(request)
      const error = request.failure()?.errorText
      if (error === "net::ERR_ABORTED" && abortWindow?.has(request)) return
      failedRequests.push(`${error} ${request.method()} ${request.url()} (page ${page.url()})`)
    })
    await page.clock.setFixedTime(new Date("2026-12-16T00:00:00Z"))
    await configure(request, { reset: true, planningMode: "enabled" })
    await use({
      expectFailures: async (expected, action) => {
        const scope = expected.map((item) => ({ expected: item, responses: [] as Response[] }))
        activeFailures = scope
        try {
          await action()
          for (const { expected, responses } of scope) {
            expect(responses, `${expected.method} ${expected.origin}${expected.pathname} ${expected.status}`).toHaveLength(expected.expectedCount)
          }
          const responses = scope.flatMap(({ responses }) => responses)
          acceptedResponses.push(...responses)
          return responses
        } finally {
          activeFailures = undefined
        }
      },
      navigate: async (endpoints, action) => {
        abortWindow = new Set([...pending].filter((request) => endpoints.some((endpoint) => matches(request, endpoint))))
        try { return await action() } finally { abortWindow = undefined }
      },
    })
    for (const { url, status, text } of failureConsole) {
      // Chromium's resource diagnostic has no method. Consume a corresponding
      // response already validated by exact method, endpoint and occurrence count.
      const index = acceptedResponses.findIndex((response) => response.url() === url && response.status() === status)
      if (index < 0) consoleErrors.push(`${text} ${url}`)
      else acceptedResponses.splice(index, 1)
    }
    expect.soft(pageErrors, "pageerror and unhandled rejections").toEqual([])
    expect.soft(consoleErrors, "console.error").toEqual([])
    expect.soft(failedRequests, "unexpected HTTP or transport failures").toEqual([])
  }, { auto: true }],
})

function waitForApi(page: Page, path: RegExp, method = "GET") {
  return page.waitForResponse((response) => {
    const url = new URL(response.url())
    return url.origin === appOrigin && response.request().method() === method && path.test(url.pathname)
  }, { timeout: 12_000 })
}

function trackChatRequests(page: Page) {
  const requests: Request[] = []
  page.on("request", (request) => {
    if (matches(request, api("POST", "/chat"))) requests.push(request)
  })
  return requests
}

async function expectSingleTina(page: Page) {
  const panels = page.getByRole("region", { name: "Tina 对话", exact: true }).filter({ visible: true })
  await expect(panels).toHaveCount(1)
  await expect(panels.getByRole("textbox", { name: "给 Tina 发消息", exact: true })).toBeVisible()
}

async function searchCapsule(page: Page, name?: string) {
  const search = page.getByRole("searchbox", name ? { name } : {})
  await expect(search).toHaveAttribute("data-slot", "search-input")
  await expect(search).toHaveCSS("border-radius", "9999px")
  const bounds = await search.boundingBox()
  expect(bounds?.height).toBeGreaterThanOrEqual(page.viewportSize()!.width < 768 ? 44 : 36)
  return search
}

const companion = (page: Page, mobile: boolean) => mobile
  ? page.getByRole("dialog", { name: "Tina 伴读" }) : page.getByTestId("tina-companion-rail")

async function openCompanion(page: Page, mobile: boolean) {
  if (mobile) await page.getByRole("navigation", { name: "移动端主导航" }).getByRole("button", { name: "伴读" }).click()
  else await page.getByRole("button", { name: "Tina 伴读", exact: true }).click()
  await expect(companion(page, mobile).getByRole("textbox", { name: "给 Tina 发消息" })).toBeVisible()
  await expectSingleTina(page)
}

const todayRow = (page: Page, mobile: boolean) => mobile
  ? page.getByRole("heading", { name: todayTask, exact: true })
  : page.getByRole("link", { name: new RegExp(todayTask) })

const skipRollover = (request: APIRequestContext) => configure(request, { planningMode: "html" })

test("1. 登录、完成引导并恢复今日会话", async ({ page, request, diagnostics, isMobile }) => {
  await configure(request, { authenticated: false, onboardingCompleted: false, planningMode: "html" })
  await page.goto("/")
  await expect(page).toHaveURL(/\/login/)
  await page.getByPlaceholder("邮箱").fill("learner@example.test")
  await page.getByPlaceholder("密码").fill("preview-password")
  const logo = { origin: appOrigin, method: "GET", pathname: "/logo.png" }
  await diagnostics.navigate([logo], async () => {
    await page.getByRole("button", { name: "登录", exact: true }).click()
    await expect(page).toHaveURL(/\/onboarding/)
  })
  await diagnostics.navigate([logo], async () => {
    await page.getByRole("button", { name: "进入工作台" }).click()
    await expect(page).toHaveURL(/\/$/)
  })
  await expect(page.getByRole("navigation", { name: "本周学习节奏" })).toBeVisible()
  await expect(todayRow(page, isMobile)).toBeVisible()
  await diagnostics.navigate([logo, api("GET", "/planning/plan"), api("GET", "/planning/reminders")], () => page.reload())
  await expect(page.getByRole("navigation", { name: "本周学习节奏" })).toBeVisible()
})

test("2. Tina 流式对话、旧链接和伴读栏位置", async ({ page, request, isMobile }) => {
  await skipRollover(request)
  await page.goto("/chat?canvas=docs&from=smoke")
  await expect(page).toHaveURL(/\/tina\?canvas=docs&from=smoke$/)
  await expect(page.getByTestId("tina-companion-rail")).toHaveCount(0)
  await expectSingleTina(page)
  const box = page.getByRole("textbox", { name: "给 Tina 发消息" })
  await box.fill("如何判断等价关系？")
  const chatRequests = trackChatRequests(page)
  const before = chatRequests.length
  const stream = waitForApi(page, /^\/api\/v1\/chat$/, "POST")
  await page.getByRole("button", { name: "发送给 Tina" }).click()
  const reply = await stream
  expect(reply.headers()["content-type"]).toContain("text/event-stream")
  expect(await reply.finished()).toBeNull()
  await expect(page.getByText(new RegExp(tinaReply))).toBeVisible()
  expect(chatRequests.slice(before)).toHaveLength(1)
  if (isMobile) {
    await page.getByRole("link", { name: "回到今日" }).click()
    await expect(page.getByRole("navigation", { name: "移动端主导航" }).getByRole("button", { name: "今日" })).toHaveAttribute("aria-current", "page")
    await expect(page).toHaveURL(/\/$/)
    await openCompanion(page, true)
  } else {
    await page.goto("/")
    await openCompanion(page, false)
    const swap = page.getByRole("button", { name: "切换侧栏位置" })
    const rail = companion(page, false)
    const position = async () => (await rail.boundingBox())!.x
    const desktopRight = await position()
    await swap.click()
    await expect.poll(position).toBeLessThan(desktopRight)
    await expect.poll(() => page.evaluate(() => localStorage.getItem("zhujian.aiRailSide"))).toBe("left")
    await page.setViewportSize({ width: 1000, height: 800 })
    await page.reload()
    await openCompanion(page, false)
    await expect(swap).toHaveAttribute("title", "换到右侧")
    const tabletLeft = await position()
    await swap.click()
    await expect.poll(position).toBeGreaterThan(tabletLeft)
    await expect.poll(() => page.evaluate(() => localStorage.getItem("zhujian.aiRailSide"))).toBe("right")
  }
})

test("3. 晨间顺延、冲突后再确认、锁定及规划降级", async ({ page, request, diagnostics, isMobile }) => {
  await configure(request, { triggerConflictOnce: true, seedSecondOverdue: true })
  await page.goto("/", { waitUntil: "networkidle" })
  const dialog = page.getByRole("dialog", { name: /还有 2 项可以重新安排/ })
  const previewPath = /^\/api\/v1\/planning\/preview$/
  const planUrl = `${mock}/api/v1/planning/plan?from=${yday}&to=${tomorrow}`
  const firstPreview = waitForApi(page, previewPath, "POST")
  await dialog.getByRole("button", { name: "看看智能顺延方案" }).click()
  const first = await (await firstPreview).json()
  await expect(dialog.getByText("先保留固定任务，再把逾期练习放进宽裕的复习日。")).toBeVisible()
  await expect(dialog.getByText("留出缓冲").first()).toBeVisible()
  await expect(dialog.getByText("周四有缓冲时间，先保留今天的基础阅读。").first()).toBeVisible()
  await expect(dialog.getByText("0→20 / 30 分钟").first()).toBeVisible()
  const excluded = dialog.getByRole("checkbox", { name: "补做映射练习" })
  await excluded.uncheck()
  const confirm = dialog.getByRole("button", { name: "就按这个安排" })

  async function refreshAfterError(id: string, status: number, message: RegExp) {
    const refreshed = waitForApi(page, previewPath, "POST")
    await diagnostics.expectFailures([failure("POST", `/planning/preview/${id}/confirm`, status)], async () => {
      await confirm.click()
      expect((await refreshed).status()).toBe(200)
      await expect(dialog.getByText(message)).toBeVisible()
    })
    const next = await (await refreshed).json()
    expect(next.id).not.toBe(id)
    await expect(excluded).not.toBeChecked()
    const before = await (await request.get(planUrl)).json()
    expect(before.days[0].tasks.map(({ id }: { id: string }) => id)).toEqual(["task-overdue", "task-overdue-extra"])
    return next.id as string
  }

  await configure(request, { expirePreviewOnce: true })
  const expiredId = await refreshAfterError(first.id, 409, /请再看一眼/)
  const confirmedId = await refreshAfterError(expiredId, 410, /上一份方案已经过期/)
  const confirmed = waitForApi(page, new RegExp(`/planning/preview/${confirmedId}/confirm$`), "POST")
  await confirm.click()
  const applied = await confirmed
  expect(applied.status()).toBe(200)
  const result = await applied.json()
  expect(result.applied_changes.map(({ task_id }: { task_id: string }) => task_id)).toEqual(["task-overdue"])
  const key = await applied.request().headerValue("Idempotency-Key")
  expect(key).toMatch(/^[a-f0-9]+$/)
  const replay = await request.post(`${mock}${new URL(applied.url()).pathname}`, {
    headers: { "Idempotency-Key": key! }, data: applied.request().postDataJSON(),
  })
  expect(replay.status()).toBe(200)
  expect(await replay.json()).toEqual({ ...result, idempotent_replay: true })
  await expect(dialog).toBeHidden()
  const after = await (await request.get(planUrl)).json()
  expect(after.version).toBe(result.version)
  expect(after.days[0].tasks.map(({ id }: { id: string }) => id)).toEqual(["task-overdue-extra"])

  const planningReads = [api("GET", "/planning/plan"), api("GET", "/planning/reminders")]
  const todayReads = [...planningReads, api("GET", "/tasks/today"), api("GET", "/tasks/history")]
  await diagnostics.navigate(todayReads, () => page.goto(`/calendar?date=${yday}`, { waitUntil: "networkidle" }))
  await expect(page.getByText(/原定这天 · 已顺延至/)).toBeVisible()
  const remaining = page.getByRole("dialog", { name: /还有 1 项可以重新安排/ })
  await expect(remaining).toBeHidden()
  await page.getByRole("button", { name: tomorrow, exact: true }).click()
  const row = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: overdueTask }) })
  await row.getByRole("button", { name: "固定这天" }).click()
  await expect(row.getByRole("button", { name: "已固定" })).toHaveAttribute("aria-pressed", "true")

  // A fresh reminder can be dismissed after previewing. The rejected proposal
  // leaves its task in place and does not reappear on navigation.
  await configure(request, { reset: true, planningMode: "enabled" })
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("zhujian.rolloverDismissed.")) localStorage.removeItem(key)
    }
  })
  await diagnostics.navigate(planningReads, () => page.goto("/", { waitUntil: "networkidle" }))
  await expect(remaining).toBeVisible()
  const dismissPreview = waitForApi(page, previewPath, "POST")
  await remaining.getByRole("button", { name: "看看智能顺延方案" }).click()
  const draft = await (await dismissPreview).json()
  const reject = waitForApi(page, new RegExp(`/planning/preview/${draft.id}/reject$`), "POST")
  const ack = page.waitForResponse((response) => matches(response.request(), api("POST", "/planning/reminders/morning-1/ack"))
    && response.request().postDataJSON()?.action === "dismissed")
  await remaining.getByRole("button", { name: "今天先不用提醒" }).click()
  expect((await (await reject).json()).status).toBe("rejected")
  expect((await ack).request().postDataJSON()).toEqual({ action: "dismissed" })
  await (await ack).finished()
  await expect(remaining).toBeHidden()
  expect((await (await request.get(planUrl)).json()).days[0].tasks[0].id).toBe("task-overdue")
  const emptyQueue = waitForApi(page, /^\/api\/v1\/planning\/reminders$/)
  await diagnostics.navigate(todayReads, () => page.reload({ waitUntil: "networkidle" }))
  expect((await (await emptyQueue).json()).items).toEqual([])
  await expect(remaining).toBeHidden()

  for (const status of [501, 404]) {
    await diagnostics.navigate(todayReads, () => page.goto("/tina", { waitUntil: "networkidle" }))
    await configure(request, { planningMode: String(status) })
    // Open the calendar first so the dashboard's ensure-today write cannot
    // race the capability probe and trigger a separate plan refresh.
    await diagnostics.expectFailures([failure("GET", "/planning/plan", status), failure("GET", "/planning/reminders", status)], async () => {
      const unavailable = Promise.all([
        waitForApi(page, /^\/api\/v1\/planning\/plan$/), waitForApi(page, /^\/api\/v1\/planning\/reminders$/),
      ])
      await diagnostics.navigate(todayReads, () => page.goto(`/calendar?date=${yday}`, { waitUntil: "networkidle" }))
      for (const response of await unavailable) expect(response.status()).toBe(status)
      await expect(page.getByRole("navigation", { name: "学习视图" })).toBeVisible()
    })
    const currentTasks = waitForApi(page, /^\/api\/v1\/tasks\/today$/)
    await diagnostics.navigate(todayReads, async () => {
      await page.getByRole("navigation", { name: "学习视图" }).getByRole("link", { name: "今日", exact: true }).click()
      await expect(page).toHaveURL(/\/$/)
    })
    expect((await currentTasks).status()).toBe(200)
    await expect(todayRow(page, isMobile)).toBeVisible()
    await expect(remaining).toBeHidden()
    await expect(page.locator('[data-sonner-toast][data-type="error"]')).toHaveCount(0)
    const history = waitForApi(page, /^\/api\/v1\/tasks\/history$/)
    await diagnostics.navigate(todayReads, () => page.getByRole("navigation", { name: "学习视图" }).getByRole("link", { name: "日历", exact: true }).click())
    const historyResult = await history
    expect(historyResult.status()).toBe(200)
    expect(historyResult.url()).toContain("days=60")
    await page.getByRole("button", { name: "2026-12-14", exact: true }).click()
    await expect(page.getByRole("region", { name: "当天学习任务" }).getByText("读完集合运算小节", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: tomorrow, exact: true }).click()
    await expect(page.getByText("还没有排好学习计划")).toBeVisible()
  }
})

test("4. 资料搜索、上传识别、重新解析与导出", async ({ page, request, diagnostics, isMobile }) => {
  await skipRollover(request)
  await page.goto("/library")
  const search = await searchCapsule(page)
  const notes = page.getByRole("main").getByRole("link", { name: /离散数学学习讲义/ }).last()
  const linear = page.getByRole("main").getByRole("link", { name: /线性代数复习提纲/ }).last()
  await expect(notes).toBeVisible()
  await expect(linear).toBeVisible()
  await search.fill("离散数学")
  await expect(notes).toBeVisible()
  await expect(linear).toBeHidden()
  await search.clear()
  await expect(linear).toBeVisible()
  for (const force of [false, true]) {
    await page.getByRole("button", { name: "更多操作：离散数学学习讲义", exact: true }).click()
    if (isMobile) await page.getByRole("button", { name: "重新解析（含强制 OCR）" }).click()
    else await page.getByRole("menuitem", { name: "重新解析" }).click()
    const dialog = page.getByRole("dialog", { name: "重新解析资料" })
    const forceOcr = dialog.getByRole("switch", { name: /强制 OCR/ })
    await expect(forceOcr).not.toBeChecked()
    if (force) await forceOcr.click()
    const reparse = waitForApi(page, /^\/api\/v1\/kb\/documents\/doc-notes\/reparse$/, "POST")
    await dialog.getByRole("button", { name: "重新解析", exact: true }).click()
    const parsed = await reparse
    expect(parsed.status()).toBe(200)
    expect(new URL(parsed.url()).searchParams.get("force")).toBe(force ? "true" : null)
    expect(await parsed.json()).toMatchObject({ document_id: "doc-notes", ocr_status: "processing" })
    await expect(dialog).toBeHidden()
  }
  await diagnostics.navigate([api("POST", "/analytics/activity")], () => page.goto("/knowledge/doc/doc-notes"))
  await expect(page.getByRole("heading", { name: "离散数学学习讲义" })).toBeVisible()
  const downloaded = page.waitForEvent("download")
  const exported = waitForApi(page, /^\/api\/v1\/kb\/documents\/doc-notes\/export$/)
  await page.getByRole("button", { name: "导出书本+题库" }).click()
  const exportResponse = await exported
  expect(exportResponse.status()).toBe(200)
  expect(exportResponse.headers()["content-type"]).toBe("application/zip")
  expect((await exportResponse.body()).subarray(0, 4).toString("hex")).toBe("504b0304")
  expect((await downloaded).suggestedFilename()).toBe("离散数学学习讲义-书本包.zip")
  await page.getByRole("button", { name: "返回资料" }).click()
  await page.getByRole("link", { name: "导入资料" }).click()
  await expect(page.getByRole("heading", { name: "导入资料" })).toBeVisible()
  const uploaded = waitForApi(page, /^\/api\/v1\/kb\/upload$/, "POST")
  await page.locator('input[type="file"][multiple]').setInputFiles({
    name: "relations-review.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\nMock upload\n%%EOF"),
  })
  expect((await uploaded).status()).toBe(200)
  await expect(page.getByText("relations-review.pdf", { exact: true })).toBeVisible()
  const uploadItem = page.getByText("relations-review.pdf", { exact: true }).locator("../..")
  await expect(uploadItem.getByText("正在识别内容、帮你整理好资料", { exact: true })).toBeVisible()
  await expect(uploadItem.getByText("已添加到资料", { exact: true })).toBeVisible({ timeout: 12_000 })
})

test("5. 知识图谱节点把上下文交给唯一的 Tina 伴读栏", async ({ page, request, isMobile }) => {
  await skipRollover(request)
  await page.goto("/library")
  await page.getByRole("button", { name: "更多操作：离散数学学习讲义", exact: true }).click()
  await page.getByRole(isMobile ? "link" : "menuitem", { name: "知识图谱", exact: true }).click()
  await expect(page).toHaveURL(/\/study\/graph\?doc=doc-notes$/)
  await page.getByRole("button", { name: "知识点：等价关系" }).press("Enter")
  const chatRequests = trackChatRequests(page)
  const before = chatRequests.length
  const chat = waitForApi(page, /^\/api\/v1\/chat$/, "POST")
  await page.getByRole("region", { name: "节点详情" }).getByRole("button", { name: "问 Tina" }).click()
  const response = await chat
  expect(response.request().postDataJSON().content).toMatch(/离散数学学习讲义.*等价关系/)
  expect(await response.finished()).toBeNull()
  const rail = companion(page, isMobile)
  await expect(rail.getByText(/离散数学学习讲义.*等价关系/).first()).toBeVisible()
  await expect(rail.getByText(new RegExp(tinaReply))).toBeVisible()
  expect(chatRequests.slice(before)).toHaveLength(1)
  await expectSingleTina(page)
  await expect(page.getByRole("button", { name: "收起 Tina 浮窗" })).toHaveCount(0)
})

test("6. 错题复测只取错、半对、不会，空白二刷新开会话", async ({ page, request, diagnostics, isMobile }) => {
  await skipRollover(request)
  await page.goto("/practice")
  await searchCapsule(page, "搜索练习")
  await page.getByRole("button", { name: "错题本", exact: true }).click()
  await page.getByRole("button", { name: "默认空白二刷" }).click()
  const createSession = /^\/api\/v1\/quiz\/sessions$/
  const first = waitForApi(page, createSession, "POST")
  const questionList = waitForApi(page, /^\/api\/v1\/questions$/)
  const tutor = isMobile ? undefined : waitForApi(page, /^\/api\/v1\/tutor\/sessions$/, "POST")
  await page.getByRole("button", { name: "一键错题复测" }).click()
  const retest = await first
  expect(retest.request().postDataJSON().question_ids).toEqual(expect.arrayContaining(["q-2", "q-3", "q-4"]))
  expect(retest.request().postDataJSON().question_ids).toHaveLength(3)
  const retestId = (await retest.json()).id
  await expect(page).toHaveURL(new RegExp(`session_id=${retestId}`))
  await expect(page.getByText("怎样判断一个关系是否自反？", { exact: true }).first()).toBeVisible()
  await (await questionList).finished()
  if (tutor) await (await tutor).finished()
  await diagnostics.navigate([api("GET", "/questions")], () => page.goto("/errors"))
  const second = waitForApi(page, createSession, "POST")
  await page.getByRole("link", { name: "回看原卷" }).and(page.locator('a[href$="session_id=quiz-original"]'))
    .locator("..").getByRole("button", { name: "空白二刷", exact: true }).click()
  const blank = await second
  const session = await blank.json()
  expect(session.id).not.toBe(retestId)
  expect(session.id).not.toBe("quiz-original")
  expect(session.answered_count).toBe(0)
  await expect(page).toHaveURL(/blank=1/)
  await expect(page.getByRole("button", { name: "空白二刷", exact: true, pressed: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "提交答案" })).toBeDisabled()
  if (isMobile) await page.getByRole("tab", { name: "辅导" }).click()
  await expect(page.getByText(/已隐藏本题历史辅导与提示/)).toBeVisible()
  await diagnostics.navigate([api("GET", "/questions")], () => page.goto("/practice?tab=weak"))
  const targeted = waitForApi(page, /^\/api\/v1\/training\/targeted\/start$/, "POST")
  await page.getByRole("button", { name: "开始薄弱专项训练" }).click()
  const created = await targeted
  expect(created.status()).toBe(200)
  const training = await created.json()
  expect(training.question_ids).toEqual(["q-2", "q-3", "q-4"])
  await expect(page).toHaveURL(new RegExp(`/training/targeted/session/${training.session.id}$`))
  await expect(page.getByRole("heading", { name: "薄弱专项训练" })).toBeVisible()
})

test("7. 设置四个分区、主题和同步", async ({ page, request }) => {
  await skipRollover(request)
  await page.goto("/settings")
  for (const name of ["常规与学习", "外观与阅读", "账号与云同步", "服务与空间"]) {
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible()
  }
  await expect(page.getByRole("button", { name: "高级与开发者选项" })).toHaveAttribute("aria-expanded", "false")
  await page.getByRole("button", { name: "深色", exact: true }).click()
  await expect(page.locator("html")).toHaveClass(/\bdark\b/)
  const sync = waitForApi(page, /^\/api\/v1\/sync\/run$/, "POST")
  await page.getByRole("button", { name: "立即同步" }).click()
  expect((await (await sync).json()).push.pending).toBe(0)
  await expect(page.getByRole("main").getByText("0 条等待上传", { exact: true })).toBeVisible()
})

test("8. 插件启停同步导航、C2/C6 页面和 Tina 技能", async ({ page, request, isMobile }) => {
  await skipRollover(request)
  await page.goto("/plugins")
  const search = await searchCapsule(page)
  await search.fill("关系练习室")
  const toggle = page.getByRole("switch", { name: "关系练习室 开关" })
  const pluginLink = (name: string) => page.getByRole("link", { name, exact: true }).filter({ visible: true })
  const nav = pluginLink("关系练习室 · 关系练习台")
  const c6Nav = pluginLink("关系练习室 · 关系互动练习")
  const more = page.getByRole("dialog", { name: "更多", exact: true })
  const openMobileNavigation = async () => {
    await page.getByRole("navigation", { name: "移动端主导航" }).getByRole("button", { name: "今日" }).click()
    await page.getByRole("button", { name: "更多", exact: true }).click()
    await expect(more).toBeVisible()
  }
  await expect(toggle).toHaveAttribute("aria-checked", "false")
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-checked", "true")
  if (isMobile) {
    await openMobileNavigation()
    await more.getByRole("link", { name: "关系练习室 · 关系练习台", exact: true }).click()
  } else await nav.click()
  await expect(page.getByRole("heading", { name: "关系练习台" })).toBeVisible()
  await page.getByLabel(/关系例子/).fill("两个整数除以三余数相同")
  const action = waitForApi(page, /^\/api\/v1\/plugins\/relation-lab\/exercise$/, "POST")
  await page.getByRole("button", { name: "保存例子" }).click()
  expect((await action).status()).toBe(200)
  const c2 = waitForApi(page, /^\/api\/v1\/plugins\/relation-lab\/exercise$/)
  await page.getByRole("button", { name: "查看关系提示" }).click()
  expect((await c2).status()).toBe(200)
  await page.goBack()
  if (isMobile) await openMobileNavigation()
  const c6Index = waitForApi(page, /^\/api\/v1\/plugins-ui\/c6\/relation-lab\/index$/, "POST")
  const c6Asset = waitForApi(page, /^\/api\/v1\/plugins-ui\/c6\/relation-lab\/[^/]+\/index\.html$/)
  await c6Nav.click()
  const entry = await c6Index
  expect(entry.status()).toBe(200)
  expect(new URL(entry.url()).searchParams.get("page")).toBe("interactive")
  const asset = await c6Asset
  expect(asset.status()).toBe(200)
  expect(new URL(asset.url()).pathname).toBe((await entry.json()).url)
  await expect(page.frameLocator('iframe[title="关系互动练习"]').getByRole("heading", { name: "关系互动练习已就绪" })).toBeVisible()
  await page.getByRole("main").getByRole("link", { name: "插件", exact: true }).click()
  await openCompanion(page, isMobile)
  const rail = companion(page, isMobile)
  await rail.getByRole("button", { name: "添加附件或技能" }).click()
  await rail.getByRole("menuitem", { name: "技能", exact: true }).click()
  const skill = rail.getByRole("menuitemradio", { name: "关系辨析", exact: true })
  if (isMobile) {
    const size = (await skill.boundingBox())!
    expect(size.width).toBeGreaterThanOrEqual(44)
    expect(size.height).toBeGreaterThanOrEqual(44)
  }
  await skill.click()
  await expect(rail.getByRole("button", { name: "取消技能 关系辨析" })).toBeVisible()
  const chat = waitForApi(page, /^\/api\/v1\/chat$/, "POST")
  await rail.getByRole("textbox", { name: "给 Tina 发消息" }).fill("解释等价关系")
  await rail.getByRole("button", { name: "发送给 Tina" }).click()
  expect((await chat).request().postDataJSON().skills).toEqual([{ plugin_id: "relation-lab", name: "关系辨析" }])
  await expect(rail.getByText(new RegExp(tinaReply))).toBeVisible()
  if (isMobile) await page.keyboard.press("Escape")
  await toggle.click()
  await expect(nav).toHaveCount(0)
  await expect(c6Nav).toHaveCount(0)
  if (isMobile) await openCompanion(page, true)
  await expect(rail.getByRole("button", { name: "取消技能 关系辨析" })).toHaveCount(0)
  await rail.getByRole("button", { name: "添加附件或技能" }).click()
  await rail.getByRole("menuitem", { name: "技能", exact: true }).click()
  await expect(rail.getByRole("menuitemradio", { name: "关系辨析", exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  if (isMobile) {
    await page.keyboard.press("Escape")
    await toggle.click()
    await expect(nav).toBeVisible()
    await page.setViewportSize({ width: 900, height: 1000 })
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true)
    await openCompanion(page, false)
    const tabletRail = companion(page, false)
    await tabletRail.getByRole("button", { name: "添加附件或技能" }).click()
    await tabletRail.getByRole("menuitem", { name: "技能", exact: true }).click()
    const tabletSkill = tabletRail.getByRole("menuitemradio", { name: "关系辨析", exact: true })
    await expect(tabletSkill).toBeVisible()
    const size = (await tabletSkill.boundingBox())!
    expect(size.width).toBeGreaterThanOrEqual(44)
    expect(size.height).toBeGreaterThanOrEqual(44)
    await page.keyboard.press("Escape")
    await tabletRail.getByRole("button", { name: "收起 Tina", exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-checked", "false")
    await openMobileNavigation()
    await expect(more.getByRole("navigation", { name: "插件页面" })).toHaveCount(0)
  }
})
