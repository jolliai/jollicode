import type { Jolli } from "@opencode-ai/schema/jolli"
import { expect, test, type Page } from "@playwright/test"
import { fixture, pageMessages } from "../smoke/session-timeline.fixture"
import { mockOpenCodeServer } from "../utils/mock-server"

/**
 * WHAT GOES IN WITH A TURN-IN HAS TO BE READABLE BEFORE IT IS CONFIRMED.
 *
 * ⚠ ONLY THE TEACHER CAN UNDO IT. Each chat's line was cut to one row, so the project and pull requests at its end were
 * lost to an ellipsis with nothing to show the rest. And what didn't fit the dialog's height was cut off, out of reach of
 * the wheel, while the button that confirms stayed in view.
 */
const summary = {
  id: "a1",
  courseId: "course",
  courseCode: "CS 101",
  title: "Hash maps",
  dueAt: null,
  stopAtDue: false,
  tasksHandedIn: 0,
  tasksTotal: 1,
} satisfies Jolli.AssignmentSummary

const chat = {
  sessionID: null,
  attemptId: 1,
  throughSeq: 28,
  title: "Work out why inserting a key that is already there drops the rest of its bucket",
  messageCount: 14,
  newerMessages: 0,
  handedInAt: "2026-10-22T10:00:00.000Z",
  lastActivityAt: "2026-10-22T10:00:00.000Z",
  project:
    "github.com/a-rather-long-organization/data-structures-lab-4 · insert-existing-key · 3 commits · PR #7, PR #12",
} satisfies Jolli.AssignmentHandedInChat

const assignmentWith = (chatsToSubmit: Jolli.AssignmentHandedInChat[], description: string) =>
  ({
    ...summary,
    description,
    authorName: null,
    turnedIn: false,
    readyToTurnIn: true,
    tasks: [
      {
        partId: "1",
        title: "Task 1",
        name: "Build Helper",
        assistantId: "asst_1",
        assistantBlurb: null,
        place: "jolli_code",
        handedInAt: null,
        handedInSessionID: null,
        chatsHandedIn: "several",
        everyChat: true,
        chatsToSubmit,
        owed: true,
        local: null,
        elsewhere: true,
      },
    ],
  }) satisfies Jolli.Assignment

test("shows a chat's whole line, its project included, before a turn-in is confirmed", async ({ page }) => {
  await askToTurnIn(page, [chat])

  const line = chatLines(page)
  await expect(line).toContainText(chat.title)
  await expect(line).toContainText(chat.project)
  // A cut line still holds its whole text: what is cut shows as content wider than its box.
  await expect.poll(() => line.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)
})

test("brings the confirmation into view, and scrolls to the last of many chats", async ({ page }) => {
  const total = 20
  await askToTurnIn(
    page,
    Array.from({ length: total }, (_, index) => ({
      ...chat,
      attemptId: index + 1,
      title: `Chat number ${index + 1}.`,
    })),
    // Long enough to put the confirmation below the fold.
    "Explain each step of your work. ".repeat(100),
  )

  await expect(chatLines(page)).toHaveCount(total)
  await expect(chatLines(page).filter({ hasText: "Chat number 1." })).toBeInViewport({ ratio: 1 })
  const last = chatLines(page).filter({ hasText: `Chat number ${total}.` })
  await expect(last).not.toBeInViewport()

  // With the wheel, as a student would: a script can also scroll a box that a student can't.
  await chatLines(page).filter({ hasText: "Chat number 1." }).hover()
  await page.mouse.wheel(0, 10_000)
  await expect(last).toBeInViewport({ ratio: 1 })
})

const chatLines = (page: Page) => page.getByRole("dialog").locator('[data-component="dialog-assignment-turn-in-chat"]')

async function askToTurnIn(page: Page, chats: Jolli.AssignmentHandedInChat[], description = "") {
  await mockOpenCodeServer(page, {
    protocol: "v1",
    sessions: fixture.sessions,
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    pageMessages,
  })
  // By exact path: the app's own modules are served from `/jolli/assignment*.ts`.
  const answers: Record<string, unknown> = {
    "/jolli/assignment": { status: "ok", assignments: [summary] },
    [`/jolli/assignment/${summary.courseId}/${summary.id}`]: {
      status: "ok",
      assignment: assignmentWith(chats, description),
    },
  }
  await page.route(
    (url) => url.pathname in answers,
    (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: answers[new URL(route.request().url()).pathname],
      }),
  )
  await page.goto("/")
  await page.getByRole("button", { name: summary.title }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Turn in", exact: true }).click()
}
