/** @jsxImportSource @opentui/solid */
import type { OpenCodeClient, PermissionRequest } from "@opencode/client"
import type { TextareaRenderable } from "@opentui/core"
import { testRender, type JSX } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal, onMount } from "solid-js"
import { ConfigProvider } from "../../../src/config"
import { ClientProvider } from "../../../src/context/client"
import { DataProvider, useData, type FormWithLocation } from "../../../src/context/data"
import { Keymap } from "../../../src/context/keymap"
import { InteractivityProvider } from "../../../src/context/interactivity"
import { LocationProvider } from "../../../src/context/location"
import { ThemeProvider } from "../../../src/context/theme"
import { FormPrompt, FORM_MODE } from "../../../src/routes/session/form"
import { PermissionPrompt } from "../../../src/routes/session/permission"
import { DialogProvider } from "../../../src/ui/dialog"
import { ToastProvider } from "../../../src/ui/toast"
import { emptyThemeSource, tmpdir } from "../../fixture/fixture"
import { createApi, createEventStream, createFetch, json } from "../../fixture/tui-client"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

async function mountPanes(
  root: string,
  render: () => JSX.Element,
  parentID?: string,
  interactivePermissionReply?: OpenCodeClient["permission"]["reply"],
  interactiveFormReply?: OpenCodeClient["session"]["form"]["reply"],
) {
  const [active, setActive] = createSignal(false)
  const replies: unknown[] = []
  const cancellations: string[] = []
  const submissions: string[] = []
  const ready = Promise.withResolvers<void>()
  let peer!: TextareaRenderable
  let keymap!: Keymap
  const transport = createFetch((url, request) => {
    if (url.pathname === "/api/session/ses_scoped")
      return json({
        data: {
          id: "ses_scoped",
          parentID,
          title: "Scoped session",
          projectID: "proj_test",
          location: { directory: root },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname.endsWith("/reply"))
      return request.json().then((body) => {
        replies.push(body)
        return new Response(null, { status: 204 })
      })
    if (url.pathname.endsWith("/cancel")) {
      cancellations.push(url.pathname)
      return new Response(null, { status: 204 })
    }
  }, createEventStream())

  function Panes() {
    const data = useData()
    keymap = Keymap.use()
    onMount(() => void data.session.sync("ses_scoped").then(ready.resolve, ready.reject))
    return (
      <box>
        <InteractivityProvider enabled={!active()}>
          <textarea
            ref={(value) => (peer = value)}
            focused={!active()}
            initialValue="peer"
            onSubmit={() => submissions.push(peer.plainText)}
          />
        </InteractivityProvider>
        <InteractivityProvider enabled={active()}>{render()}</InteractivityProvider>
      </box>
    )
  }

  const app = await testRender(
    () => (
      <TestTuiContexts directory={root} paths={{ home: root, state: root, worktree: root }}>
        <ConfigProvider config={createTuiResolvedConfig({ animations: false })}>
          <Keymap.Provider>
            <ClientProvider
              api={createApi(transport.fetch)}
              interactivePermissionReply={interactivePermissionReply}
              interactiveFormReply={interactiveFormReply}
            >
              <DataProvider directory={root}>
                <LocationProvider>
                  <ThemeProvider mode="dark" source={emptyThemeSource}>
                    <ToastProvider>
                      <DialogProvider>
                        <Panes />
                      </DialogProvider>
                    </ToastProvider>
                  </ThemeProvider>
                </LocationProvider>
              </DataProvider>
            </ClientProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 90, height: 24, kittyKeyboard: true },
  )
  app.renderer.start()
  await ready.promise
  await app.renderOnce()
  return { app, setActive, replies, cancellations, submissions, peer, keymap }
}

function form(fields: FormWithLocation["fields"]): FormWithLocation {
  return { id: "frm_scoped", sessionID: "ses_scoped", title: "Scoped form", fields }
}

const request = {
  id: "per_scoped",
  sessionID: "ses_scoped",
  action: "shell",
  resources: ["echo scoped"],
} satisfies PermissionRequest

test("an inactive form leaves Enter, navigation, and paste with the focused peer", async () => {
  await using tmp = await tmpdir()
  const panes = await mountPanes(tmp.path, () => (
    <FormPrompt
      form={form([
        {
          key: "target",
          type: "string",
          options: [
            { value: "staging", label: "Staging" },
            { value: "production", label: "Production" },
          ],
        },
      ])}
    />
  ))
  try {
    expect(panes.keymap.mode.current()).toBe("base")
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)
    panes.app.mockInput.pressEnter()
    panes.app.mockInput.pressArrow("down")
    panes.app.mockInput.pressKey("2")
    panes.app.mockInput.pressEscape()
    await panes.app.mockInput.pasteBracketedText(" pasted")
    expect(panes.submissions).toEqual(["peer"])
    expect(panes.peer.plainText).toContain("pasted")
    expect(panes.replies).toEqual([])
    expect(panes.cancellations).toEqual([])

    panes.setActive(true)
    expect(panes.keymap.mode.current()).toBe(FORM_MODE)
    panes.app.mockInput.pressEnter()
    await panes.app.waitFor(() => panes.replies.length === 1)
    expect(panes.replies).toEqual([{ answer: { target: "staging" } }])
  } finally {
    panes.app.renderer.destroy()
  }
})

test("a form textarea mounts inactive and restores its draft focus after scope and modal changes", async () => {
  await using tmp = await tmpdir()
  const panes = await mountPanes(tmp.path, () => <FormPrompt form={form([{ key: "notes", type: "string" }])} />)
  try {
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)
    panes.setActive(true)
    const input = panes.app.renderer.currentFocusedEditor
    expect(input).not.toBeNull()
    expect(input?.id).not.toBe(panes.peer.id)
    await panes.app.mockInput.typeText("draft answer")

    const pop = panes.keymap.mode.push("modal")
    expect(panes.app.renderer.currentFocusedEditor).toBeNull()
    panes.setActive(false)
    panes.setActive(true)
    expect(panes.keymap.mode.current()).toBe("modal")
    expect(panes.app.renderer.currentFocusedEditor).toBeNull()
    pop()
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(input?.id)

    panes.setActive(false)
    input?.focus()
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)
    await panes.app.mockInput.typeText(" other")
    await panes.app.mockInput.pasteBracketedText(" pane")
    panes.app.mockInput.pressEnter()
    expect(panes.submissions).toHaveLength(1)
    expect(input?.plainText).toBe("draft answer")
    expect(panes.replies).toEqual([])

    panes.setActive(true)
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(input?.id)
    panes.app.mockInput.pressEnter()
    panes.app.mockInput.pressEnter()
    await panes.app.waitFor(() => panes.replies.length === 1)
    expect(panes.replies).toEqual([{ answer: { notes: "draft answer" } }])
  } finally {
    panes.app.renderer.destroy()
  }
})

