import { expect, story } from "../../stories/playwright/story"

story("an isolated assignment story loads only its own plugin and its real dialog", async ({ mount, page }) => {
  const plugins = new Set<string>()
  page.on("request", (request) => {
    const plugin = new URL(request.url()).pathname.match(/\/gui-plugins\/src\/([^/]+)\/index\.ts$/)?.[1]

    if (plugin) plugins.add(plugin)
  })
  const fixture = await mount("jolli-assignments--held")
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible()
  expect([...plugins].sort()).toEqual(["jolli"])
})

story(
  "an unlisted completed start checks Core before reopening a possibly deleted session",
  async ({ mount, page }) => {
    const fixture = await mount("jolli-assignments--held")
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await page.getByRole("button", { name: "Start", exact: true }).click()
    await page.getByRole("button", { name: "Close", exact: true }).click()
    await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
    await expect(fixture.getByLabel("Assignment refreshes")).toHaveText("1")
    await fixture.getByRole("button", { name: "Remove listed session", exact: true }).click()
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await page.getByRole("button", { name: "Continue", exact: true }).click()
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
    await expect(fixture.getByLabel("Current page")).toHaveText("Another page")

    const ids = await fixture
      .getByRole("list", { name: "Requested session IDs" })
      .getByRole("listitem")
      .allTextContents()

    expect(ids[1]).toBe(ids[0])
    await fixture.getByRole("button", { name: "Fail start", exact: true }).click()
    await expect(page.getByText("Fixture start failed", { exact: true })).toBeVisible()
    await expect(fixture.getByLabel("Current page")).toHaveText("Another page")
  },
)

story("a list observation before the start reply cannot restore a stale successful cache", async ({ mount, page }) => {
  const fixture = await mount("jolli-assignments--held")
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await page.getByRole("button", { name: "Start", exact: true }).click()
  await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await fixture.getByRole("button", { name: "List pending session", exact: true }).click()
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
  await expect(fixture.getByLabel("Assignment refreshes")).toHaveText("1")
  await fixture.getByRole("button", { name: "Remove listed session", exact: true }).click()
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Start", exact: true }).click()
  await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
  await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
})

