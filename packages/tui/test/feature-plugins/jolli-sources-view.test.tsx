/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { testRender } from "@opentui/solid"
import { createSignal, For } from "solid-js"
import { Config } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { createAnswerSources, SETTLED_EVENT, Sources } from "../../src/feature-plugins/jolli/sources"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const handout = { kind: "material", materialId: "11", title: "Course handout" }

type Call = { readonly method: string; readonly input: { readonly sessionID: string; readonly messageIDs: string[] } }
type Reply = (call: Call) => Promise<unknown>

// The components under test are the real footers and their shared store; Core is a scripted rpc.call and the event
// bus a local emitter.
async function setup(replies: Reply[], messages = ["msg_1"]) {
  const calls: Call[] = []
  const handlers = new Set<(type: string, data: unknown) => void>()
  const [connected, setConnected] = createSignal(true)
  // SAFETY: the sources store only uses rpc.call.
  const api = {
    rpc: {
      call: (input: Call) => {
        calls.push(input)
        const reply = replies.shift()
        if (!reply) throw new Error("unexpected sources read")
        return reply(input)
      },
    },
  } as unknown as OpenCodeClient
  const Footers = () => {
    const sources = createAnswerSources({
      api: () => api,
      location: () => ({ directory: "/work" }),
      listen: (handler) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      connected,
    })
    return (
      <box flexDirection="column">
        <For each={messages}>
          {(messageID) => <Sources sessionID="ses_1" messageID={messageID} sources={sources} />}
        </For>
      </box>
    )
  }
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <Config.ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <Footers />
          </ThemeProvider>
        </Config.ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 12 },
  )
  const emit = (type: string, data: unknown) => handlers.forEach((handler) => handler(type, data))
  // Poll the frame with a wall-clock deadline: the read is a promise, not a frame.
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
  return { app, calls, emit, frame, setConnected, [Symbol.dispose]: () => app.renderer.destroy() }
}

/** Answers every asked footer: with `sources` when listed, as still pending (null) otherwise. */
const reply =
  (answers: Record<string, unknown[]> = {}): Reply =>
  (call) =>
    Promise.resolve({
      output: call.input.messageIDs.map((messageID) => ({
        messageID,
        answer: answers[messageID] ? { messageID, part: 0, sources: answers[messageID] } : null,
      })),
    })

test("footers that mount together are read in one call", async () => {
  using fixture = await setup([reply({ msg_2: [handout] })], ["msg_1", "msg_2", "msg_3"])
  await fixture.frame((text) => text.includes("Course handout"))
  expect(fixture.calls).toHaveLength(1)
  expect(fixture.calls[0]).toMatchObject({
    method: "answers",
    input: { sessionID: "ses_1", messageIDs: ["msg_1", "msg_2", "msg_3"] },
  })
})

test("a read that failed before Core's plugin loaded is retried when the plugins change", async () => {
  using fixture = await setup([
    () => Promise.reject(new Error("RPC is unavailable: jolli.course-sources")),
    reply({ msg_1: [handout] }),
  ])
  await fixture.frame(() => fixture.calls.length === 1)
  expect(fixture.app.captureCharFrame()).not.toContain("Course handout")
  fixture.emit("plugin.updated", {})
  expect(await fixture.frame((text) => text.includes("Course handout"))).toContain("Course materials:")
  expect(fixture.calls).toHaveLength(2)
  // Once read, a later plugin change does not read again.
  fixture.emit("plugin.updated", {})
  await Bun.sleep(0)
  expect(fixture.calls).toHaveLength(2)
})

test("only this answer's settlement reads its sources again", async () => {
  using fixture = await setup([reply(), reply({ msg_1: [handout] })])
  await fixture.frame(() => fixture.calls.length === 1)
  fixture.emit(SETTLED_EVENT, { sessionID: "ses_1", messageID: "msg_other" })
  fixture.emit("plugin.updated", {})
  await Bun.sleep(0)
  expect(fixture.calls).toHaveLength(1)
  fixture.emit(SETTLED_EVENT, { sessionID: "ses_1", messageID: "msg_1" })
  await fixture.frame((text) => text.includes("Course handout"))
  expect(fixture.calls).toHaveLength(2)
  expect(fixture.calls[1]?.input.messageIDs).toEqual(["msg_1"])
})

test("a reconnect reads again only the footers still pending, since a settlement sent meanwhile was missed", async () => {
  using fixture = await setup([reply({ msg_1: [] }), reply({ msg_2: [handout] })], ["msg_1", "msg_2"])
  await fixture.frame(() => fixture.calls.length === 1)
  await Bun.sleep(0)
  fixture.setConnected(false)
  fixture.setConnected(true)
  await fixture.frame((text) => text.includes("Course handout"))
  // msg_1 settled with no sources, so only msg_2 is asked again.
  expect(fixture.calls[1]?.input.messageIDs).toEqual(["msg_2"])
})

test("a re-read that fails keeps the sources already shown", async () => {
  using fixture = await setup([reply({ msg_1: [handout] }), () => Promise.reject(new Error("offline"))])
  await fixture.frame((text) => text.includes("Course handout"))
  fixture.emit(SETTLED_EVENT, { sessionID: "ses_1", messageID: "msg_1" })
  await fixture.frame(() => fixture.calls.length === 2)
  await Bun.sleep(0)
  await fixture.app.renderOnce()
  expect(fixture.app.captureCharFrame()).toContain("Course handout")
})
