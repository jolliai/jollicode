import { expect, sourceURL, story } from "../../stories/playwright/story"

const modules = {
  sidebar: sourceURL(new URL("../../gui-plugins/src/jolli/sidebar.fixture.tsx", import.meta.url)),
  host: sourceURL(new URL("./plugin-host.fixture.tsx", import.meta.url)),
}

type SidebarHost = {
  calls(): { assignments: number; refreshAssignments: number; search: number; newSession: number; addProject: number }
  pluginUpdated(): void
  releaseLists(): void
  unmount(): void
}

// The plugin may finish loading while the first list is still in flight, to be answered from before the load.
story("Jolli sidebar asks again when a plugin loads while the first list is in flight", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliSidebar }, { mountPlugins }] = await Promise.all([import(modules.sidebar), import(modules.host)])

    return mountJolliSidebar(mountPlugins, { failingLists: 1, holdLists: true })
  }, modules)

  const assignments = page.getByTestId("jolli-sidebar").getByRole("region", { name: "Assignments", exact: true })

  await expect.poll(() => host.evaluate((host: SidebarHost) => host.calls().refreshAssignments)).toBe(1)
  await host.evaluate((host: SidebarHost) => host.pluginUpdated())
  await expect.poll(() => host.evaluate((host: SidebarHost) => host.calls().refreshAssignments)).toBe(2)
  await host.evaluate((host: SidebarHost) => host.releaseLists())
  await expect(assignments.getByRole("button", { name: "Binary trees Due Dec 13" })).toBeVisible()
  await host.evaluate((host: SidebarHost) => host.unmount())
})

// Core's course-task RPC is unavailable until its plugin loads on a cold location, so the sidebar's first list fails.
for (const recovery of ["a plugin loads", "the courses are refreshed"] as const) {
  story(`Jolli sidebar shows assignments once ${recovery} after a failed first list`, async ({ mount, page }) => {
    await mount("ui-line-comment--editor")

    const host = await page.evaluateHandle(async (modules) => {
      const [{ mountJolliSidebar }, { mountPlugins }] = await Promise.all([
        import(modules.sidebar),
        import(modules.host),
      ])

      return mountJolliSidebar(mountPlugins, { failingLists: 1 })
    }, modules)

    const sidebar = page.getByTestId("jolli-sidebar")
    const assignments = sidebar.getByRole("region", { name: "Assignments", exact: true })

    await expect.poll(() => host.evaluate((host: SidebarHost) => host.calls().refreshAssignments)).toBe(1)
    await expect(assignments).toHaveCount(0)

    if (recovery === "a plugin loads") await host.evaluate((host: SidebarHost) => host.pluginUpdated())

    if (recovery === "the courses are refreshed")
      await sidebar.getByRole("button", { name: "Refresh courses", exact: true }).click()

    await expect(assignments.getByRole("button", { name: "Binary trees Due Dec 13" })).toBeVisible()
    await expect.poll(() => host.evaluate((host: SidebarHost) => host.calls().refreshAssignments)).toBe(2)
    await host.evaluate((host: SidebarHost) => host.unmount())
  })
}

story("the session filter distinguishes identical course codes in different organizations", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliSidebar }, { mountPlugins }] = await Promise.all([import(modules.sidebar), import(modules.host)])

    return mountJolliSidebar(mountPlugins, { multipleOrgs: true })
  }, modules)

  const sidebar = page.getByTestId("jolli-sidebar")
  const filter = sidebar.getByRole("button", { name: "Filter sessions" })
  await expect(sidebar.getByText("school/science", { exact: true })).toBeVisible()
  await filter.click()
  const arts = page.getByRole("menuitemradio", { name: "CS 210 · school/arts", exact: true })
  const science = page.getByRole("menuitemradio", { name: "CS 210 · school/science", exact: true })
  await expect(arts).toBeVisible()
  await science.click()
  await page.keyboard.press("Escape")
  await filter.click()
  await expect(science).toHaveAttribute("aria-checked", "true")
  await expect(arts).toHaveAttribute("aria-checked", "false")
  await host.evaluate((host: SidebarHost) => host.unmount())
})

