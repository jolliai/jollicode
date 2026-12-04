import { describe, expect, test } from "bun:test"
import type { OpenCodeClient } from "@opencode/client"
import { readAnswerSources, SOURCES_RPC } from "../../src/feature-plugins/jolli/sources"

function api(output: unknown) {
  const calls: unknown[] = []
  // SAFETY: readAnswerSources only uses rpc.call.
  const client = {
    rpc: {
      call: async (input: unknown) => {
        calls.push(input)
        return { output }
      },
    },
  } as unknown as OpenCodeClient
  return { client, calls }
}

const read = (client: OpenCodeClient, messageIDs = ["msg_1"]) =>
  readAnswerSources({ api: client, sessionID: "ses_1", messageIDs, location: { directory: "/work" } })

describe("answer sources", () => {
  test("asks Core for a Session's footers at once and groups what each drew on", async () => {
    const fixture = api([
      {
        messageID: "msg_1",
        answer: {
          messageID: "msg_0",
          part: 1,
          sources: [
            { kind: "material", materialId: "11", title: "Course handout", url: "https://jolli.ai/m/11" },
            {
              kind: "student_work",
              courseId: 42,
              assignmentId: 3,
              category: "feedback",
              sourceId: "f1",
              title: "Proof 1",
            },
            { kind: "web", url: "https://example.edu/proofs", title: "Proofs" },
          ],
        },
      },
      { messageID: "msg_2", answer: null },
    ])
    const result = await read(fixture.client, ["msg_1", "msg_2"])
    expect(result.get("msg_1")).toEqual({
      status: "ready",
      sources: {
        materials: [{ title: "Course handout", url: "https://jolli.ai/m/11" }],
        work: [{ title: "Proof 1", category: "Teacher feedback", url: undefined }],
        web: [{ title: "Proofs", url: "https://example.edu/proofs" }],
      },
    })
    expect(result.get("msg_2")).toEqual({ status: "pending" })
    expect(fixture.calls).toEqual([
      {
        rpcID: SOURCES_RPC,
        method: "answers",
        input: { sessionID: "ses_1", messageIDs: ["msg_1", "msg_2"] },
        location: { directory: "/work" },
      },
    ])
  })

  test("an answer with no sources is settled with nothing to show; an unreadable reply is a failed read", async () => {
    expect(
      (await read(api([{ messageID: "msg_1", answer: { messageID: "msg_1", part: 0, sources: [] } }]).client)).get(
        "msg_1",
      ),
    ).toEqual({ status: "ready", sources: undefined })
    await expect(read(api({ unexpected: true }).client)).rejects.toThrow()
  })
})
