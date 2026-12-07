/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { Config } from "../../src/config"
import type { InteractiveCourseTask } from "../../src/context/client"
import { ThemeProvider } from "../../src/context/theme"
import { TaskHeader } from "../../src/feature-plugins/jolli/task-header"
import { emptyThemeSource } from "../fixture/fixture"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("the task header reads again when its session goes idle, and polls only while it is", async () => {
  const methods: string[] = []
  // SAFETY: the header only reads a task binding and its assignment's tasks.
  const request: InteractiveCourseTask = async (input) => {
    methods.push(input.method)
    if (input.method === "get") return { output: { assignmentId: "org:3", partId: "org:30" } } as never
    return {
      output: {
        tasks: [
          {
            title: "Task 1 · Proof",
            assistantId: "7",
            partId: "org:30",
            model: { providerID: "jolli-anthropic", id: "m" },
            standing: { kind: "in-progress", optional: false },
          },
        ],
      },
    } as never
  }
  const [busy, setBusy] = createSignal(false)
  let poll = () => {}
  const app = await testRender(
    () => (
      <TestTuiContexts>
        <Config.ConfigProvider config={createTuiResolvedConfig()}>
          <ThemeProvider mode="dark" source={emptyThemeSource}>
            <TaskHeader
              sessionID="ses_1"
              courseId="org:42"
              request={request}
              location={{ directory: "/work" }}
              busy={busy}
              schedule={(callback) => {
                poll = callback
                return () => {}
              }}
            />
          </ThemeProvider>
        </Config.ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 80, height: 6 },
  )
  // Each read starts with `get` before its first await, so a read the header starts shows at once.
  const reads = () => methods.filter((method) => method === "get").length
  // Poll with a wall-clock deadline for a read's second request, which follows an awaited reply.
  const settled = async (count: number) => {
    const deadline = Date.now() + 2000
    while (methods.length < count && Date.now() < deadline) await Bun.sleep(10)
  }
  try {
    await settled(2)
    expect(reads()).toBe(1)
    setBusy(true)
    poll()
    await Promise.resolve()
    expect(reads()).toBe(1)
    // Going idle reads the task again at once, without waiting for the poll.
    setBusy(false)
    await Promise.resolve()
    expect(reads()).toBe(2)
    await settled(4)
    poll()
    await Promise.resolve()
    expect(reads()).toBe(3)
  } finally {
    app.renderer.destroy()
  }
})
