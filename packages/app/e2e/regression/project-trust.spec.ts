import { base64Encode } from "@opencode-ai/core/util/encode"
import type { ProjectTrustInfo } from "@opencode-ai/sdk/v2/client"
import { expect, test, type Page } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { openSidebarSession } from "../utils/nav"
import { installSseTransport } from "../utils/sse-transport"
import { expectAppVisible, expectSessionTitle } from "../utils/waits"

const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
const directory = "C:/OpenCode/ProjectTrust"
const sessions = [session("ses_project_trust_a", "First session"), session("ses_project_trust_b", "Second session")]
const question = "This project wants to run code on your computer"
const decline = "Don't run, open anyway"

test("asks before the project runs anything, with the safe answer focused", async ({ page }) => {
  const trust = await openProject(page)
  const dialog = page.getByRole("dialog", { name: question })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText(directory)).toBeVisible()
  await expect(dialog.getByRole("listitem")).toHaveText([
    "MCP servernpx -y  some-server --flag (.jollicode/jollicode.json)",
    "Plugin.jollicode/plugins/\\u202egnp.ts",
  ])
  await expect(dialog.getByRole("button", { name: decline })).toBeFocused()

  await page.keyboard.press("Enter")
  await expect(dialog).toBeHidden()
  expect(trust.decisions).toEqual([{ fingerprint: "one", decision: "declined" }])
  await expect(badge(page)).toBeVisible()
})

test("shows what changed instead of trusting something else", async ({ page }) => {
  const trust = await openProject(page)
  await expect(page.getByRole("dialog", { name: question })).toBeVisible()
  trust.info = info({
    changed: true,
    fingerprint: "two",
    items: [{ kind: "tool", path: ".jollicode/tools/new.ts" }],
  })
  await page.getByRole("button", { name: "Trust and run" }).click()

  const changed = page.getByRole("dialog", { name: "What this project wants to run has changed" })
  await expect(changed.getByRole("alert")).toHaveText(
    "The project changed while you were deciding. This is the new list.",
  )
  await expect(changed.getByRole("listitem")).toHaveText(["Tool.jollicode/tools/new.ts"])
  await expect(changed.getByRole("button", { name: decline })).toBeFocused()
  // For a moment, because a click may have been on its way to the old list.
  await expect(changed.getByRole("button", { name: "Trust and run" })).toBeDisabled()

  await changed.getByRole("button", { name: "Trust and run" }).click()
  await expect(changed).toBeHidden()
  await expect.poll(() => trust.decisions.at(-1)).toEqual({ fingerprint: "two", decision: "trusted" })
  await expect(badge(page)).toBeVisible()

  trust.info = info({ active: "trusted", state: "trusted", fingerprint: "two" })
  await trust.reopened()
  await expect(badge(page)).toBeHidden()
})

test("does not ask again after the question was closed, and the badge opens it", async ({ page }) => {
  await openProject(page)
  const dialog = page.getByRole("dialog", { name: question })
  await expect(dialog).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(dialog).toBeHidden()

  await openSidebarSession(page, { id: sessions[1]!.id })
  await expectSessionTitle(page, "Second session")
  await expect(badge(page)).toBeVisible()
  await expect(dialog).toBeHidden()

  await badge(page).click()
  await expect(dialog).toBeVisible()
})

test("closes the question with its project, and asks when the user comes back", async ({ page }) => {
  await mockTrust(page, {}, info())
  await page.goto("/")
  await openSidebarSession(page, { id: sessions[0]!.id })
  const dialog = page.getByRole("dialog", { name: question })
  await expect(dialog).toBeVisible()
  await page.goBack()
  await expect(dialog).toBeHidden()
  await page.goForward()
  await expect(dialog).toBeVisible()
})

test("asks in a new session, and says what a slow project waits for", async ({ page }) => {
  const trust = await mockTrust(page, {}, info())
  await page.addInitScript(
    ({ directory, server }) =>
      localStorage.setItem(
        "jollicode.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID: "draft_project_trust", server, directory }]),
      ),
    { directory, server },
  )
  await page.goto("/new-session?draftId=draft_project_trust")
  await page.getByRole("dialog", { name: question }).getByRole("button", { name: decline }).click()
  await expect(badge(page)).toBeVisible()
  await trust.preparing("installing")
  await expect(page.getByRole("status").filter({ hasText: "Installing the project's dependencies…" })).toBeVisible()
  await trust.preparing("done")
  await expect(badge(page)).toBeVisible()
})

