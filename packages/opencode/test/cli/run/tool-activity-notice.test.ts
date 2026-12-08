import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { TOOL_ACTIVITY_NOTICE, TOOL_ACTIVITY_NOTICE_VERSION } from "@opencode-ai/core/jolli/tool-activity-event"
import { RunToolActivityNotice } from "@/cli/cmd/run/tool-activity-notice"

type Step = { readonly name: string; readonly input?: unknown }

function fake(answer: () => Promise<unknown>, steps: Step[]) {
  const client = {
    jolli: {
      toolActivityNotice: async (input: unknown) => {
        steps.push({ name: "notice", input })
        return answer()
      },
      toolActivityNoticeAcknowledge: async (input: unknown) => {
        steps.push({ name: "acknowledge", input })
        return { data: undefined }
      },
    },
  }
  return client as unknown as RunToolActivityNotice.NoticeClient
}

describe("run tool activity notice", () => {
  const original = process.stderr.write
  let steps: Step[] = []

  beforeEach(() => {
    steps = []
    process.stderr.write = ((chunk: string | Uint8Array) => {
      steps.push({ name: "stderr", input: String(chunk) })
      return true
    }) as typeof process.stderr.write
  })

  afterEach(() => {
    process.stderr.write = original
  })

  test("run prints the notice to stderr before the first prompt and acknowledges it", async () => {
    const client = fake(
      async () => ({
        data: { pending: true, version: TOOL_ACTIVITY_NOTICE_VERSION, text: TOOL_ACTIVITY_NOTICE, signIn: "sign-in-1" },
      }),
      steps,
    )

    await RunToolActivityNotice.toolActivityNotice(client, "acme:cs:12", true)

    expect(steps).toEqual([
      { name: "notice", input: { courseId: "acme:cs:12" } },
      { name: "stderr", input: TOOL_ACTIVITY_NOTICE + "\n" },
      {
        name: "acknowledge",
        input: { courseId: "acme:cs:12", version: TOOL_ACTIVITY_NOTICE_VERSION, signIn: "sign-in-1" },
      },
    ])
  })

  test("run with stderr off a terminal prints the notice but leaves it pending", async () => {
    const client = fake(
      async () => ({
        data: { pending: true, version: TOOL_ACTIVITY_NOTICE_VERSION, text: TOOL_ACTIVITY_NOTICE, signIn: "sign-in-1" },
      }),
      steps,
    )

    await RunToolActivityNotice.toolActivityNotice(client, "acme:cs:12", false)

    expect(steps).toEqual([
      { name: "notice", input: { courseId: "acme:cs:12" } },
      { name: "stderr", input: TOOL_ACTIVITY_NOTICE + "\n" },
    ])
  })

  test("run prints nothing once the notice was acknowledged", async () => {
    const client = fake(
      async () => ({
        data: {
          pending: false,
          version: TOOL_ACTIVITY_NOTICE_VERSION,
          text: TOOL_ACTIVITY_NOTICE,
          signIn: "sign-in-1",
        },
      }),
      steps,
    )

    await RunToolActivityNotice.toolActivityNotice(client, "12")

    expect(steps).toEqual([{ name: "notice", input: { courseId: "12" } }])
  })

  test("run skips the notice for a session with no course", async () => {
    const client = fake(async () => {
      throw new Error("must not be asked")
    }, steps)

    await RunToolActivityNotice.toolActivityNotice(client, undefined)

    expect(steps).toEqual([])
  })

  test("run ignores a notice read that fails", async () => {
    const client = fake(async () => {
      throw new Error("offline")
    }, steps)

    await RunToolActivityNotice.toolActivityNotice(client, "12")

    expect(steps).toEqual([{ name: "notice", input: { courseId: "12" } }])
  })

  test("run ignores an acknowledgement that fails", async () => {
    const client = {
      jolli: {
        toolActivityNotice: async () => ({
          data: {
            pending: true,
            version: TOOL_ACTIVITY_NOTICE_VERSION,
            text: TOOL_ACTIVITY_NOTICE,
            signIn: "sign-in-1",
          },
        }),
        toolActivityNoticeAcknowledge: async () => {
          throw new Error("offline")
        },
      },
    } as unknown as RunToolActivityNotice.NoticeClient

    await RunToolActivityNotice.toolActivityNotice(client, "12", true)

    expect(steps).toEqual([{ name: "stderr", input: TOOL_ACTIVITY_NOTICE + "\n" }])
  })
})
