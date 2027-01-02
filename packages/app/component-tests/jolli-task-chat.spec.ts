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

async function mountTaskChat(page: Page, groupChat = true, member?: number) {
  // SAFETY: the fixture module's `mountTaskChat` returns the host `TaskChatHost` describes.
  return page.evaluateHandle(
    async ({ modules, groupChat, member }) => {
      const [{ mountTaskChat }, { mountPlugins }] = await Promise.all([import(modules.chat), import(modules.host)])

      return mountTaskChat(mountPlugins, { groupChat, member })
    },
    { modules, groupChat, member },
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

    const microphones = await toneMicrophone(page)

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

async function toneMicrophone(page: Page) {
  // The page has no microphone: each capture gets the live track of a tone instead.
  return page.evaluateHandle(() => {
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
}

story(
  "two members exchange a recorded draft, reconnect and read a long chat aloud without losing their positions",
  async ({ mount, page, browser, context }) => {
    const peer = await browser.newPage()

    const messages: {
      id: number
      seq: number
      turnId: number
      kind: string
      timestamp: string
      role: string
      content: string
      authorId: number
    }[] = []

    try {
      await context.grantPermissions(["microphone"])
      await mount("ui-line-comment--editor")
      await peer.goto(page.url())
      await expect(peer.locator("#story-root")).toBeVisible()
      await toneMicrophone(page)
      const text = "My recorded proof"
      const audio: Buffer[] = []
      const segments: number[][] = [[], []]

      const join = async (window: Page, member: number) => {
        await window.route(`**/fixture/chats/${encodeURIComponent(EXISTING)}/voice/*`, async (route) => {
          const request = route.request()

          if (request.url().endsWith("/transcription")) {
            const wav = request.postDataBuffer()

            if (!wav || wav.toString("ascii", 0, 4) !== "RIFF" || wav.length <= 44) return route.abort()
            audio.push(wav)

            return route.fulfill({ json: { text } })
          }

          const body = request.postDataJSON()

          if (!request.url().endsWith("/read-aloud") || body.messageId !== messages.length) return route.abort()

          if (body.segment === 1 && body.narrationVersion !== "proof") return route.abort()
          segments[member - 1].push(body.segment)

          return route.fulfill({
            body: audio[0],
            contentType: "audio/wav",
            headers: { "x-voice-narration-version": "proof", "x-voice-segment-count": "2" },
          })
        })
        await window.route(`**/fixture/chats/${encodeURIComponent(EXISTING)}/messages`, async (route) => {
          if (route.request().method() === "GET") return route.fulfill({ json: messages })
          const body = route.request().postDataJSON()
          const id = messages.length + 1
          messages.push({
            id,
            seq: id,
            turnId: id,
            kind: "message",
            timestamp: new Date().toISOString(),
            role: "user",
            content: body.message,
            authorId: member,
          })

          return route.fulfill({ json: { status: "ok" } })
        })
        const host = await mountTaskChat(window, true, member)
        await host.evaluate((host, id) => host.open(id), EXISTING)
        await expect(window.getByRole("heading", { name: "Proof group · Second proof" })).toBeVisible()

        return host
      }

      const a = await join(page, 1)
      const b = await join(peer, 2)
      const draft = page.getByRole("textbox", { name: "Message the group" })
      const received = peer.getByRole("log", { name: "Messages" })
      await page.getByRole("button", { name: "Record", exact: true }).click()
      await expect(page.getByRole("status").filter({ hasText: "Listening…" })).toBeVisible()
      // Allow a 4096-sample audio block to reach the recorder before ending the clip.
      await page.waitForTimeout(1000)
      await page.getByRole("button", { name: "Stop and transcribe" }).click()
      await expect(draft).toHaveValue(text)
      expect(audio).toHaveLength(1)
      expect(audio[0].readUInt32LE(24)).toBe(16000)
      expect(audio[0].subarray(44).some((byte) => byte !== 0)).toBe(true)
      expect(messages).toHaveLength(0)
      await page.getByRole("button", { name: "Send", exact: true }).click()
      await expect(draft).toHaveValue("")
      await b.evaluate((host) => host.update())
      await expect(received.getByText(text, { exact: true })).toBeVisible()
      const before = (await calls(a)).gets[EXISTING]
      await a.evaluate((host, id) => {
        host.configure(id, { unreachable: true })
        host.update()
      }, EXISTING)
      await expect.poll(async () => (await calls(a)).gets[EXISTING]).toBeGreaterThan(before)
      await peer.getByRole("textbox", { name: "Message the group" }).fill("I agree")
      await peer.getByRole("button", { name: "Send", exact: true }).click()
      await expect(received.getByText("I agree", { exact: true })).toBeVisible()
      const history = page.getByRole("log", { name: "Messages" })
      await expect(history.getByText("I agree", { exact: true })).toHaveCount(0)
      await a.evaluate((host, id) => host.configure(id, { unreachable: false }), EXISTING)
      await expect(history.getByText("I agree", { exact: true })).toBeVisible()
      expect(messages.map((m) => m.authorId)).toEqual([1, 2])

      const reply = () => {
        const id = messages.length + 1
        const content = "Explanation " + id
        messages.push({
          id,
          seq: id,
          turnId: id,
          kind: "message",
          timestamp: new Date().toISOString(),
          role: "assistant",
          content,
          authorId: 0,
        })

        return content
      }

      const newest = Array.from({ length: 24 }, reply).at(-1)!
      await a.evaluate((host) => host.leave())
      await expect(draft).toHaveCount(0)
      await a.evaluate((host, id) => host.open(id), EXISTING)
      await expect(history.getByText(text, { exact: true })).toBeVisible()
      await expect(history.getByText("I agree", { exact: true })).toBeVisible()
      await b.evaluate((host) => host.update())

      for (const log of [history, received]) {
        await expect(log.getByText(newest, { exact: true })).toBeInViewport()
        await expect(log.getByText(text, { exact: true })).not.toBeInViewport()
        await log.getByRole("button", { name: "Read aloud" }).last().click()
      }

      await expect
        .poll(() => segments)
        .toEqual([
          [0, 1],
          [0, 1],
        ])
      await expect.poll(async () => (await calls(b)).released).toBe(1)
      await expect.poll(async () => (await calls(a)).released).toBe(2)
      await received.getByRole("button", { name: "Read aloud" }).last().click()
      await expect.poll(() => segments[1]).toEqual([0, 1, 0])
      await received.getByRole("button", { name: "Stop audio" }).click()
      await expect.poll(async () => (await calls(b)).released).toBe(2)
      await received.evaluate((el) => {
        el.scrollTop = 0
      })
      await expect(received.getByText(text, { exact: true })).toBeInViewport()
      const next = reply()
      await Promise.all([a, b].map((host) => host.evaluate((h) => h.update())))
      await expect(history.getByText(next, { exact: true })).toBeInViewport()
      await expect(received.getByText(next, { exact: true })).toBeAttached()
      await expect(received.getByText(text, { exact: true })).toBeInViewport()
      await received.evaluate((el) => {
        el.scrollTop = el.scrollHeight
      })
      await expect(received.getByText(next, { exact: true })).toBeInViewport()
      const last = reply()
      await Promise.all([a, b].map((host) => host.evaluate((h) => h.update())))

      for (const log of [history, received]) {
        await expect(log.getByText(last, { exact: true })).toBeInViewport()
        await expect(log.getByText(/^Explanation /)).toHaveText(messages.slice(2).map((m) => m.content))
      }

      expect(segments[1]).toEqual([0, 1, 0])
      await a.evaluate((host) => host.unmount())
      await b.evaluate((host) => host.unmount())
    } finally {
      await peer.close()
    }
  },
)
