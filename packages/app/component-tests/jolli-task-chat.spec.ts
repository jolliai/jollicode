import type { JSHandle, Page } from "@playwright/test"
import { expect, sourceURL, story } from "../../stories/playwright/story"

const modules = {
  chat: sourceURL(new URL("../../gui-plugins/src/jolli/group/task-chat.fixture.tsx", import.meta.url)),
  host: sourceURL(new URL("./plugin-host.fixture.tsx", import.meta.url)),
}

const EXISTING = "school:math:chat2"

const CREATED = "school:math:chat1"

type TaskChatHost = {
  calls(): { openTask: number; list: number; gets: Record<string, number>; released: number }
  open(id: string): void
  leave(): void
  failNextOpen(): void
  configure(id: string, change: { unreachable?: boolean; refusal?: string; boundary?: number }): void
  update(): void
  transcribe(text: string): void
  transcriptions(): number
  unmount(): void
}

async function mountTaskChat(page: Page, groupChat = true) {
  // SAFETY: the fixture module's `mountTaskChat` returns the host `TaskChatHost` describes.
  return page.evaluateHandle(
    async ({ modules, groupChat }) => {
      const [{ mountTaskChat }, { mountPlugins }] = await Promise.all([import(modules.chat), import(modules.host)])

      return mountTaskChat(mountPlugins, { groupChat })
    },
    { modules, groupChat },
  ) as Promise<JSHandle<TaskChatHost>>
}

const calls = (host: JSHandle<TaskChatHost>) => host.evaluate((host) => host.calls())

story("a task row opens its group's chat from outside the group chat page", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")
  const host = await mountTaskChat(page)
  const fixture = page.getByTestId("task-chat")

  await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("button", { name: "Start", exact: true })).toHaveCount(3)
  // The task done alone names no chat.
  await expect(dialog.getByRole("button", { name: "Group chat", exact: true })).toHaveCount(2)

  await dialog.getByRole("button", { name: "Group chat", exact: true }).nth(1).click()
  await expect(dialog).toHaveCount(0)
  await expect(fixture.getByLabel("Current page")).toHaveText(EXISTING)
  await expect(fixture.getByRole("heading", { name: "Proof group · Second proof" })).toBeVisible()
  expect((await calls(host)).openTask).toBe(0)
  await host.evaluate((host) => host.unmount())
})

story(
  "a task row with no chat yet keeps the gateway's refusal on its row, wrapped, then opens the chat it makes",
  async ({ mount, page }) => {
    await mount("ui-line-comment--editor")
    const host = await mountTaskChat(page)
    const fixture = page.getByTestId("task-chat")

    await host.evaluate((host) => host.failNextOpen())
    await fixture.getByRole("button", { name: "Open assignments", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("button", { name: "Group chat", exact: true }).first().click()

    const refusal = dialog.getByRole("alert")
    await expect(refusal).toContainText("could not be opened because the school's gateway")
    expect((await calls(host)).openTask).toBe(1)
    await expect(fixture.getByLabel("Current page")).toHaveText("Another page")

    // The dialog keeps its own padding and width over another page, and the long sentence wraps inside it.
    const box = await dialog.boundingBox()
    const line = await refusal.boundingBox()
    expect(box && box.width).toBeGreaterThan(320)
    expect(box && line && line.x - box.x).toBeGreaterThan(8)
    expect(box && line && line.x + line.width).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0))
    expect(line?.height).toBeGreaterThan(30)
    expect(await refusal.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)

    await dialog.getByRole("button", { name: "Group chat", exact: true }).first().click()
    await expect(dialog).toHaveCount(0)
    await expect(fixture.getByLabel("Current page")).toHaveText(CREATED)
    expect((await calls(host)).openTask).toBe(2)
    // The chat it made joins the plugin's list of chats.
    await expect
      .poll(async () => {
        await fixture.getByRole("button", { name: "Read chat list", exact: true }).click()

        return fixture.getByLabel("Listed chats").textContent()
      })
      .toContain(CREATED)
    await host.evaluate((host) => host.unmount())
  },
)

