import { expect, test, type Page } from "@playwright/test"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockOpenCodeServer } from "../utils/mock-server"
import { sidebarSession } from "../utils/nav"

/**
 * A LONG LIST OF ASSIGNMENTS MUST LEAVE ROOM FOR THE REST OF THE SIDEBAR.
 *
 * ⚠ THE LIST USED TO TAKE THE HEIGHT IT WANTED. It ran on under the account row, left Recent sessions
 * no height at all, and put Projects below the window, where nothing could scroll to it.
 */
const TOTAL = 40

test("keeps sessions, projects and the account in view beside many assignments", async ({ page }) => {
  await openWithAssignments(page)
  await expect(sidebarSession(page, { id: fixture.targetID })).toBeInViewport()
  await expect(projects(page)).toBeInViewport({ ratio: 1 })
  await expect(account(page)).toBeInViewport({ ratio: 1 })

  // The rest of the list is a scroll away, in its own area.
  await assignment(page, 1).hover()
  await page.mouse.wheel(0, 5_000)
  await expect(assignment(page, TOTAL)).toBeInViewport({ ratio: 1 })
  await expect(assignment(page, 1)).not.toBeInViewport()
  await expect(projects(page)).toBeInViewport({ ratio: 1 })
})

test("scrolls the sections under a pinned account row in a short window", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 })
  await openWithAssignments(page)
  await expect(projects(page)).not.toBeInViewport({ ratio: 1 })
  await expect(account(page)).toBeInViewport({ ratio: 1 })

  await page.getByText("Recent sessions", { exact: true }).hover()
  await page.mouse.wheel(0, 5_000)
  await expect(projects(page)).toBeInViewport({ ratio: 1 })
  await expect(account(page)).toBeInViewport({ ratio: 1 })
})

const assignment = (page: Page, number: number) =>
  page.getByRole("button", { name: `Assignment ${number}`, exact: true })
const projects = (page: Page) => page.getByRole("region", { name: "Projects", exact: true })
const account = (page: Page) => page.locator('[data-action="sidebar-account"]')

async function openWithAssignments(page: Page) {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    sessions: fixture.sessions,
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    pageMessages,
  })
  // By path rather than by glob, which would take the app's own `src/jolli/assignment*.ts` modules too.
  await page.route(
    (url) => url.pathname === "/jolli/assignment",
    (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          status: "ok",
          assignments: Array.from({ length: TOTAL }, (_, index) => ({
            id: `assignment-${index + 1}`,
            courseId: "course",
            courseCode: "CS 101",
            title: `Assignment ${index + 1}`,
            dueAt: null,
            stopAtDue: false,
            tasksHandedIn: 0,
            tasksTotal: 1,
          })),
        },
      }),
  )
  await page.addInitScript((directory) => {
    localStorage.setItem(
      "jollicode.global.dat:server",
      JSON.stringify({
        projects: { local: [{ worktree: directory, expanded: true }] },
        lastProject: { local: directory },
      }),
    )
  }, fixture.directory)
  await page.goto("/")
  await expect(assignment(page, 1)).toBeVisible()
}