test("says that trust applies after the running reply", async ({ page }) => {
  await openProject(page, { sessionStatus: { [sessions[0]!.id]: { type: "busy" } } })
  await page.getByRole("dialog", { name: question }).getByRole("button", { name: "Trust and run" }).click()
  await expect(page.getByText("It runs with your trust once the running reply has finished")).toBeVisible()
})

test("asks nothing about a project that needs no trust", async ({ page }) => {
  const trust = await openProject(page, {}, info({ active: "plain", state: "plain", items: [] }))
  await expect.poll(() => trust.requests).toBeGreaterThan(0)
  await expect(badge(page)).toBeHidden()
  await expect(page.getByRole("dialog")).toBeHidden()
})

test("stops trusting a project from its menu", async ({ page }) => {
  const trust = await mockTrust(page, {}, info({ active: "trusted", state: "trusted" }))
  await page.goto("/")
  const row = page.locator('[data-component="home-project-row"]').filter({ hasText: "project-trust" })
  await expectAppVisible(row)
  await row.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Project trust" }).click()

  const dialog = page.getByRole("dialog", { name: "You trust this project" })
  await expect(dialog.getByRole("button", { name: "Close" }).last()).toBeFocused()
  await dialog.getByRole("button", { name: "Stop trusting" }).click()
  await expect(dialog).toBeHidden()
  expect(trust.revoked).toBe(1)
})

function badge(page: Page) {
  return page.locator('[data-action="project-trust"]')
}

async function openProject(page: Page, options: Options = {}, initial = info()) {
  const trust = await mockTrust(page, options, initial)
  await page.goto(`/server/${base64Encode(server)}/session/${sessions[0]!.id}`)
  await expectAppVisible(page.locator('[data-component="prompt-input-v2"]'))
  return trust
}

type Options = { sessionStatus?: Record<string, unknown> }

/** A server whose project trust is `info`, which a test changes to change the project. */
async function mockTrust(page: Page, options: Options, initial: ProjectTrustInfo) {
  const transport = await installSseTransport<{ directory: string; payload: Record<string, unknown> }>(page, { server })
  const state = {
    info: initial,
    decisions: [] as { fingerprint: string; decision: string }[],
    revoked: 0,
    requests: 0,
    /** The server opened the project again. */
    reopened: () =>
      transport.send({
        directory,
        payload: { id: "evt_disposed", type: "server.instance.disposed", properties: { directory } },
      }),
    preparing: (step: string) =>
      transport.send({
        directory,
        payload: { id: `evt_${step}`, type: "project.preparing", properties: { directory, step } },
      }),
  }
  await mockOpenCodeServer(page, {
    directory,
    project: {
      id: "proj_project_trust",
      worktree: directory,
      vcs: "git",
      name: "project-trust",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions,
    pageMessages: () => ({ items: [] }),
    ...options,
  })
  await page.route(`${server}/project/trust**`, async (route) => {
    const method = route.request().method()
    if (method === "OPTIONS") return route.fallback()
    state.requests++
    if (method === "DELETE") {
      state.revoked++
      state.info = info({ active: "trusted", declined: true })
    }
    if (method === "POST") {
      const decision = route.request().postDataJSON() as { fingerprint: string; decision: string }
      if (decision.fingerprint !== state.info.fingerprint)
        return route.fulfill({
          status: 409,
          headers: { "access-control-allow-origin": "*" },
          json: { _tag: "ProjectTrustChangedError", message: "changed", trust: state.info },
        })
      state.decisions.push(decision)
      state.info =
        decision.decision === "trusted" ? { ...state.info, state: "trusted" } : { ...state.info, declined: true }
    }
    return route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: state.info })
  })
  await page.addInitScript(
    ({ directory, server, sessions }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "jollicode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "jollicode.window.browser.dat:tabs",
        JSON.stringify(sessions.map((sessionId) => ({ type: "session", server, sessionId }))),
      )
    },
    { directory, server, sessions: sessions.map((item) => item.id) },
  )
  return state
}

function info(value: Partial<ProjectTrustInfo> = {}): ProjectTrustInfo {
  return {
    available: true,
    active: "restricted",
    state: "restricted",
    declined: false,
    changed: false,
    fingerprint: "one",
    items: [
      { kind: "mcp", path: ".jollicode/jollicode.json", detail: "npx -y  some-server --flag" },
      { kind: "plugin", path: ".jollicode/plugins/\u202egnp.ts" },
    ],
    ...value,
  }
}

function session(id: string, title: string) {
  return {
    id,
    slug: id,
    projectID: "proj_project_trust",
    directory,
    title,
    version: "dev",
    time: { created: 1700000000000, updated: 1700000000000 },
  }
}