story("with group chat off a task row offers no group chat", async ({ mount, page }) => {
  await mount("ui-line-comment--editor")
  const host = await mountTaskChat(page, false)

  await page.getByTestId("task-chat").getByRole("button", { name: "Open assignments", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("button", { name: "Start", exact: true })).toHaveCount(3)
  await expect(dialog.getByRole("button", { name: "Group chat", exact: true })).toHaveCount(0)
  await host.evaluate((host) => host.unmount())
})

story(
  "an open chat that could not be read is read again on its own, backing off, until it closes",
  async ({ mount, page }) => {
    await page.clock.install({ time: new Date("2026-12-16T08:00:00Z") })
    await mount("ui-line-comment--editor")
    const host = await mountTaskChat(page)
    await page.clock.pauseAt(new Date("2026-12-16T08:01:00Z"))
    const gets = async () => (await calls(host)).gets[EXISTING] ?? 0

    await host.evaluate((host, id) => host.configure(id, { unreachable: true }), EXISTING)
    await host.evaluate((host, id) => host.open(id), EXISTING)
    await expect.poll(gets).toBe(1)
    await page.clock.runFor(1_999)
    expect(await gets()).toBe(1)
    await page.clock.runFor(1)
    await expect.poll(gets).toBe(2)
    await page.clock.runFor(3_999)
    expect(await gets()).toBe(2)
    await page.clock.runFor(1)
    await expect.poll(gets).toBe(3)

    await host.evaluate((host) => host.leave())
    await page.clock.runFor(120_000)
    expect(await gets()).toBe(3)
    await host.evaluate((host) => host.unmount())
  },
)

story(
  "an open task chat reads again when its write access changes, and says why it is read only",
  async ({ mount, page }) => {
    await page.clock.install({ time: new Date("2026-12-16T08:00:00Z") })
    await mount("ui-line-comment--editor")
    const host = await mountTaskChat(page)
    await page.clock.pauseAt(new Date("2026-12-16T08:01:00Z"))
    const fixture = page.getByTestId("task-chat")
    const gets = async () => (await calls(host)).gets[EXISTING] ?? 0

    await host.evaluate((host, id) => host.configure(id, { boundary: 5_000 }), EXISTING)
    await host.evaluate((host, id) => host.open(id), EXISTING)
    await expect(fixture.getByRole("textbox", { name: "Message the group" })).toBeVisible()
    expect(await gets()).toBe(1)

    // The task stops taking submissions at the boundary.
    await host.evaluate(
      (host, id) => host.configure(id, { boundary: undefined, refusal: "submissions_stopped" }),
      EXISTING,
    )
    await page.clock.runFor(4_999)
    expect(await gets()).toBe(1)
    await page.clock.runFor(1)
    await expect.poll(gets).toBe(2)
    await expect(fixture.getByText("This assignment stopped taking submissions at its due date.")).toBeVisible()
    await expect(fixture.getByRole("textbox", { name: "Message the group" })).toHaveCount(0)
    await host.evaluate((host) => host.unmount())
  },
)

story(
  "refused writing stops a running microphone, while a clip already recorded still transcribes",
  async ({ mount, page, context }) => {
    await context.grantPermissions(["microphone"])
    await mount("ui-line-comment--editor")

    // The page has no microphone: each capture gets the live track of a tone instead.
    const microphones = await page.evaluateHandle(() => {
      const streams: MediaStream[] = []

      navigator.mediaDevices.getUserMedia = async () => {
        const audio = new AudioContext()
        const tone = audio.createOscillator()
        const destination = audio.createMediaStreamDestination()

        tone.connect(destination)
        tone.start()
        streams.push(destination.stream)

        return destination.stream
      }

      return streams
    })

    const ended = () =>
      microphones.evaluate((streams) =>
        streams.map((stream) => stream.getTracks().every((track) => track.readyState === "ended")),
      )

    const host = await mountTaskChat(page)
    const fixture = page.getByTestId("task-chat")
    const status = fixture.getByRole("status").filter({ hasText: /Listening|Transcribing/ })

    await host.evaluate((host, id) => host.open(id), EXISTING)
    await fixture.getByRole("button", { name: "Record", exact: true }).click()
    await expect(status).toContainText("Listening…")
    await host.evaluate((host, id) => {
      host.configure(id, { refusal: "assignment_closed" })
      host.update()
    }, EXISTING)
    await expect(fixture.getByText("This assignment is closed.")).toBeVisible()
    await expect(status).toHaveCount(0)
    await expect.poll(ended).toEqual([true])
    await expect.poll(async () => (await calls(host)).released).toBe(1)

    await host.evaluate((host, id) => {
      host.configure(id, { refusal: undefined })
      host.update()
    }, EXISTING)
    await fixture.getByRole("button", { name: "Record", exact: true }).click()
    await expect(status).toContainText("Listening…")
    // Capture takes the tone in blocks of 4096 samples, 256 ms each at 16 kHz; an empty clip is not transcribed.
    await page.waitForTimeout(1_000)
    await status.getByRole("button", { name: "Stop and transcribe", exact: true }).click()
    await expect(status).toContainText("Transcribing…")
    await expect.poll(() => host.evaluate((host) => host.transcriptions())).toBe(1)
    await host.evaluate((host, id) => {
      host.configure(id, { refusal: "assignment_closed" })
      host.update()
    }, EXISTING)
    await expect(fixture.getByText("This assignment is closed.")).toBeVisible()
    // Read only now, the transcript still on its way shows outside the composer, where it can be cancelled.
    await expect(status.getByRole("button", { name: "Cancel", exact: true })).toBeVisible()
    await host.evaluate((host) => host.transcribe("A recorded thought"))
    await expect(status).toHaveCount(0)
    await expect(fixture.getByRole("alert")).toHaveCount(0)
    expect(await ended()).toEqual([true, true])
    await host.evaluate((host) => host.unmount())
  },
)
