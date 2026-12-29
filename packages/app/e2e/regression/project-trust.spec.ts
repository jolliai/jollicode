import { expect, test } from "@playwright/test"
import { sessionHref } from "../utils/app"
import { APP_READY_TIMEOUT, expectSessionTitle } from "../utils/waits"
import { mockWorkspace, openDraft } from "../utils/workspace"

test("opens restricted, reviews a changed list, approves only the new content and revokes", async ({ page }) => {
  const decisions: string[] = []
  let fingerprint = "first"
  let active = false

  const project = await openDraft(page, {
    name: "Trust",
    trust: () => ({
      available: true,
      active: active ? "trusted" : "restricted",
      state: active ? "trusted" : "restricted",
      declined: false,
      fingerprint,
      items: [{ kind: "plugin", path: `.jollicode/plugins/${fingerprint}.ts` }],
    }),
    onTrust: (decision, reviewed) => {
      decisions.push([decision, reviewed].join("/"))
      active = decision === "trusted"
    },
  })

  const dialog = page.getByRole("dialog")
  const decline = dialog.getByRole("button", { name: "Don't run, open anyway" })
  const allow = dialog.getByRole("button", { name: "Trust and run" })
  await expect(dialog.getByText(".jollicode/plugins/first.ts")).toBeVisible()
  await expect(decline).toBeFocused()
  await expect(allow).toBeEnabled()
  fingerprint = "second"
  await project.push([
    {
      id: "evt_trust",
      created: Date.now(),
      type: "experimental.projectTrust.updated",
      location: { directory: project.directory },
      data: {},
    },
  ])
  await expect(dialog.getByText(".jollicode/plugins/second.ts")).toBeVisible()
  await expect(allow).toBeDisabled()
  await expect(allow).toBeEnabled()
  await allow.click()
  await expect(dialog).toBeHidden()
  expect(decisions).toEqual(["trusted/second"])
  await page.getByRole("button", { name: "Project trust" }).click()
  await dialog.getByRole("button", { name: "Stop trusting" }).click()
  await expect(dialog).toBeHidden()
  const restricted = page.getByRole("button", { name: "Restricted" })
  await expect(restricted).toBeVisible()
  await restricted.click()
  await expect(dialog.getByText(".jollicode/plugins/second.ts")).toBeVisible()
  await expect(decline).toBeFocused()
  expect(decisions).toEqual(["trusted/second", "revoke/"])
})

test("a dismissed question stays closed after visiting another project's tab", async ({ page }) => {
  await mockWorkspace(page, {
    name: "Trust",
    sessions: [
      { id: "ses_asking", title: "Asking project" },
      { id: "ses_other", title: "Other project", directory: "C:/OpenCode/Other" },
    ],
    trust: (directory) => {
      const state = directory === "C:/OpenCode/Other" ? "plain" : "restricted"

      return {
        available: true,
        active: state,
        state,
        declined: false,
        fingerprint: "first",
        items: state === "plain" ? [] : [{ kind: "plugin", path: ".jollicode/plugins/first.ts" }],
      }
    },
  })

  await page.goto(sessionHref("ses_asking"))
  const dialog = page.getByRole("dialog")
  const restricted = page.getByRole("button", { name: "Restricted" })
  await expect(dialog.getByText(".jollicode/plugins/first.ts")).toBeVisible({ timeout: APP_READY_TIMEOUT })
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()

  await page.locator("[data-titlebar-tab-slot]", { hasText: "Other project" }).click()
  await expectSessionTitle(page, "Other project")
  await expect(restricted).toHaveCount(0)
  await page.locator("[data-titlebar-tab-slot]", { hasText: "Asking project" }).click()
  await expectSessionTitle(page, "Asking project")
  await expect(restricted).toBeVisible()
  await expect(dialog).toHaveCount(0)
})

test("says when a project is too large to check", async ({ page }) => {
  await openDraft(page, {
    name: "Large",
    trust: () => ({
      available: true,
      active: "restricted",
      state: "restricted",
      declined: false,
      items: [],
      problem: { reason: "too_large", path: "C:/OpenCode/Large/.jollicode/data.bin" },
    }),
  })
  await page.getByRole("button", { name: "Restricted" }).click()
  await expect(page.getByRole("dialog")).toContainText("more than 2,000 files or 20 MB")
  await expect(page.getByRole("dialog")).toContainText(".jollicode/data.bin")
})
