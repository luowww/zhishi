import { expect, test } from "@playwright/test"

const mock = "http://127.0.0.1:17788"
const mapUrl = "/analytics?tab=map"

test.beforeEach(async ({ request, page }) => {
  const response = await request.post(mock + "/__mock/config", { data: { reset: true, planningMode: "html" } })
  expect(response.ok()).toBe(true)
  await page.emulateMedia({ reducedMotion: "reduce" })
})

test("知识地图保留先修关系、阶段跳转、搜索和节点详情", async ({ page, isMobile }) => {
  await page.goto(mapUrl, { waitUntil: "domcontentloaded" })
  const graph = page.getByRole("region", { name: "知识点先修关系" })
  const point = (scope: typeof graph, name: string) => scope.getByRole("button", { name: new RegExp(name) })
  await expect(point(graph, "洛必达法则")).toBeVisible()
  await expect(page.getByRole("tab", { name: "列表", exact: true })).toHaveCount(0)

  const stages = page.getByRole("navigation", { name: "先修阶段" })
  await expect(stages).toBeVisible()

  if (!isMobile && page.viewportSize()!.width >= 1280) {
    const rail = page.getByRole("complementary", { name: "知识点详情" })
    await expect(rail.getByRole("heading", { name: "洛必达法则" })).toBeVisible()
    await expect(rail.getByText("本地作答 4 题", { exact: false })).toBeVisible()
  }

  const last = point(stages, "阶段 6")
  await last.click()
  await expect(last).toHaveAttribute("aria-current", "step")

  if (isMobile) {
    await page.getByRole("button", { name: "查找", exact: true }).click()
    const picker = page.getByRole("dialog", { name: "查找知识点" })
    await picker.getByRole("searchbox", { name: "搜索知识点" }).fill("洛必达")
    await point(picker, "洛必达法则").click()
    const detail = page.getByRole("dialog", { name: "洛必达法则" })
    await expect(detail.getByRole("heading", { name: "洛必达法则" })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(detail).not.toBeVisible()
  } else {
    await page.getByRole("searchbox", { name: "搜索知识点" }).fill("洛必达")
    await point(graph, "洛必达法则").click()
    const detail =
      page.viewportSize()!.width < 1280
        ? page.getByRole("dialog", { name: "洛必达法则" })
        : page.getByRole("complementary", { name: "知识点详情" })
    await expect(detail.getByRole("heading", { name: "洛必达法则" })).toBeVisible()
    await expect(detail.getByRole("link", { name: "去完成今日任务" })).toBeAttached()
  }
})
