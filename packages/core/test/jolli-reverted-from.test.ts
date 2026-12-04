import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import {
  REVERTED_FROM_KEY,
  revertedFromAfterUndo,
  acknowledgedRevertRevisions,
  JOLLI_REVERT_APPLIED_HEADER,
  JOLLI_REVERT_RESULTS_HEADER,
  revertedFromAfterV2Commit,
  revertedFromQueueOf,
  revertRequestOf,
  withoutAcknowledgedReverts,
} from "../src/jolli/reverted-from"
import { providerIdFor } from "../src/jolli/gateway-config"
import { SessionSchema } from "../src/session/schema"

const sessionID = SessionSchema.ID.make("ses_reverted")
const jolli = ProviderV2.ID.make(providerIdFor("openai"))
const other = ProviderV2.ID.make("openai")

function user(id: string, parts: SessionV1.Part[] = [], providerID = jolli): SessionV1.WithParts {
  return {
    info: {
      id: SessionV1.MessageID.make(id),
      sessionID,
      role: "user",
      agent: "build",
      model: { providerID, modelID: ModelV2.ID.make("gpt") },
      time: { created: 0 },
    },
    parts,
  }
}

function assistant(id: string, parts: SessionV1.Part[], providerID = jolli, parentID = "msg_u1"): SessionV1.WithParts {
  return {
    info: {
      id: SessionV1.MessageID.make(id),
      sessionID,
      role: "assistant",
      parentID: SessionV1.MessageID.make(parentID),
      modelID: ModelV2.ID.make("gpt"),
      providerID,
      mode: "build",
      agent: "build",
      path: { cwd: "/", root: "/" },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0 },
    },
    parts,
  }
}

function text(messageID: string, id: string): SessionV1.TextPart {
  return {
    id: SessionV1.PartID.make(id),
    sessionID,
    messageID: SessionV1.MessageID.make(messageID),
    type: "text",
    text: id,
  }
}

function call(messageID: string, id: string, callID: string): SessionV1.Part {
  return {
    id: SessionV1.PartID.make(id),
    sessionID,
    messageID: SessionV1.MessageID.make(messageID),
    type: "tool",
    tool: "bash",
    callID,
    state: { status: "completed", input: {}, output: "", title: "", metadata: {}, time: { start: 0, end: 1 } },
  }
}

const history = [
  user("msg_u1", [text("msg_u1", "prt_u1")]),
  assistant("msg_a1", [
    text("msg_a1", "prt_t1"),
    call("msg_a1", "prt_c1", "call_1"),
    text("msg_a1", "prt_t2"),
    call("msg_a1", "prt_c2", "call_2"),
  ]),
  user("msg_u2", [text("msg_u2", "prt_u2")]),
  assistant("msg_a2", [text("msg_a2", "prt_t3")], jolli, "msg_u2"),
]

function undo(
  messages: ReadonlyArray<SessionV1.WithParts>,
  revert: { messageID: string; partID?: string },
  metadata?: Record<string, unknown>,
) {
  return revertedFromAfterUndo({ sessionID, metadata, messages, revert })
}

function legacy(from: string) {
  return { [REVERTED_FROM_KEY]: { sessionID, from } }
}

function queued(metadata: Record<string, unknown> | undefined) {
  return revertedFromQueueOf({ id: sessionID, metadata })
}

function anchorNames(metadata: Record<string, unknown> | undefined) {
  return queued(metadata).map((marker) => marker.anchors.map((anchor) => anchor.from))
}

