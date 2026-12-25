import { describe, expect, test } from "bun:test"
import type { PermissionRequest } from "@opencode-ai/sdk/v2"
import { Brand } from "@opencode-ai/core/brand"
import {
  createPermissionBodyState,
  permissionAlwaysLines,
  permissionCancel,
  permissionEscape,
  permissionInfo,
  permissionOptions,
  permissionReject,
  permissionRun,
  permissionShift,
} from "@/cli/cmd/run/permission.shared"

function req(input: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: "perm-1",
    sessionID: "session-1",
    permission: "read",
    patterns: [],
    metadata: {},
    always: [],
    ...input,
  }
}

describe("run permission shared", () => {
  test("managed approval only shows and navigates between allow once and reject", () => {
    const state = createPermissionBodyState("perm-1")
    expect(permissionOptions(state.stage, true)).toEqual(["once", "reject"])
    expect(permissionShift(state, 1, true).selected).toBe("reject")
  })

  test("a request to read a file names the file on the disk when it has another name", () => {
    const metadata = { input: { filePath: "settings.txt" } }
    expect(permissionInfo(req({ metadata, patterns: ["settings.txt", "app/.env"] })).lines).toEqual([
      "Path: settings.txt",
      "On disk: app/.env",
    ])
    expect(permissionInfo(req({ metadata, patterns: ["settings.txt"] })).lines).toEqual(["Path: settings.txt"])
  })

  test("replies immediately for allow once", () => {
    const out = permissionRun(createPermissionBodyState("perm-1"), "perm-1", "once")

    expect(out.reply).toEqual({
      requestID: "perm-1",
      reply: "once",
    })
  })

  test("requires confirmation for allow always", () => {
    const next = permissionRun(createPermissionBodyState("perm-1"), "perm-1", "always")
    expect(next.state.stage).toBe("always")
    expect(next.state.selected).toBe("confirm")
    expect(next.reply).toBeUndefined()

    expect(permissionRun(next.state, "perm-1", "confirm").reply).toEqual({
      requestID: "perm-1",
      reply: "always",
    })

    expect(permissionRun(next.state, "perm-1", "cancel").state).toMatchObject({
      stage: "permission",
      selected: "always",
    })
  })

  test("builds trimmed reject replies and stage transitions", () => {
    const next = permissionRun(createPermissionBodyState("perm-1"), "perm-1", "reject")
    expect(next.state.stage).toBe("reject")

    const out = permissionReject({ ...next.state, message: "  use rg  " }, "perm-1")
    expect(out).toEqual({
      requestID: "perm-1",
      reply: "reject",
      message: "use rg",
    })

    expect(permissionCancel(next.state)).toMatchObject({
      stage: "permission",
      selected: "reject",
    })

    expect(permissionEscape(createPermissionBodyState("perm-1"))).toMatchObject({
      stage: "reject",
      selected: "reject",
    })

    expect(permissionEscape({ ...next.state, stage: "always", selected: "confirm" })).toMatchObject({
      stage: "permission",
      selected: "always",
    })
  })

  test("maps supported permission types into display info", () => {
    expect(
      permissionInfo(
        req({
          permission: "bash",
          metadata: {
            input: {
              command: "git status --short",
            },
          },
        }),
      ),
    ).toMatchObject({
      title: "Shell command",
      lines: ["$ git status --short"],
    })

    expect(
      permissionInfo(
        req({
          permission: "task",
          metadata: {
            description: "investigate stream",
            subagent_type: "general",
          },
        }),
      ),
    ).toMatchObject({
      title: "General Task",
      lines: ["◉ investigate stream"],
    })

    expect(
      permissionInfo(
        req({
          permission: "external_directory",
          patterns: ["/tmp/work/**/*.ts", "/tmp/work/**/*.tsx"],
        }),
      ),
    ).toMatchObject({
      title: "Access external directory /tmp/work",
      lines: ["- /tmp/work/**/*.ts", "- /tmp/work/**/*.tsx"],
    })

    expect(permissionInfo(req({ permission: "doom_loop" }))).toMatchObject({
      title: "Continue after repeated failures",
    })

    expect(permissionInfo(req({ permission: "custom_tool" }))).toMatchObject({
      title: "Call tool custom_tool",
      lines: ["Tool: custom_tool"],
    })
  })

  test("formats always-allow copy for wildcard and explicit patterns", () => {
    expect(permissionAlwaysLines(req({ permission: "bash", always: ["*"] }))).toEqual([
      `This will allow bash until ${Brand.name} is restarted.`,
    ])

    expect(permissionAlwaysLines(req({ always: ["src/**/*.ts", "src/**/*.tsx"] }))).toEqual([
      `This will allow the following patterns until ${Brand.name} is restarted.`,
      "- src/**/*.ts",
      "- src/**/*.tsx",
    ])
  })

  /** ⚠ THE LINES ARE THE GATEWAY'S PREVIEW, AND "ALWAYS" NEVER STOPS THE ASKING. */
  test("shows a hand-in's lines as they are, and says what allowing it always means", () => {
    const lines = ["Lab 4 · Task 2 · Prof. Okafor and CS 310 staff", "Reflection: “the empty list”"]
    const submit = req({ permission: "jolli_submit_task", patterns: lines, always: ["course 7 assignment 40 task 42"] })
    expect(permissionInfo(submit)).toEqual({
      icon: "↑",
      title: "Submit task — final unless your teacher reopens it.",
      lines,
    })
    expect(permissionAlwaysLines(submit)).toEqual([
      "This applies to this task only. You'll still be asked each time it is handed in.",
    ])
    const turnIn = req({ permission: "jolli_turn_in_assignment", patterns: ["Lab 4 · due Oct 24 · Prof. Okafor"] })
    expect(permissionInfo(turnIn).title).toStartWith("Turn in assignment")
    const chat = req({ permission: "jolli_hand_in_chat", patterns: lines, always: ["course 7 assignment 40 task 42"] })
    expect(permissionInfo(chat)).toEqual({
      icon: "↑",
      title: "Hand in chat — doesn't submit the task.",
      lines,
    })
    expect(permissionAlwaysLines(chat)).toEqual([
      "This applies to this task only. You'll still be asked each time a chat is handed in.",
    ])
  })
})
