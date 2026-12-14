import { expect, test } from "@playwright/test"
import pkg from "../../package.json" with { type: "json" }
import { SERVER, holdRoute, type SeedInput } from "../utils/app"
import { expectAppVisible } from "../utils/waits"
import { mockWorkspace } from "../utils/workspace"

const SEEN = "opencode.global.dat:plugin.updater.seen"

const upgraded = { storage: { "highlights.v1": { version: "1.9.1" } } }

const starts: { name: string; seed: SeedInput }[] = [
  { name: "first use", seed: {} },
  { name: "a version already seen", seed: { storage: { "highlights.v1": { version: pkg.version } } } },
  { name: "an upgrade", seed: upgraded },
  {
    name: "an upgrade with release notes turned off",
    seed: { ...upgraded, settings: { general: { releaseNotes: false } } },
  },
]

for (const { name, seed } of starts) {
  test(`What's New remembers Jolli's version without requesting release highlights after ${name}`, async ({ page }) => {
    const changelog = await holdRoute(page, /\/changelog\.json(?:\?|$)/)
    await mockWorkspace(page, { name: "Whats New", sessions: [], seed })
    await page.goto("/")
    await expectAppVisible(page.getByRole("button", { name: "Settings", exact: true }))

    await expect
      .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null"), SEEN))
      .toEqual({ version: pkg.version })
    expect(changelog.requests).toEqual([])
    await expect(page.getByRole("dialog")).toHaveCount(0)
  })
}

test("a rejected update check shows one failure title without repeating it as a description", async ({ page }) => {
  await mockWorkspace(page, { name: "UpdateCheck", sessions: [] })
  await page.goto(
    `/e2e/utils/settings-wsl.html?${new URLSearchParams({ server: SERVER, mode: "stopped", updater: "" })}`,
  )
  const settings = page.getByTestId("settings-screen")
  const check = settings.getByRole("button", { name: "Check now", exact: true })
  await expect(check).toBeEnabled()
  await check.click()
  await expect(page.getByText("Request failed", { exact: true })).toBeVisible()
  await expect(page.getByText("Request failed", { exact: true })).toHaveCount(1)
  await expect(page.getByText("You're up to date", { exact: true })).toHaveCount(0)
})