describe("committed undo anchors", () => {
  test("a whole cut carries the removed messages in order", () => {
    expect(anchorNames(undo(history, { messageID: "msg_u2" }))).toEqual([["msg_u2", "msg_a2"]])
    expect(anchorNames(undo(history, { messageID: "msg_u1" }))).toEqual([["msg_u1", "msg_a1", "msg_u2", "msg_a2"]])
  })

  test("a partial message anchors the cut at its first removed tool in the source turn", () => {
    const markers = queued(undo(history, { messageID: "msg_a1", partID: "prt_t2" }))
    expect(markers[0].anchors).toEqual([
      { from: "msg_a1:call_2", toolIndex: 1, sourceTurnId: "msg_u1" },
      { from: "msg_u2" },
      { from: "msg_a2", sourceTurnId: "msg_u2" },
    ])
    expect(anchorNames(undo(history, { messageID: "msg_u2", partID: "prt_u2" }))).toEqual([["msg_a2"]])
    expect(anchorNames(undo(history, { messageID: "msg_a2", partID: "prt_t3" }))).toEqual([])
  })

  test("preserves the proper tool ordinal and encodes Unicode call ids", () => {
    const messages = [user("msg_u1"), assistant("msg_a1", [call("msg_a1", "prt_c1", "call:é")])]
    expect(queued(undo(messages, { messageID: "msg_a1", partID: "prt_c1" }))[0].anchors).toEqual([
      { from: "msg_a1:call%3A%C3%A9", toolIndex: 0, sourceTurnId: "msg_u1" },
    ])
  })

  test("an oversized tool id leaves later message anchors available", () => {
    const messages = [
      history[0],
      assistant("msg_a1", [call("msg_a1", "prt_call", "x".repeat(201))]),
      ...history.slice(2),
    ]
    expect(anchorNames(undo(messages, { messageID: "msg_a1", partID: "prt_call" }))).toEqual([["msg_u2", "msg_a2"]])
  })

  test("skips local shell commands, rounds outside Jolli, and local prompts that never ran", () => {
    const shell = user("msg_shell", [
      {
        ...text("msg_shell", "prt_shell"),
        text: "The following tool was executed by the user",
        synthetic: true,
      },
    ])
    const local = [
      shell,
      assistant("msg_local", [], jolli, "msg_shell"),
      user("msg_external"),
      assistant("msg_external_reply", [], other, "msg_external"),
      user("msg_no_reply"),
    ]
    expect(anchorNames(undo([...local, ...history], { messageID: "msg_shell" }))).toEqual([
      ["msg_u1", "msg_a1", "msg_u2", "msg_a2"],
    ])
    expect(undo(local, { messageID: "msg_shell" })).toBeUndefined()
  })

  test("a second cut keeps the first marker and includes the user whose provider request failed", () => {
    const first = undo(history, { messageID: "msg_u2" }, { unrelated: true })
    const failedTurn = [...history.slice(0, 2), user("msg_u3"), assistant("msg_a3", [], jolli, "msg_u3")]
    const second = undo(failedTurn, { messageID: "msg_u3" }, first)
    expect(second?.unrelated).toBe(true)
    expect(anchorNames(second)).toEqual([
      ["msg_u2", "msg_a2"],
      ["msg_u3", "msg_a3"],
    ])
    expect(queued(second)[0]).toEqual(queued(first)[0])
  })

  test("an earlier second cut follows the original cut in transmission order", () => {
    const first = undo(history, { messageID: "msg_u2" })
    const second = undo(history.slice(0, 2), { messageID: "msg_a1", partID: "prt_c2" }, first)
    expect(anchorNames(second)).toEqual([["msg_u2", "msg_a2"], ["msg_a1:call_2"]])
  })

  test("a V2 cut after the last user keeps a later answered turn as a fallback for a disconnected reply", () => {
    const metadata = revertedFromAfterV2Commit(
      { id: sessionID },
      [
        { id: "msg_u2", type: "user", providerID: null, finish: null },
        { id: "msg_a2", type: "assistant", providerID: jolli, finish: "error" },
        { id: "msg_u3", type: "user", providerID: null, finish: null },
        { id: "msg_a3", type: "assistant", providerID: jolli, finish: "stop" },
      ],
      "msg_u2",
      "revert-event",
    )
    expect(queued(metadata)[0].anchors).toEqual([
      { from: "msg_a2", sourceTurnId: "msg_u2" },
      { from: "msg_u3" },
      { from: "msg_a3", sourceTurnId: "msg_u3" },
    ])
  })

  test("failed attempts cannot exhaust every fallback slot before a later answered turn", () => {
    const metadata = revertedFromAfterV2Commit(
      { id: sessionID },
      [
        { id: "msg_keep", type: "user", providerID: null, finish: null },
        ...Array.from({ length: 9 }, (_, index) => ({
          id: `msg_failed_${index}`,
          type: "assistant",
          providerID: jolli,
          finish: "error",
        })),
        { id: "msg_success", type: "user", providerID: null, finish: null },
        { id: "msg_answer", type: "assistant", providerID: jolli, finish: "stop" },
      ],
      "msg_keep",
      "revert-event",
    )
    expect(anchorNames(metadata)[0]).toHaveLength(8)
    expect(anchorNames(metadata)[0].slice(-2)).toEqual(["msg_success", "msg_answer"])
  })
})