test("inactive custom forms cannot intercept a peer using the same form mode", async () => {
  await using tmp = await tmpdir()
  const submitted: unknown[] = []
  const panes = await mountPanes(
    tmp.path,
    () => (
      <FormPrompt
        form={form([
          { key: "target", type: "string", options: [{ value: "staging", label: "Staging" }], custom: true },
        ])}
      />
    ),
    undefined,
    undefined,
    async (reply) => {
      submitted.push(reply)
    },
  )
  try {
    panes.setActive(true)
    panes.app.mockInput.pressArrow("down")
    panes.setActive(false)
    const pop = panes.keymap.mode.push(FORM_MODE)
    await panes.app.mockInput.typeText(" typed")
    await panes.app.mockInput.pasteBracketedText(" pasted")
    panes.app.mockInput.pressEnter()
    await panes.app.renderOnce()
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)
    expect(panes.submissions).toHaveLength(1)
    expect(panes.peer.plainText).toContain("typed")
    expect(panes.peer.plainText).toContain("pasted")
    expect(panes.app.captureCharFrame()).toContain("Type your own answer")
    expect(panes.replies).toEqual([])
    pop()

    panes.setActive(true)
    await panes.app.mockInput.typeText("production target")
    await panes.app.waitFor(() => panes.app.renderer.currentFocusedEditor?.plainText === "production target")
    panes.setActive(false)
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)
    panes.setActive(true)
    expect(panes.app.renderer.currentFocusedEditor?.plainText).toBe("production target")
    panes.app.mockInput.pressEnter()
    expect(submitted).toEqual([
      { sessionID: "ses_scoped", formID: "frm_scoped", answer: { target: "production target" } },
    ])
    expect(panes.replies).toEqual([])
  } finally {
    panes.app.renderer.destroy()
  }
})

