/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { Config } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import type { CourseStore } from "../../src/feature-plugins/jolli/course-store"
import { SessionTop } from "../../src/feature-plugins/jolli/session-top"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

async function setup(replies: (() => Promise<unknown>)[]) {
  let reads = 0
  const [connected, setConnected] = createSignal(true)
  // SAFETY: SessionTop only reads the opener through this method.
  const api = {
    experimental: {
      jolli: {
        session: {
          get: () => {
            reads++
            const reply = replies.shift()
            if (!reply) throw new Error("unexpected opener read")
            return reply()
          },
        },
      },
    },
  } as unknown as OpenCodeClient
  // SAFETY: SessionTop only reads the assistant's brief from the course store.
  const courses = { assistant: () => undefined } as unknown as CourseStore
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <Config.ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <SessionTop sessionID="ses_1" bound courses={courses} api={() => api} connected={connected} />
          </ThemeProvider>
        </Config.ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 6 },
  )
  // Poll with a wall-clock deadline: the read is a promise, not a frame.
  const frame = async (matches: (text: string) => boolean) => {
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      await app.renderOnce()
      const text = app.captureCharFrame()
      if (matches(text)) return text
      await Bun.sleep(10)
    }
    throw new Error(`frame never matched:\n${app.captureCharFrame()}`)
  }
  const reconnect = () => {
    setConnected(false)
    setConnected(true)
  }
  return { app, frame, reconnect, reads: () => reads, [Symbol.dispose]: () => app.renderer.destroy() }
}

test("an opener whose read failed while the connection dropped is read again once it is back", async () => {
  using fixture = await setup([
    () => Promise.reject(new Error("Transport")),
    () => Promise.resolve({ opened: true, opener: "Welcome to the studio" }),
  ])
  await fixture.frame(() => fixture.reads() === 1)
  await Bun.sleep(0)
  expect(fixture.app.captureCharFrame()).not.toContain("Welcome to the studio")
  fixture.reconnect()
  await fixture.frame((text) => text.includes("Welcome to the studio"))
  expect(fixture.reads()).toBe(2)
})

test("an opener that was read is not read again on a reconnect", async () => {
  using fixture = await setup([() => Promise.resolve({ opened: true, opener: "Welcome to the studio" })])
  await fixture.frame((text) => text.includes("Welcome to the studio"))
  fixture.reconnect()
  await Bun.sleep(0)
  await fixture.app.renderOnce()
  expect(fixture.reads()).toBe(1)
})