describe("undo acknowledgements", () => {
  test("decodes legacy metadata for its original session only", () => {
    const metadata = legacy("msg_u2")
    expect(anchorNames(metadata)).toEqual([["msg_u2"]])
    expect(queued(metadata)[0].revision).toMatch(/^legacy:[a-f0-9]{64}$/)
    expect(revertedFromQueueOf({ id: "ses_fork", metadata })).toEqual([])
  })

  test("accepts only applied revisions sent by this request and preserves cuts committed while it ran", () => {
    const metadata = legacy("msg_u2")
    const sent = revertRequestOf({ id: sessionID, metadata })
    if (!sent) throw new Error("Expected the pending undo to be sent")
    const next = undo(history, { messageID: "msg_a1", partID: "prt_c2" }, metadata)
    const headers = {
      [JOLLI_REVERT_RESULTS_HEADER]: encodeURIComponent(
        JSON.stringify([
          { revision: sent.markers[0].revision, status: "applied" },
          { revision: queued(next)[1].revision, status: "applied" },
        ]),
      ),
    }
    expect(
      anchorNames(
        withoutAcknowledgedReverts({ id: sessionID, metadata: next }, acknowledgedRevertRevisions(sent, headers)),
      ),
    ).toEqual([["msg_a1:call_2", "msg_u2", "msg_a2"]])
  })

  test("clears a terminal missing result and only clears the first marker for a legacy acknowledgement", () => {
    const metadata = undo(history, { messageID: "msg_a1", partID: "prt_c2" }, legacy("msg_u2"))
    const sent = revertRequestOf({ id: sessionID, metadata })
    if (!sent) throw new Error("Expected the pending undos to be sent")
    expect([...acknowledgedRevertRevisions(sent, { [JOLLI_REVERT_APPLIED_HEADER]: "1" })]).toEqual([
      sent.markers[0].revision,
    ])
    const received = encodeURIComponent(JSON.stringify([{ revision: sent.markers[0].revision, status: "missing" }]))
    const revisions = acknowledgedRevertRevisions(sent, { [JOLLI_REVERT_RESULTS_HEADER]: received })
    expect(anchorNames(withoutAcknowledgedReverts({ id: sessionID, metadata }, revisions))).toEqual([
      ["msg_a1:call_2", "msg_u2", "msg_a2"],
    ])
  })

  test("caps the encoded batch while retaining every unsent marker", () => {
    const queue = Array.from({ length: 10 }, (_, index) => ({
      revision: `revision-${index}`,
      anchors: [{ from: `msg_${index}` }],
    }))
    const metadata = { [REVERTED_FROM_KEY]: { sessionID, queue } }
    expect(revertRequestOf({ id: sessionID, metadata })?.markers).toEqual(queue.slice(0, 8))

    const longQueue = queue.map((marker) => ({
      ...marker,
      anchors: Array.from({ length: 8 }, (_, index) => ({ from: `msg_${index}:${"%C3%A9".repeat(40)}` })),
    }))
    const large = revertRequestOf({ id: sessionID, metadata: { [REVERTED_FROM_KEY]: { sessionID, queue: longQueue } } })
    expect(large?.value.length).toBeLessThanOrEqual(6144)
    expect(large?.markers).toEqual(longQueue.slice(0, 1))
  })
})
