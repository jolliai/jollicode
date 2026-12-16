import type { Page } from "@playwright/test"
import { expect, sourceURL, story } from "../../stories/playwright/story"

const modules = {
  notice: sourceURL(new URL("../../gui-plugins/src/jolli/activity-notice.fixture.tsx", import.meta.url)),
  host: sourceURL(new URL("./plugin-host.fixture.tsx", import.meta.url)),
}

type NoticeHost = {
  ready(): boolean
  reads(): string[]
  flagReads(): number
  acknowledgements(): unknown[]
  setRead(value: "pending" | "none" | "hang"): void
  setAckFails(value: boolean): void
  answer(): void
  run(): Promise<void>
  blocked(): string | undefined
  openOther(): void
  closeOther(): void
  unmount(): void
}

const NOTICE =
  "Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages."

async function mountNotice(page: Page, read: "pending" | "none" | "hang", sessions = true) {
  const host = await page.evaluateHandle(
    async (input) => {
      const [{ mountJolliActivityNotice }, { mountPlugins }] = await Promise.all([
        import(input.modules.notice),
        import(input.modules.host),
      ])

      const host = mountJolliActivityNotice(mountPlugins, { sessions: input.sessions })

      host.setRead(input.read)

      return host
    },
    { modules, read, sessions },
  )

  await expect.poll(() => host.evaluate((host: NoticeHost) => host.ready())).toBe(true)

  return host
}

const dialog = (page: Page) => page.getByRole("dialog", { name: "Course activity report" })

story(
  "a course session's pending notice is acknowledged only by its button, for the sign-in it was read for",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountNotice(page, "pending")

    await expect(dialog(page)).toContainText(NOTICE)
    expect(await host.evaluate((host: NoticeHost) => host.reads())).toEqual(["210"])
    // The notice never holds a send back.
    expect(await host.evaluate((host: NoticeHost) => host.blocked())).toBeUndefined()
    await dialog(page).getByRole("button", { name: "Continue" }).click()
    await expect(dialog(page)).toHaveCount(0)
    await expect
      .poll(() => host.evaluate((host: NoticeHost) => host.acknowledgements()))
      .toEqual([{ courseId: "210", version: 1, signIn: "sign-in-a" }])
    await host.evaluate((host: NoticeHost) => host.unmount())
  },
)

story(
  "a notice closed unseen stays pending: the account menu and the next run show it again",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountNotice(page, "pending")

    await expect(dialog(page)).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(dialog(page)).toHaveCount(0)

    await page.getByRole("button", { name: "Student A" }).click()
    await page.getByRole("menuitem", { name: "Course activity report" }).click()
    await expect(dialog(page)).toContainText(NOTICE)
    await page.keyboard.press("Escape")
    await expect(dialog(page)).toHaveCount(0)
    expect(await host.evaluate((host: NoticeHost) => host.acknowledgements())).toEqual([])

    await host.evaluate((host: NoticeHost) => host.run())
    await expect.poll(() => host.evaluate((host: NoticeHost) => host.reads().length)).toBe(2)
    await dialog(page).getByRole("button", { name: "Continue" }).click()
    await expect.poll(() => host.evaluate((host: NoticeHost) => host.acknowledgements().length)).toBe(1)
    await host.evaluate((host: NoticeHost) => host.unmount())
  },
)

story("a notice never covers another dialog, and an unanswered read holds nothing back", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")
  const host = await mountNotice(page, "hang")

  await expect.poll(() => host.evaluate((host: NoticeHost) => host.reads())).toEqual(["210"])
  expect(await host.evaluate((host: NoticeHost) => host.blocked())).toBeUndefined()

  await host.evaluate((host: NoticeHost) => host.openOther())
  await expect(page.getByRole("dialog", { name: "Other dialog" })).toBeVisible()
  await host.evaluate((host: NoticeHost) => host.answer())
  // Let the answer land; the notice still waits behind the open dialog.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)))
  await expect(dialog(page)).toHaveCount(0)

  await host.evaluate((host: NoticeHost) => host.closeOther())
  await expect(dialog(page)).toContainText("Hung notice")
  await host.evaluate((host: NoticeHost) => host.unmount())
})

story("a failed acknowledgement leaves the notice pending for the next run", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")
  const host = await mountNotice(page, "pending")

  await host.evaluate((host: NoticeHost) => host.setAckFails(true))
  await dialog(page).getByRole("button", { name: "Continue" }).click()
  await expect.poll(() => host.evaluate((host: NoticeHost) => host.acknowledgements().length)).toBe(1)
  await expect(dialog(page)).toHaveCount(0)

  await host.evaluate((host: NoticeHost) => host.run())
  await expect(dialog(page)).toContainText(NOTICE)
  expect(await host.evaluate((host: NoticeHost) => host.reads().length)).toBe(2)
  await host.evaluate((host: NoticeHost) => host.unmount())
})

story(
  "without a pending notice the account menu says what is reported if the school turns it on",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountNotice(page, "none")

    await expect.poll(() => host.evaluate((host: NoticeHost) => host.reads())).toEqual(["210"])
    await page.getByRole("button", { name: "Student A" }).click()
    await page.getByRole("menuitem", { name: "Course activity report" }).click()
    await expect(dialog(page)).toContainText("If your school turns it on, Jolli Code sends your school")
    await dialog(page).getByRole("button", { name: "Continue" }).click()
    await expect(dialog(page)).toHaveCount(0)
    expect(await host.evaluate((host: NoticeHost) => host.acknowledgements())).toEqual([])
    await host.evaluate((host: NoticeHost) => host.unmount())
  },
)

story("where course sessions are off the account menu has no activity report entry", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")
  const host = await mountNotice(page, "none", false)

  // The entry follows `jolli_session` as the TUI's command does: read before the menu is looked at.
  await expect.poll(() => host.evaluate((host: NoticeHost) => host.flagReads())).toBeGreaterThan(0)
  await page.getByRole("button", { name: "Student A" }).click()
  await expect(page.getByRole("menuitem", { name: "Settings" })).toBeVisible()
  await expect(page.getByRole("menuitem", { name: "Course activity report" })).toHaveCount(0)
  await host.evaluate((host: NoticeHost) => host.unmount())
})