test("permission layers leave the focused peer's Enter and navigation alone until activated", async () => {
  await using tmp = await tmpdir()
  const panes = await mountPanes(tmp.path, () => <PermissionPrompt request={request} />)
  try {
    panes.app.mockInput.pressEnter()
    panes.app.mockInput.pressArrow("right")
    panes.app.mockInput.pressEscape()
    expect(panes.submissions).toEqual(["peer"])
    expect(panes.replies).toEqual([])
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)

    panes.setActive(true)
    panes.app.mockInput.pressEnter()
    await panes.app.waitFor(() => panes.replies.length === 1)
    expect(panes.replies).toEqual([{ decision: "once" }])
    expect(panes.submissions).toHaveLength(1)
  } finally {
    panes.app.renderer.destroy()
  }
})

test("course submission shows the preview and uses only the standalone reply", async () => {
  await using tmp = await tmpdir()
  const confirmation = {
    ...request,
    action: "jolli_submit_task",
    resources: ["Lab 4 · Task 2"],
    experimental: { confirmation: "required" },
    save: ["*"],
  } satisfies PermissionRequest
  const confirmations: unknown[] = []
  const panes = await mountPanes(
    tmp.path,
    () => <PermissionPrompt request={confirmation} />,
    undefined,
    async (reply) => {
      confirmations.push(reply)
    },
  )
  try {
    panes.setActive(true)
    const frame = await panes.app.waitForFrame((frame) => frame.includes("Submit task"))
    expect(frame).toContain("Lab 4")
    expect(frame).not.toContain("Always")
    expect(frame).not.toContain("↑↓")
    panes.app.mockInput.pressArrow("right")
    panes.app.mockInput.pressEnter()
    expect(confirmations).toEqual([{ sessionID: request.sessionID, requestID: request.id, decision: "once" }])
    expect(panes.replies).toEqual([])
  } finally {
    panes.app.renderer.destroy()
  }
})

test("a course submission longer than its box says there is more, and the keyboard reaches its last line", async () => {
  await using tmp = await tmpdir()
  const chats = Array.from({ length: 12 }, (_, index) => `“Chat ${index + 1}” · 42 messages · handed in Oct 21`)
  const confirmation = {
    ...request,
    action: "jolli_submit_task",
    resources: ["Lab 4 · Task 2", ...chats, "Reflection: the empty list"],
    experimental: { confirmation: "required" },
  } satisfies PermissionRequest
  const panes = await mountPanes(
    tmp.path,
    () => <PermissionPrompt request={confirmation} />,
    undefined,
    async () => {},
  )
  try {
    panes.setActive(true)
    const first = await panes.app.waitForFrame((frame) => frame.includes("↑↓ scroll to read all of it"))
    expect(first).toContain("Lab 4 · Task 2")
    expect(first).not.toContain("Reflection:")
    expect(first).toContain("Submit task")

    const seen = [first]
    for (const _ of confirmation.resources) {
      panes.app.mockInput.pressArrow("down")
      await panes.app.renderOnce()
      seen.push(panes.app.captureCharFrame())
    }
    expect(seen.at(-1)).toContain("Reflection: the empty list")
    expect(seen.at(-1)).toContain("Submit task")
    for (const line of confirmation.resources) expect(seen.some((frame) => frame.includes(line))).toBe(true)

    for (const _ of confirmation.resources) panes.app.mockInput.pressArrow("up")
    await panes.app.waitForFrame((frame) => frame.includes("Lab 4 · Task 2"))
  } finally {
    panes.app.renderer.destroy()
  }
})

