/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import { Keymap } from "../../src/context/keymap"
import { RunFooterView } from "../../src/mini/footer.view"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import type { FooterCourses, FooterState, MiniCourseChoice, RunPrompt } from "../../src/mini/types"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const tuiConfig = { ...createTuiResolvedConfig(), animations: false }
const choices: MiniCourseChoice[] = [
  { courseId: "101", assistantId: "1", course: "CS 101 — Intro", assistant: "Tutor", default: true },
  { courseId: "101", assistantId: "2", course: "CS 101 — Intro", assistant: "Grader", default: false },
  { courseId: "303", assistantId: "3", course: "ART 303 — Studio", assistant: "Critic", default: true },
]

/** The real footer view, with the course picker's inputs exposed to the test. */
async function renderFooter(courses: FooterCourses | undefined) {
  const [state] = createSignal<FooterState>({
    phase: "idle",
    status: "",
    notice: "",
    model: "Course Opus",
    usage: undefined,
    first: false,
    interrupt: 0,
    exit: 0,
  })
  const [current, setCourses] = createSignal(courses)
  const calls = {
    opened: 0,
    closed: 0,
    selected: [] as MiniCourseChoice[],
    submitted: [] as RunPrompt[],
    statuses: [] as string[],
  }
  const app = await testRender(
    () => (
      <box width={100} height={20}>
        <Keymap.Provider config={tuiConfig}>
          <RunFooterView
            directory={() => "/tmp"}
            findFiles={async () => []}
            agents={() => []}
            references={() => []}
            commands={() => []}
            providers={() => undefined}
            currentAgent={() => "Build"}
            currentAgentID={() => "build"}
            currentModel={() => undefined}
            variants={() => []}
            currentVariant={() => undefined}
            state={state}
            theme={() => RUN_THEME_FALLBACK}
            tuiConfig={tuiConfig}
            mono={false}
            miniSettings={() => resolveMiniSettings()}
            onSubmit={(prompt) => {
              calls.submitted.push(prompt)
              return true
            }}
            onPermissionReply={() => {}}
            onFormReply={() => {}}
            onFormCancel={() => {}}
            onCycle={() => {}}
            onInterrupt={() => false}
            onEditorOpen={async () => undefined}
            onInputClear={() => {}}
            onExit={() => {}}
            onAgentSelect={() => {}}
            onModelSelect={() => {}}
            onVariantSelect={() => {}}
            onRows={() => {}}
            onLayout={() => {}}
            onStatus={(status) => calls.statuses.push(status)}
            onMiniSettingChange={() => {}}
            courses={current}
            onCourseOpen={() => calls.opened++}
            onCourseSelect={(choice) => calls.selected.push(choice)}
            onCourseClose={() => calls.closed++}
          />
        </Keymap.Provider>
      </box>
    ),
    { width: 100, height: 20, kittyKeyboard: true, exitOnCtrlC: false },
  )
  return { ...app, calls, setCourses }
}

test("/course opens the course picker, which lists each open assistant under its course", async () => {
  const app = await renderFooter({ current: { courseId: "101", assistantId: "1" } })
  try {
    await app.renderOnce()
    await app.mockInput.typeText("/course")
    app.mockInput.pressEnter()
    await Bun.sleep(0)
    await app.renderOnce()
    expect(app.calls.opened).toBe(1)
    expect(app.captureCharFrame()).toContain("Courses loading")

    app.setCourses({ choices, current: { courseId: "101", assistantId: "1" } })
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("Select course")
    expect(frame).toContain("CS 101 — Intro")
    expect(frame).toContain("ART 303 — Studio")
    expect(frame).toContain("Grader")
    expect(frame).toContain("current")

    await app.mockInput.typeText("critic")
    await app.renderOnce()
    app.mockInput.pressEnter()
    await app.renderOnce()
    expect(app.calls.selected).toEqual([choices[2]])
    expect(app.calls.submitted).toEqual([])
    expect(app.captureCharFrame()).not.toContain("Select course")
  } finally {
    app.renderer.destroy()
  }
})

test("closing the course picker tells the runtime, so a session waiting on it can stop", async () => {
  const app = await renderFooter({ choices })
  try {
    await app.renderOnce()
    await app.mockInput.typeText("/assistant")
    app.mockInput.pressEnter()
    await Bun.sleep(0)
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("Select course")
    app.mockInput.pressEscape()
    await app.renderOnce()
    expect(app.calls.closed).toBe(1)
    expect(app.captureCharFrame()).not.toContain("Select course")
  } finally {
    app.renderer.destroy()
  }
})

test("a terminal without the private channel says why instead of opening the picker", async () => {
  const unavailable = "Course chats need the Jolli Code terminal on this computer."
  const app = await renderFooter({ unavailable })
  try {
    await app.renderOnce()
    await app.mockInput.typeText("/course")
    app.mockInput.pressEnter()
    await Bun.sleep(0)
    await app.renderOnce()
    expect(app.calls.statuses).toEqual([unavailable])
    expect(app.calls.opened).toBe(0)
    expect(app.captureCharFrame()).not.toContain("Select course")
  } finally {
    app.renderer.destroy()
  }
})

test("where course sessions are off, /course stays an ordinary prompt", async () => {
  const app = await renderFooter(undefined)
  try {
    await app.renderOnce()
    await app.mockInput.typeText("/course")
    app.mockInput.pressEnter()
    await Bun.sleep(0)
    await app.renderOnce()
    // The first Enter closes the empty slash menu; the second sends the text as typed.
    app.mockInput.pressEnter()
    await Bun.sleep(0)
    expect(app.calls.submitted.map((prompt) => prompt.text)).toEqual(["/course"])
    expect(app.calls.opened).toBe(0)
  } finally {
    app.renderer.destroy()
  }
})