story("Jolli sidebar keeps v1 assignment marks and actionable header icons", async ({ mount, page }, testInfo) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliSidebar }, { mountPlugins }] = await Promise.all([import(modules.sidebar), import(modules.host)])

    return mountJolliSidebar(mountPlugins)
  }, modules)

  const sidebar = page.getByTestId("jolli-sidebar")
  const assignments = sidebar.getByRole("region", { name: "Assignments", exact: true })
  const assignment = assignments.getByRole("button", { name: "Binary trees Due Dec 13" })

  await expect(assignment).toBeVisible()
  await expect(assignment.locator('use[href="#opencode-v2-icon-check"]')).toHaveCount(1)
  await assignment.click()
  await expect.poll(() => host.evaluate((host: SidebarHost) => host.calls().assignments)).toBe(1)
  await assignments.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect.poll(() => host.evaluate((host: SidebarHost) => host.calls().refreshAssignments)).toBe(2)

  const disclosure = assignments.getByRole("button", { name: "Assignments", exact: true })
  await disclosure.click()
  await expect(disclosure).toHaveAttribute("aria-expanded", "false")
  await expect(assignment).toHaveCount(0)
  await disclosure.click()
  await expect(assignment).toBeVisible()

  const recent = sidebar.getByRole("region", { name: "Recent sessions", exact: true })
  await expect(recent.getByRole("button", { name: "Recent sessions", exact: true })).toHaveCount(0)
  await recent.getByRole("button", { name: "Search sessions", exact: true }).click()
  await recent.getByRole("button", { name: "New session", exact: true }).click()
  await recent.getByRole("button", { name: "Filter sessions", exact: true }).click()
  await expect(page.getByRole("menuitemradio", { name: "Archived", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await sidebar.getByRole("button", { name: "Add project", exact: true }).click()
  await expect
    .poll(() => host.evaluate((host: SidebarHost) => host.calls()))
    .toMatchObject({ search: 1, newSession: 1, addProject: 1 })

  for (const label of [
    "Refresh courses",
    "Refresh",
    "Search sessions",
    "Filter sessions",
    "New session",
    "Add project",
    "Dr. Flyer Li",
  ]) {
    const icon = sidebar.getByRole("button", { name: label, exact: true }).locator("svg")

    await expect(icon).toBeVisible()
    expect(await icon.evaluate((icon) => icon instanceof SVGGraphicsElement && icon.getBBox().width > 0)).toBe(true)
  }

  await sidebar.getByRole("button", { name: "Dr. Flyer Li", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: "Sign out", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await sidebar.screenshot({ path: testInfo.outputPath("jolli-sidebar.png") })
  await host.evaluate((host: SidebarHost) => host.unmount())
})

story("wheeling over a short assignment list scrolls the sidebar", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliSidebar }, { mountPlugins }] = await Promise.all([import(modules.sidebar), import(modules.host)])

    return mountJolliSidebar(mountPlugins)
  }, modules)

  const sidebar = page.getByTestId("jolli-sidebar")
  const assignment = sidebar.getByRole("button", { name: "Binary trees Due Dec 13" })

  await expect(assignment).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await sidebar.evaluate((element) => {
    // Reproduce the titlebar's scrollable host in a window shorter than the sidebar content.
    element.style.cssText = "min-height: 0; height: 200px; overflow-y: auto"
  })
  await assignment.hover()
  const start = await sidebar.evaluate((element) => element.scrollTop)

  expect(await sidebar.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeGreaterThan(start)
  await page.mouse.wheel(0, 100)
  await expect.poll(() => sidebar.evaluate((element) => element.scrollTop)).toBeGreaterThan(start)
  await host.evaluate((host: SidebarHost) => host.unmount())
})

story("a long assignment list scrolls without displacing recent sessions and projects", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")

  const host = await page.evaluateHandle(async (modules) => {
    const [{ mountJolliSidebar }, { mountPlugins }] = await Promise.all([import(modules.sidebar), import(modules.host)])

    return mountJolliSidebar(mountPlugins, { total: 60 })
  }, modules)

  const sidebar = page.getByTestId("jolli-sidebar")
  const assignments = sidebar.getByRole("region", { name: "Assignments", exact: true })
  const first = assignments.getByRole("button", { name: "Assignment 1 Due Dec 13", exact: true })
  const last = assignments.getByRole("button", { name: "Assignment 60 Due Dec 13", exact: true })
  const projects = sidebar.getByRole("button", { name: "Add project", exact: true })
  await sidebar.scrollIntoViewIfNeeded()
  await expect(first).toBeInViewport({ ratio: 1 })
  await expect(projects).toBeInViewport({ ratio: 1 })
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 1 })
  await expect(first).not.toBeInViewport()
  await expect(sidebar.getByRole("button", { name: "Search sessions", exact: true })).toBeInViewport({ ratio: 1 })
  await expect(projects).toBeInViewport({ ratio: 1 })
  await host.evaluate((host: SidebarHost) => host.unmount())
})