story(
  "a task whose observed session disappears retries Core instead of reopening a cached id",
  async ({ mount, page }) => {
    const fixture = await mount("jolli-assignments--held")
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await page.getByRole("button", { name: "Start", exact: true }).click()
    await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
    await expect(fixture.getByLabel("Closed dialogs")).toHaveText("1")
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Close", exact: true }).click()
    await fixture.getByRole("button", { name: "Remove listed session", exact: true }).click()
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await expect(page.getByRole("button", { name: "Start", exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Start", exact: true }).click()
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")

    const ids = await fixture
      .getByRole("list", { name: "Requested session IDs" })
      .getByRole("listitem")
      .allTextContents()

    expect(ids[1]).toBe(ids[0])
    await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
    await expect(fixture.getByLabel("Current page")).toHaveText(ids[0])
  },
)

for (const failure of ["Fail start", "Time out start"]) {
  story(
    `a closed assignment dialog reports ${failure.toLowerCase()} and retries the same session`,
    async ({ mount, page }) => {
      const fixture = await mount("jolli-assignments--held")
      await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
      await page.getByRole("button", { name: "Start", exact: true }).click()
      await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")

      const firstID = await fixture
        .getByRole("list", { name: "Requested session IDs" })
        .getByRole("listitem")
        .innerText()

      await page.getByRole("button", { name: "Close", exact: true }).click()
      await expect(fixture.getByLabel("Closed dialogs")).toHaveText("1")
      await fixture.getByRole("button", { name: failure, exact: true }).click()
      await expect(
        page.getByText(failure === "Fail start" ? "Fixture start failed" : "Fixture start timed out", { exact: true }),
      ).toBeVisible()
      await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
      await page.getByRole("button", { name: "Start", exact: true }).click()
      await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
      await expect(fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem")).toHaveText([
        firstID,
        firstID,
      ])
      await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
      await expect(fixture.getByLabel("Current page")).toHaveText(firstID)
    },
  )
}

story(
  "reopening a pending task cannot start another session or let the closed dialog navigate",
  async ({ mount, page }) => {
    const fixture = await mount("jolli-assignments--held")
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await page.getByRole("button", { name: "Start", exact: true }).click()
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
    const firstID = await fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem").innerText()
    await page.getByRole("button", { name: "Close", exact: true }).click()
    await expect(fixture.getByLabel("Closed dialogs")).toHaveText("1")
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    await expect(page.getByRole("button", { name: "Loading", exact: true })).toBeDisabled()
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
    await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
    await expect(fixture.getByLabel("Assignment refreshes")).toHaveText("1")
    await expect(fixture.getByLabel("Current page")).toHaveText("Another page")
    await page.getByRole("button", { name: "Continue", exact: true }).click()
    // The still-open dialog has no listed Session yet; Continue must revalidate the same identity with Core.
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
    await expect(fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem")).toHaveText([
      firstID,
      firstID,
    ])
    await expect(fixture.getByLabel("Current page")).toHaveText("Another page")
    await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
    await expect(fixture.getByLabel("Current page")).toHaveText(firstID)
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
  },
)

story("a different student gets a different retry identity", async ({ mount, page }) => {
  const fixture = await mount("jolli-assignments--held")
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await page.getByRole("button", { name: "Start", exact: true }).click()
  await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
  const firstID = await fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem").innerText()
  await page.getByRole("button", { name: "Close", exact: true }).click()
  await expect(fixture.getByLabel("Closed dialogs")).toHaveText("1")
  await fixture.getByRole("button", { name: "Fail start", exact: true }).click()
  await expect(page.getByText("Fixture start failed", { exact: true })).toBeVisible()
  await fixture.getByRole("button", { name: "Change student", exact: true }).click()
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await page.getByRole("button", { name: "Start", exact: true }).click()
  await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
  const ids = await fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem").allTextContents()
  expect(ids[0]).toBe(firstID)
  expect(ids[1]).not.toBe(firstID)
})

story("an explicit restart of the latest task session creates a new practice", async ({ mount, page }) => {
  const fixture = await mount("jolli-assignments--practice")
  const originalID = await fixture.getByLabel("Listed session").innerText()
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await page.getByRole("button", { name: "Restart", exact: true }).click()
  await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
  const firstID = await fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem").innerText()
  expect(firstID).not.toBe(originalID)
  await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
  await expect(fixture.getByLabel("Current page")).toHaveText(firstID)
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await page.getByRole("button", { name: "Restart", exact: true }).click()
  await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("2")
  const ids = await fixture.getByRole("list", { name: "Requested session IDs" }).getByRole("listitem").allTextContents()
  expect(ids[1]).not.toBe(firstID)
  await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
  await expect(fixture.getByLabel("Current page")).toHaveText(ids[1])
})

story("turn-in review keeps every chat and its project readable in a long confirmation", async ({ mount, page }) => {
  const fixture = await mount("jolli-assignments--review")
  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  await page.getByRole("button", { name: "Turn in", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByText(/^Chat number /)).toHaveCount(40)
  await expect(dialog.getByText(/^Chat number 1\./)).toBeInViewport({ ratio: 1 })
  const last = dialog.getByText(/^Its project: .*PR #40$/)
  await expect(last).not.toBeInViewport()
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole("button", { name: "Turn in", exact: true })).toBeInViewport({ ratio: 1 })
})

story(
  "start, reopen and turn in use the same course and assignment and refresh the receipt",
  async ({ mount, page }) => {
    const fixture = await mount("jolli-assignments--review")
    const open = fixture.getByRole("button", { name: "Open assignments", exact: true })
    const dialog = page.getByRole("dialog")
    const submit = dialog.getByRole("button", { name: "Turn in", exact: true })
    const submissions = fixture.getByLabel("Confirmed submissions")
    await open.click()
    await dialog.getByRole("button", { name: "Start", exact: true }).click()
    await expect(fixture.getByLabel("Start requests", { exact: true })).toHaveText("1")
    await fixture.getByRole("button", { name: "Complete start", exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await open.click()
    await expect(dialog.getByRole("button", { name: "Continue", exact: true })).toBeVisible()
    await submit.click()
    await expect(dialog.getByText(/^Chat number /)).toHaveCount(40)
    await expect(submissions).toHaveText("0")
    await submit.click()
    await expect(dialog.getByRole("status")).toContainText("Turned in")
    await dialog.getByRole("button", { name: "Close", exact: true }).click()
    await open.click()
    await expect(dialog.getByRole("status")).toContainText("Turned in")
    await expect(submit).toHaveCount(0)
    await expect(submissions).toHaveText("1")
  },
)