test("a course submission that just fits its box shows its last line, and no hint to scroll", async () => {
  await using tmp = await tmpdir()
  const confirmation = (rows: number) =>
    ({
      ...request,
      action: "jolli_submit_task",
      resources: Array.from({ length: rows }, (_, index) => `Line ${index + 1} of ${rows}`),
      experimental: { confirmation: "required" },
    }) satisfies PermissionRequest
  const [rows, setRows] = createSignal(7)
  const panes = await mountPanes(
    tmp.path,
    () => <PermissionPrompt request={confirmation(rows())} />,
    undefined,
    async () => {},
  )
  try {
    panes.setActive(true)
    const fits = await panes.app.waitForFrame((frame) => frame.includes("Line 1 of 7"))
    expect(fits).toContain("Line 7 of 7")
    expect(fits).not.toContain("↑↓")

    setRows(8)
    const over = await panes.app.waitForFrame((frame) => frame.includes("↑↓ scroll to read all of it"))
    expect(over).toContain("Line 1 of 8")
    expect(over).not.toContain("Line 8 of 8")
  } finally {
    panes.app.renderer.destroy()
  }
})

test("handing in a chat says who can read it before anything else, and only a click on its button approves it", async () => {
  await using tmp = await tmpdir()
  const signed: unknown[] = []
  const chat = {
    ...request,
    action: "jolli_hand_in_chat",
    resources: Array.from({ length: 12 }, (_, index) => `Line ${index + 1}`),
    message: "Once handed in, your teacher can read this chat up to here.",
    experimental: { confirmation: "required" },
  } satisfies PermissionRequest
  const panes = await mountPanes(
    tmp.path,
    () => <PermissionPrompt request={chat} />,
    undefined,
    async (reply) => {
      signed.push(reply)
    },
  )
  try {
    panes.setActive(true)
    const shown = await panes.app.waitForFrame((frame) => frame.includes("↑↓ scroll to read all of it"))
    const rows = shown.split("\n")
    const at = (text: string) => {
      const y = rows.findLastIndex((row) => row.includes(text))
      return { x: rows[y]!.indexOf(text), y }
    }
    expect(at("your teacher can read this chat").y).toBeLessThan(at("Line 1").y)
    // The title, and the button.
    expect(shown.split("Hand in chat")).toHaveLength(3)
    const [line, bar, button] = [at("Line 1"), { x: at("█").x, y: at("Line 1").y }, at("Hand in chat")]

    await panes.app.mockMouse.drag(bar.x, bar.y, button.x + 2, button.y)
    await panes.app.mockMouse.drag(line.x, line.y, button.x + 2, button.y)
    panes.app.renderer.clearSelection()
    await panes.app.mockMouse.drag(button.x + 2, button.y, line.x, line.y)
    expect(signed).toEqual([])

    await panes.app.mockMouse.click(button.x + 2, button.y)
    await panes.app.waitFor(() => signed.length === 1)
    expect(signed).toMatchObject([{ requestID: chat.id, decision: "once" }])
  } finally {
    panes.app.renderer.destroy()
  }
})

test("permission rejection text keeps its draft and regains focus when its scope resumes", async () => {
  await using tmp = await tmpdir()
  const signed: unknown[] = []
  const panes = await mountPanes(
    tmp.path,
    () => <PermissionPrompt request={request} />,
    "ses_parent",
    async (reply) => {
      signed.push(reply)
    },
  )
  try {
    panes.setActive(true)
    panes.app.mockInput.pressEscape()
    await panes.app.waitForFrame((frame) => frame.includes("Reject permission"))
    const input = panes.app.renderer.currentFocusedEditor
    expect(input).not.toBeNull()
    await panes.app.mockInput.typeText("choose another command")

    panes.setActive(false)
    panes.app.mockInput.pressEnter()
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(panes.peer.id)
    expect(panes.submissions).toEqual(["peer"])
    expect(panes.replies).toEqual([])
    expect(input?.plainText).toBe("choose another command")
    expect(signed).toEqual([])

    panes.setActive(true)
    expect(panes.app.renderer.currentFocusedEditor?.id).toBe(input?.id)
    panes.app.mockInput.pressEnter()
    expect(signed).toEqual([
      { sessionID: request.sessionID, requestID: request.id, decision: "reject", message: "choose another command" },
    ])
    expect(panes.replies).toEqual([])
  } finally {
    panes.app.renderer.destroy()
  }
})
